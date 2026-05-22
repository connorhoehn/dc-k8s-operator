// src/featurecontroller/common/InfraProvisioner.ts
//
// Idempotent infrastructure operations: DDB tables, Redis keyspaces.
// Each method is a no-op if the resource already exists at the target spec.
//
// DDB: uses aws-sdk v3 DynamoDBClient (imported lazily so the module can load in
//   test environments that lack AWS credentials — tests inject a fake client).
// Redis keyspace: no-op for Phase 1 (naming by convention only); ensureRedisKeyspace
//   is a stub that logs intent and returns.
//
// Inject via constructor so tests can substitute stubs without global AWS mocking.

export interface GsiDefinition {
  indexName: string;
  partitionKey: string;
  sortKey?: string;
  projectionType?: 'ALL' | 'KEYS_ONLY' | 'INCLUDE';
  nonKeyAttributes?: string[];
}

export interface EnsureDdbTableOptions {
  name: string;
  partitionKey: string;
  /** If omitted, table uses simple partition-key-only schema. */
  sortKey?: string;
  /** DDB attribute name for TTL expiry. */
  ttlAttribute?: string;
  gsi?: GsiDefinition[];
}

export interface EnsureRedisKeyspaceOptions {
  prefix: string;
  /** Key expiry TTL in seconds. No-op in Phase 1. */
  ttl?: number;
}

export interface EnsureS3BucketOptions {
  name: string;
  /** S3 lifecycle configuration (passed through as-is). No-op in INFRA_DRY_RUN mode. */
  lifecycle?: unknown;
}

/**
 * Minimal S3 client interface used by InfraProvisioner.
 * Subset of @aws-sdk/client-s3 — injected so tests can substitute stubs.
 */
export interface S3Client {
  createBucket(params: { Bucket: string }): Promise<void>;
  deleteBucket(params: { Bucket: string }): Promise<void>;
  headBucket(params: { Bucket: string }): Promise<void>;
}

/** Minimal DDB client interface — subset of @aws-sdk/client-dynamodb used here. */
export interface DdbClient {
  describeTable(params: { TableName: string }): Promise<{ Table?: { TableStatus?: string } }>;
  createTable(params: {
    TableName: string;
    KeySchema: Array<{ AttributeName: string; KeyType: 'HASH' | 'RANGE' }>;
    AttributeDefinitions: Array<{ AttributeName: string; AttributeType: 'S' | 'N' | 'B' }>;
    BillingMode?: string;
    GlobalSecondaryIndexes?: Array<{
      IndexName: string;
      KeySchema: Array<{ AttributeName: string; KeyType: 'HASH' | 'RANGE' }>;
      Projection: { ProjectionType: string; NonKeyAttributes?: string[] };
    }>;
  }): Promise<void>;
  updateTimeToLive(params: {
    TableName: string;
    TimeToLiveSpecification: { AttributeName: string; Enabled: boolean };
  }): Promise<void>;
  deleteTable(params: { TableName: string }): Promise<void>;
}

/** Error thrown when a DDB resource conflict occurs (table already exists). */
function isResourceInUseError(err: unknown): boolean {
  const code = (err as { name?: string })?.name;
  return code === 'ResourceInUseException';
}

export interface EnsureMqQueueOptions {
  /** Queue name (logical identifier). */
  name: string;
  /** Visibility timeout in milliseconds. Default: 30 000. */
  visibilityMs?: number;
  /** Number of delivery attempts before routing to DLQ. Default: 3. */
  dlqAfterAttempts?: number;
}

/** Minimal HTTP client interface for MQ queue operations. */
export interface MqHttpClient {
  post(url: string, body: unknown): Promise<{ ok: boolean; status: number }>;
}

export interface InfraProvisionerOptions {
  ddbClient: DdbClient;
  /** Optional S3 client for ensureS3Bucket / deleteS3Bucket. */
  s3Client?: S3Client;
  /** Whether to skip real AWS calls (test / dry-run mode). */
  dryRun?: boolean;
  /** Base URL of the message-queue service (e.g. "http://message-queue:3001"). */
  mqBaseUrl?: string;
  /** Injected HTTP client for MQ operations — defaults to global fetch. */
  mqHttpClient?: MqHttpClient;
}

/** Default fetch-based MQ HTTP client. */
function makeFetchMqClient(): MqHttpClient {
  return {
    async post(url: string, body: unknown) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { ok: res.ok, status: res.status };
    },
  };
}

