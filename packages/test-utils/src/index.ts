/**
 * @casp/test-utils — Shared integration test helpers
 *
 * Provides:
 *  - TestDatabase: connects to test PostgreSQL, runs migrations, cleans up
 *  - TestKafka: connects to test Kafka, creates producers/consumers
 *  - waitForCondition: polling helper for async assertions
 *  - generateTestIds: stable UUID generation for fixtures
 */

export * from './db';
export * from './kafka';
export * from './helpers';
