// src/featurecontroller/common/ddb-client-factory.ts
//
// Factory for creating @aws-sdk/client-dynamodb DynamoDBClient instances.
// In local/dev mode (DYNAMODB_ENDPOINT set), points at MNS or dynamodb-local.
// In production, uses the SDK default credential chain (IAM role / env vars / ~/.aws).

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { DdbClient } from './InfraProvisioner.js';

export interface DdbClientOptions {
  /** When set, overrides DYNAMODB_ENDPOINT env var. Points at MNS or dynamodb-local in dev. */
  endpoint?: string;
  region?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string };
}

/**
 * Creates a DynamoDBClient that satisfies the DdbClient interface used by InfraProvisioner.
 *
 * Dev mode (endpoint set or DYNAMODB_ENDPOINT env):
 *   Points at MNS / dynamodb-local. Uses dummy local credentials by default.
 *
 * Prod mode (no endpoint):
 *   Uses SDK default credential chain — IAM instance role / env vars / ~/.aws.
 */
export function createDdbClient(opts: DdbClientOptions = {}): DdbClient {
  const endpoint = opts.endpoint ?? process.env['DYNAMODB_ENDPOINT'];
  const region = opts.region ?? process.env['AWS_REGION'] ?? 'us-east-1';

  let client: DynamoDBClient;

  if (endpoint) {
    // Local mode: MNS or dynamodb-local
    client = new DynamoDBClient({
      endpoint,
      region,
      credentials: opts.credentials ?? { accessKeyId: 'local', secretAccessKey: 'local' },
    });
  } else {
    // Production: use SDK default credential chain (IAM role / env / file)
    client = new DynamoDBClient({ region });
  }

  // Adapt the raw DynamoDBClient to the narrower DdbClient interface
  // that InfraProvisioner expects (plain-object params, no Command wrappers).
  return new DdbClientAdapter(client);
}

/**
 * Adapts DynamoDBClient (Command-based API) to the DdbClient interface
 * used by InfraProvisioner (plain method params, Promise<void | result>).
 */
class DdbClientAdapter implements DdbClient {
  constructor(private readonly client: DynamoDBClient) {}

  async describeTable(params: { TableName: string }): Promise<{ Table?: { TableStatus?: string } }> {
    const { DescribeTableCommand } = await import('@aws-sdk/client-dynamodb');
    const result = await this.client.send(new DescribeTableCommand(params));
    return { Table: result.Table ? { TableStatus: result.Table.TableStatus } : undefined };
  }

  async createTable(params: {
    TableName: string;
    KeySchema: Array<{ AttributeName: string; KeyType: 'HASH' | 'RANGE' }>;
    AttributeDefinitions: Array<{ AttributeName: string; AttributeType: 'S' | 'N' | 'B' }>;
    BillingMode?: string;
    GlobalSecondaryIndexes?: Array<{
      IndexName: string;
      KeySchema: Array<{ AttributeName: string; KeyType: 'HASH' | 'RANGE' }>;
      Projection: { ProjectionType: string; NonKeyAttributes?: string[] };
    }>;
  }): Promise<void> {
    const { CreateTableCommand, BillingMode, ProjectionType } = await import('@aws-sdk/client-dynamodb');
    await this.client.send(
      new CreateTableCommand({
        TableName: params.TableName,
        KeySchema: params.KeySchema,
        AttributeDefinitions: params.AttributeDefinitions,
        BillingMode: (params.BillingMode as typeof BillingMode[keyof typeof BillingMode]) ?? BillingMode.PAY_PER_REQUEST,
        ...(params.GlobalSecondaryIndexes
          ? {
              GlobalSecondaryIndexes: params.GlobalSecondaryIndexes.map((gsi) => ({
                IndexName: gsi.IndexName,
                KeySchema: gsi.KeySchema,
                Projection: {
                  ProjectionType: gsi.Projection.ProjectionType as typeof ProjectionType[keyof typeof ProjectionType],
                  NonKeyAttributes: gsi.Projection.NonKeyAttributes,
                },
              })),
            }
          : {}),
      }),
    );
  }

  async updateTimeToLive(params: {
    TableName: string;
    TimeToLiveSpecification: { AttributeName: string; Enabled: boolean };
  }): Promise<void> {
    const { UpdateTimeToLiveCommand } = await import('@aws-sdk/client-dynamodb');
    await this.client.send(new UpdateTimeToLiveCommand(params));
  }

  async deleteTable(params: { TableName: string }): Promise<void> {
    const { DeleteTableCommand } = await import('@aws-sdk/client-dynamodb');
    await this.client.send(new DeleteTableCommand(params));
  }
}
