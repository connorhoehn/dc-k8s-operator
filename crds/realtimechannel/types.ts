// crds/realtimechannel/types.ts
//
// Type definitions for the RealtimeChannel CRD.
// API group: platform.connorhoehn.dev/v1alpha1

import { z } from 'zod';
import { conditionsArraySchema, phaseEnum } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const permissionsSchema = z.object({
  publishers: z.array(z.string()).default([]),
  subscribers: z.array(z.string()).default([]),
});

const persistenceSchema = z.object({
  enabled: z.boolean().default(false),
  backend: z.enum(['ddb', 'redis', 'none']).default('none'),
  tableName: z.string().optional(),
  retentionDays: z.number().int().positive().optional(),
  retainOnDelete: z.boolean().default(true),
});

const rateLimitSchema = z.object({
  publishesPerSecond: z.number().int().positive().optional(),
});

export const realtimeChannelSpecSchema = z.object({
  /** WS namespace path registered on gateway, e.g. "chat:general". */
  channelName: z.string(),
  permissions: permissionsSchema.default({ publishers: [], subscribers: [] }),
  persistence: persistenceSchema.optional(),
  /** event-catalog FeatureBundle ref, e.g. "realtime@1.0.0". */
  eventBundle: z.string(),
  rateLimit: rateLimitSchema.optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const realtimeChannelStatusSchema = z.object({
  phase: phaseEnum.optional(),
  conditions: conditionsArraySchema.optional(),
  resources: z.object({
    gatewayChannelId: z.string().optional(),
    tableName: z.string().optional(),
    redisKeyspace: z.string().optional(),
    schemaFingerprint: z.string().optional(),
  }).optional(),
  observedGeneration: z.number().int().optional(),
});

export const realtimeChannelSchema = z.object({
  apiVersion: z.literal('platform.connorhoehn.dev/v1alpha1'),
  kind: z.literal('RealtimeChannel'),
  metadata: objectMetaSchema,
  spec: realtimeChannelSpecSchema,
  status: realtimeChannelStatusSchema.optional(),
});

export type RealtimeChannelSpec = z.infer<typeof realtimeChannelSpecSchema>;
export type RealtimeChannelStatus = z.infer<typeof realtimeChannelStatusSchema>;
export type RealtimeChannel = z.infer<typeof realtimeChannelSchema>;

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
export interface RealtimeChannelCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'RealtimeChannel';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: RealtimeChannelSpec;
  status?: RealtimeChannelStatus;
}
