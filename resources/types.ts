export type ResourceCategory = 'primitive' | 'service' | 'security';

export type ResourceStatus = 'pending' | 'provisioning' | 'running' | 'degraded' | 'stopped' | 'failed';

export type ResourceSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface ResourceSizeConfig {
  size: ResourceSize;
  label: string;
  description: string;
  specs: Record<string, string | number | boolean>;
}

export interface ResourceTypeDefinition {
  kind: string;
  category: ResourceCategory;
  name: string;
  description: string;
  icon: string;
  sizes: ResourceSizeConfig[];
  configSchema: ConfigField[];
  connectionStringTemplate: string;
}

export interface ConfigField {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  default?: string | number | boolean;
  options?: string[];
  required?: boolean;
}

export interface ResourceInstance {
  id: string;
  kind: string;
  name: string;
  status: ResourceStatus;
  size: ResourceSize;
  config: Record<string, unknown>;
  ownerId: string;
  consumers: string[];
  connectionString: string;
  createdAt: number;
  updatedAt: number;
  metrics?: { requests: number; errors: number; latencyP50: number; latencyP99: number };
}

export interface Application {
  id: string;
  name: string;
  description?: string;
  environment: 'development' | 'staging' | 'production';
  status: 'active' | 'inactive';
  registeredAt: number;
  resources: string[]; // instance IDs owned
  consuming: string[]; // instance IDs consuming (not owner)
}
