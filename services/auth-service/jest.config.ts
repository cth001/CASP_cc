import type { Config } from 'jest';

const config: Config = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: { '^.+\\.(t|j)s$': 'ts-jest' },
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
  testEnvironment: 'node',
  moduleNameMapper: {
    '^@casp/shared$': '<rootDir>/../../packages/shared/src/index.ts',
    '^@casp/auth-sdk$': '<rootDir>/../../packages/auth-sdk/src/index.ts',
  },
};

export default config;
