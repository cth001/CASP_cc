import { createHash } from 'crypto';

/**
 * waitForCondition — poll until predicate is truthy or timeout.
 *
 * Usage:
 *   await waitForCondition(async () => {
 *     const row = await db.query('SELECT status FROM orders WHERE id=$1', [id]);
 *     return row.rows[0]?.status === 'SETTLED';
 *   }, 10_000, 200);
 */
export async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  pollIntervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(pollIntervalMs);
  }
  throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic UUID from a seed string (for stable fixture IDs in tests).
 * Format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx (UUID v4 shape, seeded)
 */
export function seedUuid(seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `${(parseInt(hash[16], 16) & 0x3 | 0x8).toString(16)}${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

/** Standard test user IDs — reused across all integration test suites */
export const TEST_IDS = {
  USER_A:        seedUuid('test-user-a'),
  USER_B:        seedUuid('test-user-b'),
  INSTITUTION:   seedUuid('test-institution'),
  QUOTE_1:       seedUuid('test-quote-1'),
  QUOTE_2:       seedUuid('test-quote-2'),
  AUTH_1:        seedUuid('test-auth-1'),
  ORDER_1:       seedUuid('test-order-1'),
};

/** Standard test assets */
export const ASSETS = {
  BTC:  'BTC',
  ETH:  'ETH',
  USDT: 'USDT',
  USDC: 'USDC',
} as const;

/** Standard test chains */
export const CHAINS = {
  ETHEREUM: 'ETHEREUM',
  BITCOIN:  'BITCOIN',
  TRON:     'TRON',
} as const;

/** Generate a random test tx hash */
export function randomTxHash(chain = 'ETHEREUM'): string {
  const hash = createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex');
  return chain === 'BITCOIN' ? hash : `0x${hash}`;
}
