/**
 * E2E test environment setup for RFQ Service.
 *
 * Sets default environment variables used by the service under test.
 * Override with .env.test or CI environment variables as needed.
 */

// Database
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://casp:casp@localhost:5432/casp_test';

// Redis
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';

// Kafka
process.env.KAFKA_BROKERS = process.env.TEST_KAFKA_BROKERS ?? 'localhost:9092';
process.env.KAFKA_CLIENT_ID = 'rfq-service-e2e-test';
process.env.KAFKA_CONSUMER_GROUP_ID = 'rfq-service-e2e-group';

// Auth
process.env.JWT_SECRET = 'e2e-test-secret-not-for-production';
process.env.RFQ_SERVICE_API_KEY = 'test-service-key';
process.env.RFQ_SERVICE_API_KEY_HASH = require('crypto')
  .createHash('sha256')
  .update('test-service-key')
  .digest('hex');

// Service port (not used in supertest but avoids startup warnings)
process.env.PORT = '3099';
