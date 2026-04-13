process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://casp_user:casp_password@localhost:5432/casp_test';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.KAFKA_BROKERS ??= 'localhost:9092';
process.env.JWT_SECRET = 'test-jwt-secret-for-e2e-do-not-use-in-production';
process.env.IAM_SERVICE_PORT = '3005';