export class InfraProvisioner {
  private readonly ddb: DdbClient;
  private readonly s3?: S3Client;
  private readonly dryRun: boolean;
  private readonly mqBaseUrl: string;
  private readonly mqClient: MqHttpClient;

  constructor(opts: InfraProvisionerOptions) {
    this.ddb = opts.ddbClient;
    this.s3 = opts.s3Client;
    this.dryRun = opts.dryRun ?? false;
    this.mqBaseUrl = (opts.mqBaseUrl ?? process.env['MQ_BASE_URL'] ?? 'http://message-queue:3001').replace(/\/$/, '');
    this.mqClient = opts.mqHttpClient ?? makeFetchMqClient();
  }

  /**
   * Creates a DDB table if it does not already exist.
   * Idempotent: describes first; creates only on 404/not-found.
   * Also enables TTL if ttlAttribute is specified.
   */
  async ensureDdbTable(opts: EnsureDdbTableOptions): Promise<void> {
    if (this.dryRun) {
      console.log(JSON.stringify({ level: 'info', msg: 'InfraProvisioner.ensureDdbTable dry-run', table: opts.name }));
      return;
    }

    // Check if the table already exists.
    const exists = await this.tableExists(opts.name);
    if (exists) return;

    // Build KeySchema and AttributeDefinitions.
    const keySchema: Array<{ AttributeName: string; KeyType: 'HASH' | 'RANGE' }> = [
      { AttributeName: opts.partitionKey, KeyType: 'HASH' },
    ];
    const attrDefs: Array<{ AttributeName: string; AttributeType: 'S' | 'N' | 'B' }> = [
      { AttributeName: opts.partitionKey, AttributeType: 'S' },
    ];

    if (opts.sortKey) {
      keySchema.push({ AttributeName: opts.sortKey, KeyType: 'RANGE' });
      attrDefs.push({ AttributeName: opts.sortKey, AttributeType: 'S' });
    }

    // Build GSIs.
    const gsis = opts.gsi?.map((g) => {
      const gsiKey: Array<{ AttributeName: string; KeyType: 'HASH' | 'RANGE' }> = [
        { AttributeName: g.partitionKey, KeyType: 'HASH' },
      ];
      if (g.sortKey) gsiKey.push({ AttributeName: g.sortKey, KeyType: 'RANGE' });

      // Ensure GSI key attrs are in attrDefs.
      if (!attrDefs.find((a) => a.AttributeName === g.partitionKey)) {
        attrDefs.push({ AttributeName: g.partitionKey, AttributeType: 'S' });
      }
      if (g.sortKey && !attrDefs.find((a) => a.AttributeName === g.sortKey)) {
        attrDefs.push({ AttributeName: g.sortKey!, AttributeType: 'S' });
      }

      return {
        IndexName: g.indexName,
        KeySchema: gsiKey,
        Projection: {
          ProjectionType: g.projectionType ?? 'ALL',
          ...(g.nonKeyAttributes ? { NonKeyAttributes: g.nonKeyAttributes } : {}),
        },
      };
    });

    try {
      await this.ddb.createTable({
        TableName: opts.name,
        KeySchema: keySchema,
        AttributeDefinitions: attrDefs,
        BillingMode: 'PAY_PER_REQUEST',
        ...(gsis && gsis.length > 0 ? { GlobalSecondaryIndexes: gsis } : {}),
      });
    } catch (err) {
      if (!isResourceInUseError(err)) throw err;
      // Table was created by a concurrent reconcile — treat as success.
    }

    // Enable TTL if requested.
    if (opts.ttlAttribute) {
      try {
        await this.ddb.updateTimeToLive({
          TableName: opts.name,
          TimeToLiveSpecification: { AttributeName: opts.ttlAttribute, Enabled: true },
        });
      } catch {
        // TTL enable is best-effort; table is usable without it.
        console.warn(JSON.stringify({ level: 'warn', msg: 'InfraProvisioner: TTL enable failed', table: opts.name }));
      }
    }
  }

