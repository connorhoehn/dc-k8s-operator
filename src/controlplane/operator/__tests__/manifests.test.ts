import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../..');
const CHART = path.join(ROOT, 'helm/distributed-core-operator/templates');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('operator manifests', () => {
  it('the init container waits only for CRDs the chart installs', () => {
    const installed = fs
      .readdirSync(path.join(CHART, 'crds'))
      .flatMap((f) => [...read(`helm/distributed-core-operator/templates/crds/${f}`).matchAll(/^ {2}name: (\w+\.distributed-core\.dev)$/gm)])
      .map((m) => m[1]);
    const waitedFor = [...read('helm/distributed-core-operator/templates/deployment.yaml').matchAll(/^\s+(\w+\.distributed-core\.dev)$/gm)]
      .map((m) => m[1]);

    expect(waitedFor.length).toBeGreaterThan(0);
    expect(waitedFor.filter((crd) => !installed.includes(crd))).toEqual([]);
  });

  it.each([
    'deploy/kustomize/base/operator/deployment.yaml',
    'deploy/kustomize/overlays/dev/operator-patch.yaml',
    'deploy/kustomize/overlays/prod/operator-patch.yaml',
  ])('%s sets only variables the operator reads', (file) => {
    const source = read('src/controlplane/operator/cmd/operator.ts');
    const names = [...read(file).matchAll(/- name: ([A-Z][A-Z_]+)$/gm)].map((m) => m[1]);

    expect(names).toContain('LEADER_ELECTION');
    expect(names.filter((n) => !source.includes(`process.env.${n}`))).toEqual([]);
  });

  it('the image health check uses the operator default health port', () => {
    const port = /HEALTH_PORT \?\? (\d+)/.exec(read('src/controlplane/operator/cmd/operator.ts'))![1];
    expect(read('Dockerfile.operator')).toContain(`\${HEALTH_PORT:-${port}}/healthz`);
  });

  // The image runs `npm prune --omit=dev`, which drops a package that is also a dev dependency.
  it('distributed-core is only a runtime dependency', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.dependencies['distributed-core']).toMatch(/#[0-9a-f]{40}$/);
    expect(pkg.devDependencies['distributed-core']).toBeUndefined();
  });
});
