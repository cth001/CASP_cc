import { Pool, PoolClient } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

const TEST_DB_HOST     = process.env.TEST_DB_HOST     ?? 'localhost';
const TEST_DB_PORT     = parseInt(process.env.TEST_DB_PORT ?? '5433', 10);
const TEST_DB_USER     = process.env.TEST_DB_USER     ?? 'casp_test';
const TEST_DB_PASSWORD = process.env.TEST_DB_PASSWORD ?? 'casp_test_secret';

/**
 * TestDatabase — wraps a pg.Pool for integration tests.
 *
 * Usage:
 *   const db = new TestDatabase('casp_test_ledger');
 *   await db.connect();
 *   await db.runMigrations(path.join(__dirname, '../../../services/ledger-service/migrations'));
 *   // ... run tests ...
 *   await db.truncateAll();
 *   await db.disconnect();
 */
export class TestDatabase {
  readonly pool: Pool;
  private migrated = false;

  constructor(private readonly dbName: string) {
    this.pool = new Pool({
      host:     TEST_DB_HOST,
      port:     TEST_DB_PORT,
      database: dbName,
      user:     TEST_DB_USER,
      password: TEST_DB_PASSWORD,
      max: 5,
    });
  }

  async connect(): Promise<void> {
    // Verify connectivity
    const client = await this.pool.connect();
    client.release();
  }

  /**
   * Run all .sql migration files in a directory, in alphabetical order.
   * Safe to call multiple times — uses CREATE TABLE IF NOT EXISTS pattern
   * (relies on migrations being idempotent).
   */
  async runMigrations(migrationsDir: string): Promise<void> {
    if (!fs.existsSync(migrationsDir)) {
      throw new Error(`Migrations directory not found: ${migrationsDir}`);
    }

    const files = fs.readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const client = await this.pool.connect();
    try {
      for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
        // Wrap in transaction per file
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('COMMIT');
          console.log(`  ✓ Migration: ${file}`);
        } catch (err) {
          await client.query('ROLLBACK');
          // Ignore "already exists" errors (idempotent rerun)
          if ((err as any).code !== '42P07' && (err as any).code !== '42710') {
            throw err;
          }
        }
      }
    } finally {
      client.release();
    }
    this.migrated = true;
  }

  /**
   * Truncate all non-system tables — used between tests for clean state.
   * Preserves schema (tables, indexes, functions).
   */
  async truncateAll(schema = 'public'): Promise<void> {
    const res = await this.pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
      [schema],
    );
    if (res.rows.length === 0) return;

    const tables = res.rows.map((r) => `"${r.tablename}"`).join(', ');
    await this.pool.query(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
  }

  async query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }> {
    return this.pool.query<T>(sql, params);
  }

  async disconnect(): Promise<void> {
    await this.pool.end();
  }
}
