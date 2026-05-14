module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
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
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }]
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/__tests__/**'
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html']
};
