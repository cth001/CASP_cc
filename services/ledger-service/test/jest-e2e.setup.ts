process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://casp_user:casp_password@localhost:5432/casp_test';
process.env.KAFKA_BROKERS ??= 'localhost:9092';
process.env.LEDGER_SERVICE_PORT = '3010';
// Generate test service key hash
import * as crypto from 'crypto';
const testKey = process.env.TEST_SERVICE_KEY ?? 'ledger-e2e-test-key';
process.env.LEDGER_SERVICE_API_KEY_HASH = crypto
  .createHash('sha256')
  .update(testKey)
  .digest('hex');
