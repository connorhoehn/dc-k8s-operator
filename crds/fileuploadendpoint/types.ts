// crds/fileuploadendpoint/types.ts
//
// Type definitions for the FileUploadEndpoint CRD.
// API group: platform.connorhoehn.dev/v1alpha1
//
// FileUploadEndpoint provisions an S3/MNS bucket and registers a gateway route
// for presigned URL issuance.  Optional virus-scan quarantine bucket.

import { z } from 'zod';
import { conditionsArraySchema } from '../_shared/conditions';
import { objectMetaSchema } from '../_shared/metadata';

const storageSchema = z.object({
  backend: z.enum(['s3', 'mns']),
  bucketName: z.string().optional(),
  region: z.string().optional(),
  pathPrefix: z.string().optional(),
});

const presignedUrlSchema = z.object({
  expiresSec: z.number().int().positive().default(3600),
  maxSizeBytes: z.number().int().positive().optional(),
  allowedContentTypes: z.array(z.string()).optional(),
});

const scanSchema = z.object({
  enabled: z.boolean(),
  quarantineBucketName: z.string().optional(),
});

const fileUploadPermissionsSchema = z.object({
  uploaders: z.array(z.string()),
  downloaders: z.array(z.string()).optional(),
});

const persistenceSchema = z.object({
  retainOnDelete: z.boolean().default(true),
});

export const fileUploadEndpointSpecSchema = z.object({
  /** Human-readable name for this endpoint. */
  name: z.string(),
  /** event-catalog FeatureBundle ref, e.g. "file-upload@1.0.0". */
  eventBundle: z.string(),
  /** Storage backend configuration. */
  storage: storageSchema,
  /** Presigned URL generation settings. */
  presignedUrl: presignedUrlSchema,
  /** Optional virus scanning with quarantine. */
  scan: scanSchema.optional(),
  /** Role-based upload/download access control. */
  permissions: fileUploadPermissionsSchema,
  /** Lifecycle: whether to retain buckets on CR deletion (default true). */
  persistence: persistenceSchema.optional(),
});

export const fileUploadEndpointStatusSchema = z.object({
  phase: z.enum(['Pending', 'Provisioning', 'Ready', 'Failed']).optional(),
  conditions: conditionsArraySchema.optional(),
  resources: z.object({
    bucketName: z.string().optional(),
    schemaFingerprint: z.string().optional(),
  }).optional(),
  observedGeneration: z.number().int().optional(),
});

export const fileUploadEndpointSchema = z.object({
  apiVersion: z.literal('platform.connorhoehn.dev/v1alpha1'),
  kind: z.literal('FileUploadEndpoint'),
  metadata: objectMetaSchema,
  spec: fileUploadEndpointSpecSchema,
  status: fileUploadEndpointStatusSchema.optional(),
});

export type FileUploadEndpointSpec = z.infer<typeof fileUploadEndpointSpecSchema>;
export type FileUploadEndpointStatus = z.infer<typeof fileUploadEndpointStatusSchema>;
export type FileUploadEndpoint = z.infer<typeof fileUploadEndpointSchema>;

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
export interface FileUploadEndpointCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'FileUploadEndpoint';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: FileUploadEndpointSpec;
  status?: FileUploadEndpointStatus;
}
