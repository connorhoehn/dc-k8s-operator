// src/controlplane/k8s/workload/__tests__/PodSpecBuilder.test.ts

import { describe, test, expect } from '@jest/globals';
import { buildPodSpec, buildPlacement } from '../PodSpecBuilder';
import type { WorkloadSpec } from '../types';

function baseSpec(overrides: Partial<WorkloadSpec> = {}): WorkloadSpec {
  return { image: 'my-app:1.0.0', ...overrides };
}

describe('buildPodSpec (hub#1528)', () => {
  test('container name matches workload name', () => {
    const pod = buildPodSpec('my-service', baseSpec());
    expect(pod.containers[0].name).toBe('my-service');
  });

  test('container image is copied from spec.image', () => {
    const pod = buildPodSpec('app', baseSpec({ image: 'repo/image:2.3.0' }));
    expect(pod.containers[0].image).toBe('repo/image:2.3.0');
  });

  test('command and args are forwarded', () => {
    const pod = buildPodSpec('app', baseSpec({ command: ['/bin/sh'], args: ['-c', 'echo hi'] }));
    expect(pod.containers[0].command).toEqual(['/bin/sh']);
    expect(pod.containers[0].args).toEqual(['-c', 'echo hi']);
  });

  test('command absent when not specified', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.containers[0].command).toBeUndefined();
  });

  test('env vars are copied', () => {
    const pod = buildPodSpec('app', baseSpec({
      env: [
        { name: 'PORT', value: '8080' },
        { name: 'SECRET', valueFrom: { secretKeyRef: { name: 'my-secret', key: 'token' } } },
      ],
    }));
    const env = pod.containers[0].env ?? [];
    expect(env).toHaveLength(2);
    expect(env[0]).toEqual({ name: 'PORT', value: '8080' });
    expect(env[1].valueFrom?.secretKeyRef).toEqual({ name: 'my-secret', key: 'token' });
  });

  test('envFrom sources are copied', () => {
    const pod = buildPodSpec('app', baseSpec({
      envFrom: [{ configMapRef: { name: 'app-config' }, prefix: 'APP_' }],
    }));
    const envFrom = pod.containers[0].envFrom ?? [];
    expect(envFrom[0].configMapRef?.name).toBe('app-config');
    expect(envFrom[0].prefix).toBe('APP_');
  });

  test('envFrom secretRef source is mapped correctly', () => {
    const pod = buildPodSpec('app', baseSpec({
      envFrom: [{ secretRef: { name: 'my-secret' } }],
    }));
    const envFrom = pod.containers[0].envFrom ?? [];
    expect(envFrom[0].secretRef?.name).toBe('my-secret');
  });

  test('resource requests/limits are set', () => {
    const pod = buildPodSpec('app', baseSpec({
      resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m' } },
    }));
    expect(pod.containers[0].resources.requests?.cpu).toBe('100m');
    expect(pod.containers[0].resources.limits?.cpu).toBe('500m');
  });

  test('terminationGracePeriodSeconds defaults to 30', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.terminationGracePeriodSeconds).toBe(30);
  });

  test('terminationGracePeriodSeconds respects spec value', () => {
    const pod = buildPodSpec('app', baseSpec({ terminationGracePeriodSeconds: 60 }));
    expect(pod.terminationGracePeriodSeconds).toBe(60);
  });

  test('restartPolicy is Always', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.restartPolicy).toBe('Always');
  });

  test('terminationMessagePolicy is FallbackToLogsOnError', () => {
    const pod = buildPodSpec('app', baseSpec());
    expect(pod.containers[0].terminationMessagePolicy).toBe('FallbackToLogsOnError');
  });

  describe('placement (hub#1534)', () => {
    test('zoneSpread=true adds TopologySpreadConstraint across zones', () => {
      const pod = buildPodSpec('svc', baseSpec({ placement: { zoneSpread: true } }));
      expect(pod.topologySpreadConstraints).toHaveLength(1);
      const tsc = pod.topologySpreadConstraints![0];
      expect(tsc.topologyKey).toBe('topology.kubernetes.io/zone');
      expect(tsc.whenUnsatisfiable).toBe('DoNotSchedule');
      expect(tsc.maxSkew).toBe(1);
      expect(tsc.labelSelector.matchLabels['distributed-core.dev/workload']).toBe('svc');
    });

    test('antiAffinity=hard adds requiredDuringSchedulingIgnoredDuringExecution', () => {
      const pod = buildPodSpec('svc', baseSpec({ placement: { antiAffinity: 'hard' } }));
      const required = pod.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
      expect(required).toHaveLength(1);
      expect(required![0].topologyKey).toBe('kubernetes.io/hostname');
      expect(required![0].labelSelector.matchExpressions[0].values).toContain('svc');
      expect(pod.affinity?.podAntiAffinity?.preferredDuringSchedulingIgnoredDuringExecution).toBeUndefined();
    });

    test('antiAffinity=soft adds preferredDuringSchedulingIgnoredDuringExecution with weight=100', () => {
      const pod = buildPodSpec('svc', baseSpec({ placement: { antiAffinity: 'soft' } }));
      const preferred = pod.affinity?.podAntiAffinity?.preferredDuringSchedulingIgnoredDuringExecution;
      expect(preferred).toHaveLength(1);
      expect(preferred![0].weight).toBe(100);
      expect(preferred![0].podAffinityTerm.topologyKey).toBe('kubernetes.io/hostname');
      expect(pod.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution).toBeUndefined();
    });
  });

  describe('security context defaults (hub#1530)', () => {
    test('pod securityContext runAsNonRoot=true', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.securityContext.runAsNonRoot).toBe(true);
    });

    test('pod securityContext seccompProfile=RuntimeDefault', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.securityContext.seccompProfile.type).toBe('RuntimeDefault');
    });

    test('container securityContext runAsNonRoot=true', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.runAsNonRoot).toBe(true);
    });

    test('container securityContext readOnlyRootFilesystem=true', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
    });

    test('container securityContext allowPrivilegeEscalation=false', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.allowPrivilegeEscalation).toBe(false);
    });

    test('container securityContext capabilities.drop=ALL', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.capabilities.drop).toContain('ALL');
    });

    test('container securityContext seccompProfile=RuntimeDefault', () => {
      const pod = buildPodSpec('app', baseSpec());
      expect(pod.containers[0].securityContext.seccompProfile.type).toBe('RuntimeDefault');
    });
  });
});

