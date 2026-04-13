/** @type {import('jest').Config} */
module.exports = {
  displayName: 'integration',
  preset: 'ts-jest',
  testEnvironment: 'node',

  // All three integration suites
  roots: [
    '<rootDir>/ledger',
    '<rootDir>/trade-chain',
    '<rootDir>/fund-flow',
  ],

  testMatch: ['**/*.integration.spec.ts'],

  // ts-jest config — resolve path aliases
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/../../tsconfig.json',
        diagnostics: { warnOnly: true },
      },
    ],
  },

  moduleNameMapper: {
    '^@casp/test-utils$': '<rootDir>/../../packages/test-utils/src/index.ts',
  },

  // Integration tests hit real infrastructure — give them room
  testTimeout: 60_000,

  // Run suites serially so each DB starts clean
  maxWorkers: 1,

  // Verbose output so CI shows every test result
  verbose: true,

  // Collect coverage only when explicitly requested
  collectCoverage: false,

  globalSetup: undefined,
  globalTeardown: undefined,
};