  /**
   * No-op for Phase 1. Redis keyspaces are scoped by key-prefix convention.
   * Phase 2 will add ACL / keyspace notification config when Redis ACL support is needed.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async ensureRedisKeyspace(_opts: EnsureRedisKeyspaceOptions): Promise<void> {
    // Phase 1: naming by convention — no actual Redis config needed.
  }

  /**
   * Creates an S3 bucket if it does not already exist.
   * Idempotent: treats BucketAlreadyOwnedByYou (409) as success.
   * No-op in INFRA_DRY_RUN mode.
   *
   * @throws if s3Client was not provided at construction time.
   */
  async ensureS3Bucket(opts: EnsureS3BucketOptions): Promise<void> {
    if (this.dryRun) {
      console.log(JSON.stringify({ level: 'info', msg: 'InfraProvisioner.ensureS3Bucket dry-run', bucket: opts.name }));
      return;
    }
    if (!this.s3) {
      throw new Error('InfraProvisioner: s3Client is required to call ensureS3Bucket');
    }

    // headBucket throws on 404/NoSuchBucket; success means the bucket exists.
    const exists = await this.bucketExists(opts.name);
    if (exists) return;

    try {
      await this.s3.createBucket({ Bucket: opts.name });
    } catch (err) {
      // BucketAlreadyOwnedByYou is a 409 from a concurrent create — treat as success.
      const name = (err as { name?: string })?.name;
      if (name !== 'BucketAlreadyOwnedByYou') throw err;
    }
  }

  /**
   * Deletes an S3 bucket. Respects `retainOnDelete` semantics — callers must
   * check `spec.snapshotStore.retainOnDelete` before calling this method.
   * No-op if the bucket does not exist or in INFRA_DRY_RUN mode.
   */
  async deleteS3Bucket(name: string): Promise<void> {
    if (this.dryRun) {
      console.log(JSON.stringify({ level: 'info', msg: 'InfraProvisioner.deleteS3Bucket dry-run', bucket: name }));
      return;
    }
    if (!this.s3) {
      throw new Error('InfraProvisioner: s3Client is required to call deleteS3Bucket');
    }
    const exists = await this.bucketExists(name);
    if (!exists) return;
    await this.s3.deleteBucket({ Bucket: name });
  }

  /**
   * Ensures an MQ queue exists via HTTP POST to MQ /api/v1/queues.
   * Idempotent (PUT semantics — server returns 200 if the queue already exists).
   * No-op in INFRA_DRY_RUN mode.
   *
   * Throws on non-2xx response so the reconciler can set phase=Failed.
   */
  async ensureMqQueue(opts: EnsureMqQueueOptions): Promise<void> {
    if (this.dryRun) {
      console.log(JSON.stringify({ level: 'info', msg: 'InfraProvisioner.ensureMqQueue dry-run', queue: opts.name }));
      return;
    }

    const url = `${this.mqBaseUrl}/api/v1/queues`;
    const body = {
      name: opts.name,
      visibilityTimeoutMs: opts.visibilityMs ?? 30_000,
      dlqAfterAttempts: opts.dlqAfterAttempts ?? 3,
    };

    const res = await this.mqClient.post(url, body);
    if (!res.ok) {
      throw new Error(`InfraProvisioner.ensureMqQueue: MQ responded ${res.status} for queue "${opts.name}"`);
    }
  }

  /**
   * Deletes a DDB table. Respects `retainOnDelete` semantics — callers must
   * check `spec.persistence.retainOnDelete` before calling this method.
   */
  async deleteDdbTable(tableName: string): Promise<void> {
    if (this.dryRun) {
      console.log(JSON.stringify({ level: 'info', msg: 'InfraProvisioner.deleteDdbTable dry-run', table: tableName }));
      return;
    }
    const exists = await this.tableExists(tableName);
    if (!exists) return;
    await this.ddb.deleteTable({ TableName: tableName });
  }

  /**
   * Deletes keys under a Redis prefix. No-op for Phase 1.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async deleteRedisKeyspace(_prefix: string): Promise<void> {
    // Phase 1 no-op.
  }

  private async bucketExists(bucketName: string): Promise<boolean> {
    try {
      await this.s3!.headBucket({ Bucket: bucketName });
      return true;
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NoSuchBucket' || name === 'NotFound') return false;
      throw err;
    }
  }

  private async tableExists(tableName: string): Promise<boolean> {
    try {
      const res = await this.ddb.describeTable({ TableName: tableName });
      return !!res.Table;
    } catch (err) {
      const code = (err as { name?: string })?.name;
      if (code === 'ResourceNotFoundException') return false;
      throw err;
    }
  }
}