describe('buildPlacement', () => {
  test('zoneSpread=true adds topologySpreadConstraints with zone topology key', () => {
    const result = buildPlacement('my-app', { zoneSpread: true });
    expect(result.topologySpreadConstraints).toHaveLength(1);
    expect(result.topologySpreadConstraints![0].topologyKey).toBe('topology.kubernetes.io/zone');
    expect(result.topologySpreadConstraints![0].labelSelector!.matchLabels!['distributed-core.dev/workload']).toBe('my-app');
  });

  test('antiAffinity=hard uses requiredDuringSchedulingIgnoredDuringExecution', () => {
    const result = buildPlacement('my-app', { antiAffinity: 'hard' });
    expect(result.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution).toHaveLength(1);
    expect(result.affinity?.podAntiAffinity?.preferredDuringSchedulingIgnoredDuringExecution).toBeUndefined();
  });

  test('antiAffinity=soft uses preferredDuringSchedulingIgnoredDuringExecution with weight=100', () => {
    const result = buildPlacement('my-app', { antiAffinity: 'soft' });
    const preferred = result.affinity?.podAntiAffinity?.preferredDuringSchedulingIgnoredDuringExecution;
    expect(preferred).toHaveLength(1);
    expect(preferred![0].weight).toBe(100);
    expect(result.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution).toBeUndefined();
  });

  test('zoneSpread and antiAffinity can both be set simultaneously', () => {
    const result = buildPlacement('my-app', { zoneSpread: true, antiAffinity: 'hard' });
    expect(result.topologySpreadConstraints).toHaveLength(1);
    expect(result.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution).toHaveLength(1);
  });
});
