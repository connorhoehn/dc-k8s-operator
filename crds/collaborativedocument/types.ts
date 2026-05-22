// crds/collaborativedocument/types.ts
//
// Type definitions for the CollaborativeDocument CRD.
// API group: platform.connorhoehn.dev/v1alpha1
//
// CollaborativeDocument composes a child RealtimeChannel via owner references
// and provisions a CRDT/Y.js snapshot store (DDB table or S3 bucket).

import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const snapshotStoreSchema = z.object({
  backend: z.enum(['ddb', 's3']),
  tableName: z.string().optional(),
  bucketName: z.string().optional(),
  checkpointIntervalMs: z.number().int().positive().default(30000),
  retentionDays: z.number().int().positive().optional(),
  retainOnDelete: z.boolean().default(true),
});

const awarenessSchema = z.object({
  debounceMs: z.number().int().positive().default(50),
  heartbeatMs: z.number().int().positive().default(5000),
});

const collaborativeDocumentPermissionsSchema = z.object({
  editors: z.array(z.string()),
  viewers: z.array(z.string()).optional(),
});

export const collaborativeDocumentSpecSchema = z.object({
  /** WS namespace path registered on the gateway, e.g. "docs:my-doc". */
  channel: z.string(),
  /** event-catalog FeatureBundle ref, e.g. "crdt-document@1.0.0". */
  eventBundle: z.string(),
  snapshotStore: snapshotStoreSchema,
  awareness: awarenessSchema.optional(),
  permissions: collaborativeDocumentPermissionsSchema,
});

const objectRefSchema = z.object({
  name: z.string(),
  namespace: z.string(),
});

export const collaborativeDocumentStatusSchema = z.object({
  phase: z.enum(['Pending', 'Provisioning', 'WaitingForChannel', 'Ready', 'Failed']).optional(),
  conditions: conditionsArraySchema.optional(),
  resources: z.object({
    realtimeChannelRef: objectRefSchema.optional(),
    snapshotTable: z.string().optional(),
    snapshotBucket: z.string().optional(),
    schemaFingerprint: z.string().optional(),
  }).optional(),
  observedGeneration: z.number().int().optional(),
});

export const collaborativeDocumentSchema = z.object({
  apiVersion: z.literal('platform.connorhoehn.dev/v1alpha1'),
  kind: z.literal('CollaborativeDocument'),
  metadata: objectMetaSchema,
  spec: collaborativeDocumentSpecSchema,
  status: collaborativeDocumentStatusSchema.optional(),
});

export type CollaborativeDocumentSpec = z.infer<typeof collaborativeDocumentSpecSchema>;
export type CollaborativeDocumentStatus = z.infer<typeof collaborativeDocumentStatusSchema>;
export type CollaborativeDocument = z.infer<typeof collaborativeDocumentSchema>;

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
export interface CollaborativeDocumentCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'CollaborativeDocument';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: CollaborativeDocumentSpec;
  status?: CollaborativeDocumentStatus;
}
