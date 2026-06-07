// Bound worker concurrency to keep ts-jest from OOM'ing the dev box.
// Override with JEST_MAX_WORKERS=N for CI machines with dedicated RAM.
const maxWorkers = process.env.JEST_MAX_WORKERS || '25%';

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  maxWorkers,
  workerIdleMemoryLimit: '512MB',
  roots: ['<rootDir>/src', '<rootDir>/test'],
  testMatch: [
    '**/__tests__/**/*.ts',
    '**/test/**/*.test.ts',
    '**/?(*.)+(spec|test).ts'
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    // e2e and k8s-rbac require a live cluster (kind/envtest); deferred to a
    // dedicated CI job. Run manually with OPERATOR_E2E=1.
    '<rootDir>/test/operator-e2e/',
    '<rootDir>/test/k8s-rbac/',
    // CLI tests reference src/cli/ which does not exist yet (future wave).
    '<rootDir>/test/cli/',
    // Internal test helper — not a test suite
    '.*/__tests__/testHelpers\\.ts$',
  ],
  transform: {
    // isolatedModules lives in tsconfig.test.json — it's required for ts-jest
    // 29 + moduleResolution=node16 to resolve package.json `exports` subpaths
    // (e.g. distributed-core/common, distributed-core/monitoring) the same way
    // `tsc -p` does. Without it, ts-jest's LanguageService emits TS2307.
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json', diagnostics: { ignoreCodes: [151002] } }]
  },
  // node16 moduleResolution requires .js extensions in source; strip them so
  // ts-jest can resolve the underlying .ts files during test runs.
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/__tests__/**'
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html']
};
