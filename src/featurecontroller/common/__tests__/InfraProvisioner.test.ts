// src/featurecontroller/common/__tests__/InfraProvisioner.test.ts
//
// Unit tests for InfraProvisioner.
// All DDB/S3/MQ calls use injected fake clients — no real AWS credentials required.

import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { InfraProvisioner, type DdbClient, type S3Client, type MqHttpClient } from '../InfraProvisioner.js';

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function makeNotFoundError(): Error {
  const e = new Error('ResourceNotFoundException');
  (e as { name: string }).name = 'ResourceNotFoundException';
  return e;
}

function makeResourceInUseError(): Error {
  const e = new Error('ResourceInUseException');
  (e as { name: string }).name = 'ResourceInUseException';
  return e;
}

function makeGenericError(): Error {
  const e = new Error('InternalServerError');
  (e as { name: string }).name = 'InternalServerError';
  return e;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = jest.Mock<any>;

/** Create a typed mock that resolves. Workaround for Jest 30 strict UnknownFunction inference. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockResolved<T>(val: T): AnyMock { return jest.fn<() => Promise<T>>().mockResolvedValue(val) as AnyMock; }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockRejected(err: unknown): AnyMock { return jest.fn<() => Promise<never>>().mockRejectedValue(err) as AnyMock; }

interface DdbClientMock {
  describeTable: AnyMock;
  createTable: AnyMock;
  updateTimeToLive: AnyMock;
  deleteTable: AnyMock;
}

function makeDdbClient(overrides: Partial<DdbClientMock> = {}): DdbClientMock & DdbClient {
  const client: DdbClientMock = {
    describeTable: overrides.describeTable ?? mockResolved({}),
    createTable: overrides.createTable ?? mockResolved(undefined),
    updateTimeToLive: overrides.updateTimeToLive ?? mockResolved(undefined),
    deleteTable: overrides.deleteTable ?? mockResolved(undefined),
  };
  return client as unknown as DdbClientMock & DdbClient;
}

function makeS3Client(headBucketImpl?: () => Promise<void>): S3Client & { createBucket: AnyMock; headBucket: AnyMock } {
  const client = {
    createBucket: mockResolved(undefined),
    deleteBucket: mockResolved(undefined),
    headBucket: headBucketImpl ? jest.fn().mockImplementation(headBucketImpl) as AnyMock : mockResolved(undefined),
  };
  return client as unknown as S3Client & { createBucket: AnyMock; headBucket: AnyMock };
}

function makeMqClient(ok = true): MqHttpClient & { post: AnyMock } {
  const client = {
    post: mockResolved({ ok, status: ok ? 200 : 500 }),
  };
  return client as unknown as MqHttpClient & { post: AnyMock };
}

// ────────────────────────────────────────────────────────────────────────────
// ensureDdbTable
// ────────────────────────────────────────────────────────────────────────────

describe('InfraProvisioner.ensureDdbTable', () => {
  test('creates table when it does not exist (describeTable throws ResourceNotFoundException)', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.ensureDdbTable({ name: 'my-table', partitionKey: 'pk' });

    expect(ddb.describeTable).toHaveBeenCalledWith({ TableName: 'my-table' });
    expect(ddb.createTable).toHaveBeenCalledWith(
      expect.objectContaining({
        TableName: 'my-table',
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      }),
    );
  });

  test('skips createTable when table already exists (describeTable returns Table)', async () => {
    const ddb = makeDdbClient({
      describeTable: mockResolved({ Table: { TableStatus: 'ACTIVE' } }),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.ensureDdbTable({ name: 'existing', partitionKey: 'pk' });

    expect(ddb.createTable).not.toHaveBeenCalled();
  });

  test('treats ResourceInUseException on createTable as idempotent success', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
      createTable: mockRejected(makeResourceInUseError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    // Should not throw
    await expect(provisioner.ensureDdbTable({ name: 'race-table', partitionKey: 'pk' })).resolves.toBeUndefined();
  });

  test('re-throws non-ResourceInUse errors from createTable', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
      createTable: mockRejected(makeGenericError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await expect(provisioner.ensureDdbTable({ name: 'bad-table', partitionKey: 'pk' })).rejects.toMatchObject({
      name: 'InternalServerError',
    });
  });

  test('includes sortKey in KeySchema and AttributeDefinitions when provided', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.ensureDdbTable({ name: 'sk-table', partitionKey: 'pk', sortKey: 'sk' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = (ddb.createTable as jest.Mock).mock.calls[0]![0] as any;
    expect(call.KeySchema).toContainEqual({ AttributeName: 'sk', KeyType: 'RANGE' });
    expect(call.AttributeDefinitions).toContainEqual({ AttributeName: 'sk', AttributeType: 'S' });
  });

  test('enables TTL when ttlAttribute is provided', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.ensureDdbTable({ name: 'ttl-table', partitionKey: 'pk', ttlAttribute: 'expiresAt' });

    expect(ddb.updateTimeToLive).toHaveBeenCalledWith({
      TableName: 'ttl-table',
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    });
  });

  test('dryRun: true skips all DDB calls', async () => {
    const ddb = makeDdbClient();
    const provisioner = new InfraProvisioner({ ddbClient: ddb, dryRun: true });

    await provisioner.ensureDdbTable({ name: 'dry-table', partitionKey: 'pk' });

    expect(ddb.describeTable).not.toHaveBeenCalled();
    expect(ddb.createTable).not.toHaveBeenCalled();
  });

  test('builds GlobalSecondaryIndexes from gsi option', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.ensureDdbTable({
      name: 'gsi-table',
      partitionKey: 'pk',
      gsi: [{ indexName: 'by-user', partitionKey: 'userId', projectionType: 'ALL' }],
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = (ddb.createTable as jest.Mock).mock.calls[0]![0] as any;
    expect(call.GlobalSecondaryIndexes).toHaveLength(1);
    expect(call.GlobalSecondaryIndexes[0].IndexName).toBe('by-user');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// deleteDdbTable
// ────────────────────────────────────────────────────────────────────────────

describe('InfraProvisioner.deleteDdbTable', () => {
  test('deletes when table exists', async () => {
    const ddb = makeDdbClient({
      describeTable: mockResolved({ Table: { TableStatus: 'ACTIVE' } }),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.deleteDdbTable('my-table');

    expect(ddb.deleteTable).toHaveBeenCalledWith({ TableName: 'my-table' });
  });

  test('no-op when table does not exist', async () => {
    const ddb = makeDdbClient({
      describeTable: mockRejected(makeNotFoundError()),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb });

    await provisioner.deleteDdbTable('gone-table');

    expect(ddb.deleteTable).not.toHaveBeenCalled();
  });

  test('dryRun: true skips deleteTable call', async () => {
    const ddb = makeDdbClient({
      describeTable: mockResolved({ Table: {} }),
    });
    const provisioner = new InfraProvisioner({ ddbClient: ddb, dryRun: true });

    await provisioner.deleteDdbTable('dry-table');

    expect(ddb.deleteTable).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// ensureS3Bucket
// ────────────────────────────────────────────────────────────────────────────

describe('InfraProvisioner.ensureS3Bucket', () => {
  test('creates bucket when it does not exist', async () => {
    const noSuchBucket = new Error('NoSuchBucket');
    (noSuchBucket as { name: string }).name = 'NoSuchBucket';
    const s3 = makeS3Client(() => Promise.reject(noSuchBucket));
    const provisioner = new InfraProvisioner({ ddbClient: makeDdbClient(), s3Client: s3 });

    await provisioner.ensureS3Bucket({ name: 'my-bucket' });

    expect(s3.createBucket).toHaveBeenCalledWith({ Bucket: 'my-bucket' });
  });

  test('skips createBucket when bucket already exists (headBucket resolves)', async () => {
    const s3 = makeS3Client();
    const provisioner = new InfraProvisioner({ ddbClient: makeDdbClient(), s3Client: s3 });

    await provisioner.ensureS3Bucket({ name: 'existing-bucket' });

    expect(s3.createBucket).not.toHaveBeenCalled();
  });

  test('dryRun: true skips S3 calls', async () => {
    const s3 = makeS3Client();
    const provisioner = new InfraProvisioner({ ddbClient: makeDdbClient(), s3Client: s3, dryRun: true });

    await provisioner.ensureS3Bucket({ name: 'dry-bucket' });

    expect(s3.headBucket).not.toHaveBeenCalled();
    expect(s3.createBucket).not.toHaveBeenCalled();
  });

  test('throws when s3Client not provided', async () => {
    const provisioner = new InfraProvisioner({ ddbClient: makeDdbClient() });

    await expect(provisioner.ensureS3Bucket({ name: 'no-s3-client' })).rejects.toThrow(
      's3Client is required',
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────
// ensureMqQueue
// ────────────────────────────────────────────────────────────────────────────

describe('InfraProvisioner.ensureMqQueue', () => {
  test('POSTs to MQ with queue name and defaults', async () => {
    const mqClient = makeMqClient(true);
    const provisioner = new InfraProvisioner({
      ddbClient: makeDdbClient(),
      mqBaseUrl: 'http://mq:3001',
      mqHttpClient: mqClient,
    });

    await provisioner.ensureMqQueue({ name: 'events' });

    expect(mqClient.post).toHaveBeenCalledWith('http://mq:3001/api/v1/queues', {
      name: 'events',
      visibilityTimeoutMs: 30_000,
      dlqAfterAttempts: 3,
    });
  });

  test('throws on non-2xx response', async () => {
    const mqClient = makeMqClient(false);
    const provisioner = new InfraProvisioner({
      ddbClient: makeDdbClient(),
      mqBaseUrl: 'http://mq:3001',
      mqHttpClient: mqClient,
    });

    await expect(provisioner.ensureMqQueue({ name: 'fail-queue' })).rejects.toThrow(
      'MQ responded 500',
    );
  });

  test('dryRun: true skips MQ call', async () => {
    const mqClient = makeMqClient(true);
    const provisioner = new InfraProvisioner({
      ddbClient: makeDdbClient(),
      mqBaseUrl: 'http://mq:3001',
      mqHttpClient: mqClient,
      dryRun: true,
    });

    await provisioner.ensureMqQueue({ name: 'dry-queue' });

    expect(mqClient.post).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// ensureRedisKeyspace / deleteRedisKeyspace (Phase 1 stubs)
// ────────────────────────────────────────────────────────────────────────────

describe('InfraProvisioner Redis stubs', () => {
  test('ensureRedisKeyspace resolves without throwing', async () => {
    const provisioner = new InfraProvisioner({ ddbClient: makeDdbClient() });
    await expect(provisioner.ensureRedisKeyspace({ prefix: 'chan:' })).resolves.toBeUndefined();
  });

  test('deleteRedisKeyspace resolves without throwing', async () => {
    const provisioner = new InfraProvisioner({ ddbClient: makeDdbClient() });
    await expect(provisioner.deleteRedisKeyspace('chan:')).resolves.toBeUndefined();
  });
});
