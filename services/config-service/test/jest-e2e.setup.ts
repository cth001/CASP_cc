import * as crypto from 'crypto';

// Pre-hash the test service key so InternalAuthGuard accepts it
const TEST_KEY = 'test-service-api-key-for-e2e';
const hash = crypto.createHash('sha256').update(TEST_KEY).digest('hex');

process.env.TEST_SERVICE_KEY = TEST_KEY;
process.env.CONFIG_SERVICE_API_KEY_HASH = hash;
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://casp_user:casp_password@localhost:5432/casp_test';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.KAFKA_BROKERS ??= 'localhost:9092';
