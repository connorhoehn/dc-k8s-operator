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

export interface InfraProvisionerOptions {
  ddbClient: DdbClient;
  /** Whether to skip real AWS calls (test / dry-run mode). */
  dryRun?: boolean;
}

export class InfraProvisioner {
  private readonly ddb: DdbClient;
  private readonly dryRun: boolean;

  constructor(opts: InfraProvisionerOptions) {
    this.ddb = opts.ddbClient;
    this.dryRun = opts.dryRun ?? false;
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
