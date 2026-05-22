// crds/chatroom/types.ts
//
// Type definitions for the ChatRoom CRD.
// API group: platform.connorhoehn.dev/v1alpha1
//
// ChatRoom composes a child RealtimeChannel via owner references.

import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const chatRoomPermissionsSchema = z.object({
  publishers: z.array(z.string()).default([]),
  subscribers: z.array(z.string()).default([]),
});

const chatRoomPersistenceSchema = z.object({
  backend: z.enum(['ddb', 'redis', 'none']).default('none'),
  tableName: z.string().optional(),
  retentionDays: z.number().int().positive().optional(),
  retainOnDelete: z.boolean().default(true),
});

const chatRoomModerationSchema = z.object({
  maxMessageLength: z.number().int().positive().optional(),
  deleteRole: z.string().optional(),
});

export const chatRoomSpecSchema = z.object({
  /** WS namespace path registered on gateway, e.g. "chat:my-room". */
  channel: z.string(),
  /** event-catalog FeatureBundle ref, e.g. "chat@1.0.0". */
  eventBundle: z.string(),
  persistence: chatRoomPersistenceSchema.optional(),
  permissions: chatRoomPermissionsSchema.default({ publishers: [], subscribers: [] }),
  moderation: chatRoomModerationSchema.optional(),
});

const objectRefSchema = z.object({
  name: z.string(),
  namespace: z.string(),
});

export const chatRoomStatusSchema = z.object({
  phase: z.enum(['Pending', 'Provisioning', 'WaitingForChannel', 'Ready', 'Failed']).optional(),
  conditions: conditionsArraySchema.optional(),
  resources: z.object({
    realtimeChannelRef: objectRefSchema.optional(),
    messagesTable: z.string().optional(),
    schemaFingerprint: z.string().optional(),
  }).optional(),
  observedGeneration: z.number().int().optional(),
});

export const chatRoomSchema = z.object({
  apiVersion: z.literal('platform.connorhoehn.dev/v1alpha1'),
  kind: z.literal('ChatRoom'),
  metadata: objectMetaSchema,
  spec: chatRoomSpecSchema,
  status: chatRoomStatusSchema.optional(),
});

export type ChatRoomSpec = z.infer<typeof chatRoomSpecSchema>;
export type ChatRoomStatus = z.infer<typeof chatRoomStatusSchema>;
export type ChatRoom = z.infer<typeof chatRoomSchema>;

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
export interface ChatRoomCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'ChatRoom';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: ChatRoomSpec;
  status?: ChatRoomStatus;
}
