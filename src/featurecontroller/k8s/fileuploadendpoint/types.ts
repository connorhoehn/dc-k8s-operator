// src/featurecontroller/k8s/fileuploadendpoint/types.ts
//
// TypeScript interfaces for the FileUploadEndpoint CRD.
// These plain interfaces live under src/ (within rootDir).
// The zod schemas in crds/fileuploadendpoint/types.ts handle validation at the API boundary.

export interface FileUploadStorage {
  backend: 's3' | 'mns';
  bucketName?: string;
  region?: string;
  pathPrefix?: string;
}

export interface FileUploadPresignedUrl {
  expiresSec: number;
  maxSizeBytes?: number;
  allowedContentTypes?: string[];
}

export interface FileUploadScan {
  enabled: boolean;
  quarantineBucketName?: string;
}

export interface FileUploadPermissions {
  uploaders: string[];
  downloaders?: string[];
}

export interface FileUploadPersistence {
  retainOnDelete?: boolean;
}

export interface FileUploadEndpointSpec {
  /** Human-readable endpoint name. */
  name: string;
  /** event-catalog FeatureBundle ref, e.g. "file-upload@1.0.0". */
  eventBundle: string;
  /** Storage backend configuration. */
  storage: FileUploadStorage;
  /** Presigned URL generation settings. */
  presignedUrl: FileUploadPresignedUrl;
  /** Optional virus scanning with quarantine bucket. */
  scan?: FileUploadScan;
  /** Role-based upload/download access control. */
  permissions: FileUploadPermissions;
  /** Lifecycle: whether to retain buckets on CR deletion (default true). */
  persistence?: FileUploadPersistence;
}

export type FileUploadEndpointPhase =
  | 'Pending'
  | 'Provisioning'
  | 'Ready'
  | 'Failed';

export interface FileUploadEndpointCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

export interface FileUploadEndpointResources {
  bucketName?: string;
  schemaFingerprint?: string;
}

export interface FileUploadEndpointStatus {
  phase?: FileUploadEndpointPhase;
  conditions?: FileUploadEndpointCondition[];
  resources?: FileUploadEndpointResources;
  observedGeneration?: number;
}

/** Full CR shape as returned by applier.get(). */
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
