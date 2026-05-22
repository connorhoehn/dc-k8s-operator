// crds/videohangout/types.ts
//
// Type definitions for the VideoHangout CRD.
// API group: platform.connorhoehn.dev/v1alpha1
//
// VideoHangout publishes channel config so the gateway routes video signaling.
// It does NOT own LVS session lifecycle — LVS manages sessions on-demand.

import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const lvsConfigSchema = z.object({
  baseUrl: z.string().url(),
  sessionType: z.enum(['hangout', 'call', 'stream']),
  maxParticipants: z.number().int().positive().optional(),
  recording: z.object({
    enabled: z.boolean(),
    s3Bucket: z.string().optional(),
  }).optional(),
});

const videoHangoutPermissionsSchema = z.object({
  hosts: z.array(z.string()),
  participants: z.array(z.string()),
  viewers: z.array(z.string()).optional(),
});

export const videoHangoutSpecSchema = z.object({
  /** Signaling channel name, e.g. "video:my-room". */
  channel: z.string(),
  /** event-catalog FeatureBundle ref, e.g. "video-hangout@1.0.0". */
  eventBundle: z.string(),
  /** LVS connection config. Reconciler does NOT own LVS session lifecycle. */
  lvsConfig: lvsConfigSchema,
  /** Role-based access control for hosts, participants, and optional viewers. */
  permissions: videoHangoutPermissionsSchema,
});

const objectRefSchema = z.object({
  name: z.string(),
  namespace: z.string(),
});

export const videoHangoutStatusSchema = z.object({
  phase: z.enum(['Pending', 'WaitingForChannel', 'Ready', 'Failed']).optional(),
  conditions: conditionsArraySchema.optional(),
  resources: z.object({
    realtimeChannelRef: objectRefSchema.optional(),
    lvsHealthOk: z.boolean().optional(),
    schemaFingerprint: z.string().optional(),
  }).optional(),
  observedGeneration: z.number().int().optional(),
});

export const videoHangoutSchema = z.object({
  apiVersion: z.literal('platform.connorhoehn.dev/v1alpha1'),
  kind: z.literal('VideoHangout'),
  metadata: objectMetaSchema,
  spec: videoHangoutSpecSchema,
  status: videoHangoutStatusSchema.optional(),
});

export type VideoHangoutSpec = z.infer<typeof videoHangoutSpecSchema>;
export type VideoHangoutStatus = z.infer<typeof videoHangoutStatusSchema>;
export type VideoHangout = z.infer<typeof videoHangoutSchema>;

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
export interface VideoHangoutCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'VideoHangout';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: VideoHangoutSpec;
  status?: VideoHangoutStatus;
}
