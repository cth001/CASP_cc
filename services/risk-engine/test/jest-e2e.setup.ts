process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://casp_user:casp_password@localhost:5432/casp_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/2';
process.env.KAFKA_BROKERS = process.env.TEST_KAFKA_BROKERS ?? 'localhost:9092';
process.env.KAFKA_CLIENT_ID = 'risk-engine-e2e-test';
process.env.KAFKA_CONSUMER_GROUP_ID = 'risk-engine-e2e-group';
process.env.JWT_SECRET = 'e2e-test-secret-not-for-production';
process.env.RISK_ENGINE_API_KEY = 'test-service-key';
process.env.RISK_ENGINE_API_KEY_HASH = require('crypto')
  .createHash('sha256')
  .update('test-service-key')
  .digest('hex');
process.env.PORT = '3098';
