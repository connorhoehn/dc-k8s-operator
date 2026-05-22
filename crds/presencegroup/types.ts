// crds/presencegroup/types.ts
//
// Type definitions for the PresenceGroup CRD.
// API group: platform.connorhoehn.dev/v1alpha1
//
// PresenceGroup composes a child RealtimeChannel via owner references.

import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

export const presenceGroupSpecSchema = z.object({
  /** WS namespace path registered on gateway, e.g. "presence:workspace". */
  channel: z.string(),
  /** event-catalog FeatureBundle ref, typically "presence@1.0.0". */
  eventBundle: z.string(),
  /** Heartbeat interval in milliseconds clients must send pings. */
  heartbeatInterval: z.number().int().positive().optional(),
  /** How long (ms) since last heartbeat before a member is marked stale/removed. */
  staleTimeout: z.number().int().positive().optional(),
  /** Maximum concurrent presence members. */
  maxMembers: z.number().int().positive().optional(),
});

const objectRefSchema = z.object({
  name: z.string(),
  namespace: z.string(),
});

export const presenceGroupStatusSchema = z.object({
  phase: z.enum(['Pending', 'Provisioning', 'WaitingForChannel', 'Ready', 'Failed']).optional(),
  conditions: conditionsArraySchema.optional(),
  resources: z.object({
    realtimeChannelRef: objectRefSchema.optional(),
    presenceConfigKey: z.string().optional(),
  }).optional(),
  observedGeneration: z.number().int().optional(),
});

export const presenceGroupSchema = z.object({
  apiVersion: z.literal('platform.connorhoehn.dev/v1alpha1'),
  kind: z.literal('PresenceGroup'),
  metadata: objectMetaSchema,
  spec: presenceGroupSpecSchema,
  status: presenceGroupStatusSchema.optional(),
});

export type PresenceGroupSpec = z.infer<typeof presenceGroupSpecSchema>;
export type PresenceGroupStatus = z.infer<typeof presenceGroupStatusSchema>;
export type PresenceGroup = z.infer<typeof presenceGroupSchema>;

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
export interface PresenceGroupCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'PresenceGroup';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: PresenceGroupSpec;
  status?: PresenceGroupStatus;
}
