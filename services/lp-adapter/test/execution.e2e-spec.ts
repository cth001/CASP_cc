import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { ExecutionService } from '../src/execution/execution.service';
import { LpRouterService } from '../src/providers/lp-router.service';
import { LpFillCallback } from '../src/common/lp-provider.interface';
import { ExecutionSubmittedPayload } from '../src/execution/dto/execution.dto';

/**
 * M15 LP Adapter — E2E Tests
 *
 * Uses in-memory stubs for:
 *   - DB_POOL   : mock PostgreSQL pool (tracks queries in-memory)
 *   - LpRouter  : controllable LP stub (synchronous fills, configurable failure)
 *   - Kafka     : consumer/producer not started (no real broker needed)
 *
 * Tests the full EXECUTION_SUBMITTED → LP routing → fill → Kafka publish chain.
 */

// ── In-memory DB stub ─────────────────────────────────────────────────────────

class InMemoryDb {
  private rows: Record<string, any>[] = [];
  private fillEvents: any[] = [];
  public queries: string[] = [];

  async query(sql: string, params?: any[]) {
    this.queries.push(sql.trim().split(/\s+/)[0].toUpperCase() + ':' + sql.substring(0, 40).trim());

    // findActiveExecution
    if (sql.includes("status IN ('PENDING','SUBMITTED_TO_LP','PARTIALLY_FILLED')") && params) {
      const orderId = params[0];
      const row = this.rows.find(
        (r) => r.order_id === orderId && ['PENDING','SUBMITTED_TO_LP','PARTIALLY_FILLED'].includes(r.status),
      );
      return { rows: row ? [row] : [] };
    }

    // findByLpOrderId
    if (sql.includes("lp_order_id = $1") && sql.includes("status NOT IN")) {
      const lpOrderId = params?.[0];
      const row = this.rows.find(
        (r) => r.lp_order_id === lpOrderId && !['FILLED','FAILED'].includes(r.status),
      );
      return { rows: row ? [row] : [] };
    }

    // findById
    if (sql.includes('FROM lp_executions WHERE id =')) {
      const id = params?.[0];
      const row = this.rows.find((r) => r.id === id);
      return { rows: row ? [row] : [] };
    }

    // getExecutionByOrderId
    if (sql.includes('FROM lp_executions WHERE order_id =')) {
      const orderId = params?.[0];
      const row = this.rows.find((r) => r.order_id === orderId);
      return { rows: row ? [row] : [] };
    }

    // INSERT lp_executions
    if (sql.includes('INSERT INTO lp_executions')) {
      const row = {
        id: `exec-${this.rows.length + 1}`,
        order_id: params![0],
        user_id: params![1],
        institution_id: params![2],
        lp_name: params![3],
        side: params![4],
        base_asset_symbol: params![5],
        quote_asset_symbol: params![6],
        target_base_amount: params![7],
        target_quote_amount: params![8],
        filled_base_amount: '0',
        filled_quote_amount: '0',
        fill_count: 0,
        lp_order_id: null,
        status: 'PENDING',
        failure_reason: null,
        submitted_to_lp_at: null,
        first_fill_at: null,
        fully_filled_at: null,
        failed_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.rows.push(row);
      return { rows: [row] };
    }

    // UPDATE lp_order_id + SUBMITTED_TO_LP
    if (sql.includes("status = 'SUBMITTED_TO_LP'") && params) {
      const [lpOrderId, id] = params;
      const row = this.rows.find((r) => r.id === id);
      if (row) { row.lp_order_id = lpOrderId; row.status = 'SUBMITTED_TO_LP'; row.submitted_to_lp_at = new Date().toISOString(); }
      return { rows: [] };
    }

    // UPDATE FAILED
    if (sql.includes("status = 'FAILED'") && params) {
      const [reason, id] = params;
      const row = this.rows.find((r) => r.id === id);
      if (row) { row.status = 'FAILED'; row.failure_reason = reason; row.failed_at = new Date().toISOString(); }
      return { rows: [] };
    }

    // INSERT lp_fill_events
    if (sql.includes('INSERT INTO lp_fill_events')) {
      this.fillEvents.push({ lp_execution_id: params![0], fill_base_amount: params![1] });
      return { rows: [] };
    }

    // UPDATE filled amounts (fill accumulation)
    if (sql.includes('filled_base_amount') && sql.includes('fill_count') && params) {
      const [filledBase, filledQuote, status, isFirstFill, isComplete, id] = params;
      const row = this.rows.find((r) => r.id === id);
      if (row) {
        row.filled_base_amount = filledBase;
        row.filled_quote_amount = filledQuote;
        row.fill_count += 1;
        row.status = status;
        if (isFirstFill) row.first_fill_at = new Date().toISOString();
        if (isComplete) row.fully_filled_at = new Date().toISOString();
      }
      return { rows: [] };
    }

    return { rows: [] };
  }

  getRow(orderId: string) {
    return this.rows.find((r) => r.order_id === orderId) ?? null;
  }
  getFillCount() { return this.fillEvents.length; }
}

// ── Controllable LP stub ──────────────────────────────────────────────────────

class LpRouterStub {
  activeProviderName = 'SIMULATED';
  private fillCallback: LpFillCallback | null = null;
  shouldFail = false;
  simulatePartials = false;
  calls: any[] = [];

  registerFillCallback(cb: LpFillCallback) { this.fillCallback = cb; }

  async submitOrder(params: any) {
    this.calls.push(params);
    if (this.shouldFail) throw new Error('LP unavailable');
    const lpOrderId = `SIM-${params.orderId}`;

    if (this.simulatePartials) {
      // Schedule two partial fills asynchronously
      setTimeout(async () => {
        await this.fillCallback?.({
          lpOrderId, fillBaseAmount: (parseFloat(params.baseAmount) * 0.6).toFixed(8),
          fillQuoteAmount: (parseFloat(params.quoteAmount) * 0.6).toFixed(8),
          isFinalFill: false, lpFillId: `fill1-${params.orderId}`,
        });
        setTimeout(async () => {
          await this.fillCallback?.({
            lpOrderId, fillBaseAmount: (parseFloat(params.baseAmount) * 0.4).toFixed(8),
            fillQuoteAmount: (parseFloat(params.quoteAmount) * 0.4).toFixed(8),
            isFinalFill: true, lpFillId: `fill2-${params.orderId}`,
          });
        }, 5);
      }, 5);
    } else {
      // Schedule immediate full fill
      setTimeout(async () => {
        await this.fillCallback?.({
          lpOrderId, fillBaseAmount: params.baseAmount,
          fillQuoteAmount: params.quoteAmount,
          isFinalFill: true, lpFillId: `fill-${params.orderId}`,
        });
      }, 5);
    }

    return { lpOrderId };
  }
}

// ── Kafka stub ────────────────────────────────────────────────────────────────

class KafkaProducerStub {
  published: { topic: string; payload: any }[] = [];
  async publishExecutionFilled(row: any, isComplete: boolean) {
    this.published.push({ topic: 'EXECUTION_FILLED', payload: { orderId: row.order_id, isComplete } });
  }
  async publishExecutionFailed(row: any, reason: string) {
    this.published.push({ topic: 'EXECUTION_FAILED', payload: { orderId: row.order_id, reason } });
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makePayload(overrides: Partial<ExecutionSubmittedPayload> = {}): ExecutionSubmittedPayload {
  return {
    orderId: `order-${Date.now()}-${Math.random().toString(36).slice(2,6)}`,
    userId: 'user-uuid-e2e',
    institutionId: null,
    side: 'BUY',
    baseAssetSymbol: 'BTC',
    quoteAssetSymbol: 'USDT',
    baseAmount: '1.00000000',
    quoteAmount: '50000.00000000',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── E2E Test Suite ────────────────────────────────────────────────────────────

describe('M15 LP Adapter — E2E', () => {
  let executionService: ExecutionService;
  let db: InMemoryDb;
  let lpStub: LpRouterStub;
  let kafkaStub: KafkaProducerStub;

  beforeEach(() => {
    db = new InMemoryDb();
    lpStub = new LpRouterStub();
    kafkaStub = new KafkaProducerStub();

    // Wire ExecutionService directly (no NestJS module overhead for E2E speed)
    executionService = new ExecutionService(db as any, lpStub as any);
    executionService.onModuleInit(); // registers fill callback on lpStub

    executionService.setPublishCallbacks(
      kafkaStub.publishExecutionFilled.bind(kafkaStub),
      kafkaStub.publishExecutionFailed.bind(kafkaStub),
    );
  });

  // ── Test 1: Full happy-path ───────────────────────────────────────────────

  it('1. EXECUTION_SUBMITTED → LP submit → full fill → EXECUTION_FILLED(isComplete=true)', async () => {
    const payload = makePayload();
    await executionService.handleExecutionSubmitted(payload);
    await wait(50); // allow async LP fill callback

    const row = db.getRow(payload.orderId);
    expect(row?.status).toBe('FILLED');
    expect(db.getFillCount()).toBe(1);

    const fillEvent = kafkaStub.published.find(
      (e) => e.topic === 'EXECUTION_FILLED' && e.payload.orderId === payload.orderId,
    );
    expect(fillEvent?.payload.isComplete).toBe(true);
  });

  // ── Test 2: Partial fill simulation ──────────────────────────────────────

  it('2. Two partial fills accumulate correctly → FILLED on second fill', async () => {
    lpStub.simulatePartials = true;
    const payload = makePayload({ baseAmount: '1.00000000', quoteAmount: '50000.00000000' });
    await executionService.handleExecutionSubmitted(payload);
    await wait(80); // allow both partial fill callbacks

    const row = db.getRow(payload.orderId);
    expect(row?.status).toBe('FILLED');
    expect(row?.fill_count).toBe(2);

    const published = kafkaStub.published.filter(
      (e) => e.topic === 'EXECUTION_FILLED' && e.payload.orderId === payload.orderId,
    );
    expect(published).toHaveLength(2);
    expect(published[0].payload.isComplete).toBe(false);  // first partial
    expect(published[1].payload.isComplete).toBe(true);   // final fill
  });

  // ── Test 3: LP failure → EXECUTION_FAILED published ──────────────────────

  it('3. LP submit failure → row FAILED → EXECUTION_FAILED published', async () => {
    lpStub.shouldFail = true;
    const payload = makePayload();
    await executionService.handleExecutionSubmitted(payload);

    const row = db.getRow(payload.orderId);
    expect(row?.status).toBe('FAILED');
    expect(row?.failure_reason).toContain('LP unavailable');

    const failEvent = kafkaStub.published.find(
      (e) => e.topic === 'EXECUTION_FAILED' && e.payload.orderId === payload.orderId,
    );
    expect(failEvent).toBeDefined();
  });

  // ── Test 4: Idempotent on duplicate EXECUTION_SUBMITTED ──────────────────

  it('4. duplicate EXECUTION_SUBMITTED is ignored — no double LP submit', async () => {
    const payload = makePayload();
    await executionService.handleExecutionSubmitted(payload);
    await wait(50);

    const firstLpCalls = lpStub.calls.length;
    // Send same payload again
    await executionService.handleExecutionSubmitted(payload);

    // LP should not be called again
    expect(lpStub.calls.length).toBe(firstLpCalls);
  });

  // ── Test 5: SELL order routing ────────────────────────────────────────────

  it('5. SELL order is routed with correct side', async () => {
    const payload = makePayload({ side: 'SELL', orderId: `sell-${Date.now()}` });
    await executionService.handleExecutionSubmitted(payload);
    await wait(50);

    expect(lpStub.calls[0]?.side).toBe('SELL');
    const row = db.getRow(payload.orderId);
    expect(row?.side).toBe('SELL');
    expect(row?.status).toBe('FILLED');
  });

  // ── Test 6: Multiple concurrent orders ───────────────────────────────────

  it('6. multiple concurrent orders processed independently', async () => {
    const payloads = [
      makePayload({ orderId: `order-a-${Date.now()}` }),
      makePayload({ orderId: `order-b-${Date.now()}` }),
      makePayload({ orderId: `order-c-${Date.now()}` }),
    ];

    await Promise.all(payloads.map((p) => executionService.handleExecutionSubmitted(p)));
    await wait(80);

    for (const p of payloads) {
      const row = db.getRow(p.orderId);
      expect(row?.status).toBe('FILLED');
    }

    const totalPublished = kafkaStub.published.filter((e) => e.topic === 'EXECUTION_FILLED' && e.payload.isComplete);
    expect(totalPublished).toHaveLength(3);
  });

  // ── Test 7: Fill audit log created for each fill ──────────────────────────

  it('7. lp_fill_events audit record created for each fill', async () => {
    const payload = makePayload();
    await executionService.handleExecutionSubmitted(payload);
    await wait(50);

    expect(db.getFillCount()).toBeGreaterThanOrEqual(1);
  });

  // ── Test 8: LP order ID persisted on execution row ────────────────────────

  it('8. lp_order_id is persisted to lp_executions row after LP submission', async () => {
    const payload = makePayload();
    await executionService.handleExecutionSubmitted(payload);
    await wait(10); // enough for submit but before fill

    const row = db.getRow(payload.orderId);
    expect(row?.lp_order_id).toMatch(/^SIM-/);
  });

  // ── Test 9: getExecutionByOrderId returns most recent row ─────────────────

  it('9. getExecutionByOrderId returns the execution row after processing', async () => {
    const payload = makePayload();
    await executionService.handleExecutionSubmitted(payload);
    await wait(50);

    const row = await executionService.getExecutionByOrderId(payload.orderId);
    expect(row).not.toBeNull();
    expect(row?.order_id).toBe(payload.orderId);
  });

  // ── Test 10: Institution ID propagated to execution row ───────────────────

  it('10. institutionId from payload is stored in lp_executions row', async () => {
    const payload = makePayload({ institutionId: 'inst-uuid-123', orderId: `inst-order-${Date.now()}` });
    await executionService.handleExecutionSubmitted(payload);

    const row = db.getRow(payload.orderId);
    expect(row?.institution_id).toBe('inst-uuid-123');
  });
});
