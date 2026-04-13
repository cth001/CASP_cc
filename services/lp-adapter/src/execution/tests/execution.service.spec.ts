import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionService } from '../execution.service';
import { LpRouterService } from '../../providers/lp-router.service';
import { LpFillCallback } from '../../common/lp-provider.interface';
import { LpExecutionRow, ExecutionSubmittedPayload } from '../dto/execution.dto';

// ── Mock factory helpers ──────────────────────────────────────────────────────

function makeRow(overrides: Partial<LpExecutionRow> = {}): LpExecutionRow {
  return {
    id: 'exec-uuid-1',
    order_id: 'order-uuid-1',
    user_id: 'user-uuid-1',
    institution_id: null,
    lp_name: 'SIMULATED',
    lp_order_id: 'SIM-lp-1',
    side: 'BUY',
    base_asset_symbol: 'BTC',
    quote_asset_symbol: 'USDT',
    target_base_amount: '1.00000000',
    target_quote_amount: '50000.00',
    filled_base_amount: '0',
    filled_quote_amount: '0',
    fill_count: 0,
    status: 'SUBMITTED_TO_LP',
    failure_reason: null,
    submitted_to_lp_at: null,
    first_fill_at: null,
    fully_filled_at: null,
    failed_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makePayload(overrides: Partial<ExecutionSubmittedPayload> = {}): ExecutionSubmittedPayload {
  return {
    orderId: 'order-uuid-1',
    userId: 'user-uuid-1',
    institutionId: null,
    side: 'BUY',
    baseAssetSymbol: 'BTC',
    quoteAssetSymbol: 'USDT',
    baseAmount: '1.00000000',
    quoteAmount: '50000.00',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ── Test suite ────────────────────────────────────────────────────────────────

describe('ExecutionService', () => {
  let service: ExecutionService;
  let mockDb: { query: jest.Mock };
  let mockRouter: {
    activeProviderName: string;
    registerFillCallback: jest.Mock;
    submitOrder: jest.Mock;
  };
  let capturedFillCallback: LpFillCallback | null = null;

  beforeEach(async () => {
    mockDb = {
      query: jest.fn(),
    };

    mockRouter = {
      activeProviderName: 'SIMULATED',
      registerFillCallback: jest.fn((cb: LpFillCallback) => { capturedFillCallback = cb; }),
      submitOrder: jest.fn().mockResolvedValue({ lpOrderId: 'SIM-lp-1' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExecutionService,
        { provide: 'DB_POOL', useValue: mockDb },
        { provide: LpRouterService, useValue: mockRouter },
      ],
    }).compile();

    service = module.get<ExecutionService>(ExecutionService);
    service.onModuleInit();
    capturedFillCallback = null;
    // onModuleInit registers the fill callback
  });

  afterEach(() => jest.clearAllMocks());

  // ── 1. handleExecutionSubmitted — happy path ──────────────────────────────

  it('1. creates PENDING row and submits to LP on EXECUTION_SUBMITTED', async () => {
    // findActiveExecution → no existing
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })           // findActiveExecution
      .mockResolvedValueOnce({ rows: [makeRow({ status: 'PENDING' })] }) // createExecution INSERT
      .mockResolvedValueOnce({ rows: [] });            // UPDATE to SUBMITTED_TO_LP

    await service.handleExecutionSubmitted(makePayload());

    expect(mockDb.query).toHaveBeenCalledTimes(3);
    expect(mockRouter.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'order-uuid-1', side: 'BUY' }),
    );
  });

  // ── 2. Idempotency — duplicate EXECUTION_SUBMITTED ────────────────────────

  it('2. skips duplicate EXECUTION_SUBMITTED (idempotency guard)', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ status: 'SUBMITTED_TO_LP' })] });

    await service.handleExecutionSubmitted(makePayload());

    // Only one query (findActiveExecution), no INSERT, no LP submit
    expect(mockDb.query).toHaveBeenCalledTimes(1);
    expect(mockRouter.submitOrder).not.toHaveBeenCalled();
  });

  // ── 3. LP submit failure → marks FAILED + publishes ──────────────────────

  it('3. marks FAILED and publishes when LP submit throws', async () => {
    const failedRow = makeRow({ status: 'FAILED', failure_reason: 'LP submit failed: timeout' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })              // findActiveExecution
      .mockResolvedValueOnce({ rows: [makeRow({ status: 'PENDING', lp_order_id: null })] }) // createExecution
      .mockResolvedValueOnce({ rows: [] })              // markFailed UPDATE
      .mockResolvedValueOnce({ rows: [failedRow] });    // findById after markFailed

    mockRouter.submitOrder.mockRejectedValueOnce(new Error('timeout'));

    const publishFailed = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(jest.fn(), publishFailed);

    await service.handleExecutionSubmitted(makePayload());

    expect(publishFailed).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FAILED' }),
      expect.stringContaining('LP submit failed'),
    );
  });

  // ── 4. onModuleInit registers fill callback ───────────────────────────────

  it('4. registers fill callback on LpRouter during onModuleInit', () => {
    expect(mockRouter.registerFillCallback).toHaveBeenCalledWith(expect.any(Function));
  });

  // ── 5. Full fill → status=FILLED, isComplete=true ────────────────────────

  it('5. processes complete fill: status transitions to FILLED, publishes isComplete=true', async () => {
    const activeRow = makeRow({
      status: 'SUBMITTED_TO_LP',
      filled_base_amount: '0',
      filled_quote_amount: '0',
      fill_count: 0,
    });
    const filledRow = makeRow({ status: 'FILLED', filled_base_amount: '1.00000000', fill_count: 1 });

    mockDb.query
      .mockResolvedValueOnce({ rows: [activeRow] })  // findByLpOrderId
      .mockResolvedValueOnce({ rows: [] })            // INSERT lp_fill_events
      .mockResolvedValueOnce({ rows: [] })            // UPDATE filled amounts + status=FILLED
      .mockResolvedValueOnce({ rows: [filledRow] }); // findById for publish

    const publishFilled = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishFilled, jest.fn());

    // Simulate fill callback fired by LP provider
    const fillCb = (service as any).handleLpFill.bind(service);
    await fillCb({
      lpOrderId: 'SIM-lp-1',
      fillBaseAmount: '1.00000000',
      fillQuoteAmount: '50000.00',
      isFinalFill: true,
      lpFillId: 'SIM-FILL-1',
    });

    expect(publishFilled).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FILLED' }),
      true, // isComplete
    );
  });

  // ── 6. Partial fill → status=PARTIALLY_FILLED, isComplete=false ──────────

  it('6. processes partial fill: status=PARTIALLY_FILLED, publishes isComplete=false', async () => {
    const activeRow = makeRow({
      status: 'SUBMITTED_TO_LP',
      filled_base_amount: '0',
      filled_quote_amount: '0',
      fill_count: 0,
    });
    const partialRow = makeRow({ status: 'PARTIALLY_FILLED', filled_base_amount: '0.6', fill_count: 1 });

    mockDb.query
      .mockResolvedValueOnce({ rows: [activeRow] })   // findByLpOrderId
      .mockResolvedValueOnce({ rows: [] })             // INSERT fill event
      .mockResolvedValueOnce({ rows: [] })             // UPDATE
      .mockResolvedValueOnce({ rows: [partialRow] }); // findById

    const publishFilled = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishFilled, jest.fn());

    const fillCb = (service as any).handleLpFill.bind(service);
    await fillCb({
      lpOrderId: 'SIM-lp-1',
      fillBaseAmount: '0.60000000',
      fillQuoteAmount: '30000.00',
      isFinalFill: false,
    });

    expect(publishFilled).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'PARTIALLY_FILLED' }),
      false, // isComplete
    );
  });

  // ── 7. Second fill completes order ───────────────────────────────────────

  it('7. two partial fills accumulate correctly, second fill completes order', async () => {
    const afterFirstFill = makeRow({
      status: 'PARTIALLY_FILLED',
      filled_base_amount: '0.60000000',
      filled_quote_amount: '30000.00',
      fill_count: 1,
    });
    const filledRow = makeRow({
      status: 'FILLED',
      filled_base_amount: '1.00000000',
      filled_quote_amount: '50000.00',
      fill_count: 2,
    });

    mockDb.query
      .mockResolvedValueOnce({ rows: [afterFirstFill] })  // findByLpOrderId
      .mockResolvedValueOnce({ rows: [] })                 // INSERT fill event
      .mockResolvedValueOnce({ rows: [] })                 // UPDATE
      .mockResolvedValueOnce({ rows: [filledRow] });      // findById

    const publishFilled = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishFilled, jest.fn());

    const fillCb = (service as any).handleLpFill.bind(service);
    await fillCb({
      lpOrderId: 'SIM-lp-1',
      fillBaseAmount: '0.40000000',
      fillQuoteAmount: '20000.00',
      isFinalFill: true,
    });

    // New filled = 0.6 + 0.4 = 1.0 = target → isComplete=true
    expect(publishFilled).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FILLED' }),
      true,
    );
  });

  // ── 8. Late fill on terminal execution → ignored ──────────────────────────

  it('8. ignores fill for already-FILLED execution (late fill from LP)', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] }); // findByLpOrderId → null (no active)

    const publishFilled = jest.fn();
    service.setPublishCallbacks(publishFilled, jest.fn());

    const fillCb = (service as any).handleLpFill.bind(service);
    await fillCb({
      lpOrderId: 'SIM-lp-ghost',
      fillBaseAmount: '1.0',
      fillQuoteAmount: '50000',
      isFinalFill: true,
    });

    expect(publishFilled).not.toHaveBeenCalled();
    expect(mockDb.query).toHaveBeenCalledTimes(1); // only findByLpOrderId
  });

  // ── 9. Execution row with FILLED status → ignores fill ────────────────────

  it('9. ignores fill callback when execution row is already FILLED status', async () => {
    const filledRow = makeRow({ status: 'FILLED' });
    // findByLpOrderId: returns the row (found by lp_order_id lookup)
    // But the WHERE status NOT IN ('FILLED','FAILED') would exclude it → null
    mockDb.query.mockResolvedValueOnce({ rows: [] }); // null from query (status filter)

    const publishFilled = jest.fn();
    service.setPublishCallbacks(publishFilled, jest.fn());

    const fillCb = (service as any).handleLpFill.bind(service);
    await fillCb({ lpOrderId: 'SIM-lp-1', fillBaseAmount: '1', fillQuoteAmount: '50000', isFinalFill: true });

    expect(publishFilled).not.toHaveBeenCalled();
  });

  // ── 10. findActiveExecution — returns null when nothing found ─────────────

  it('10. findActiveExecution returns null when no active execution exists', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    const result = await service.findActiveExecution('order-uuid-no-match');
    expect(result).toBeNull();
  });

  // ── 11. findActiveExecution — returns row when active execution found ──────

  it('11. findActiveExecution returns row when active execution exists', async () => {
    const row = makeRow({ status: 'SUBMITTED_TO_LP' });
    mockDb.query.mockResolvedValueOnce({ rows: [row] });
    const result = await service.findActiveExecution('order-uuid-1');
    expect(result).toEqual(row);
  });

  // ── 12. getExecutionByOrderId — returns latest row ────────────────────────

  it('12. getExecutionByOrderId returns the most recent execution for an order', async () => {
    const row = makeRow({ status: 'FILLED' });
    mockDb.query.mockResolvedValueOnce({ rows: [row] });
    const result = await service.getExecutionByOrderId('order-uuid-1');
    expect(result?.status).toBe('FILLED');
  });

  // ── 13. setPublishCallbacks wires correctly ───────────────────────────────

  it('13. setPublishCallbacks registers both callbacks', () => {
    const onFilled = jest.fn();
    const onFailed = jest.fn();
    service.setPublishCallbacks(onFilled, onFailed);
    // Accessing private fields via cast to test wiring
    expect((service as any).publishFilledFn).toBe(onFilled);
    expect((service as any).publishFailedFn).toBe(onFailed);
  });

  // ── 14. Fill accumulation math — fractional amounts ──────────────────────

  it('14. accumulates fractional fill amounts without floating-point loss', async () => {
    const activeRow = makeRow({
      status: 'PARTIALLY_FILLED',
      filled_base_amount: '0.10000001',
      filled_quote_amount: '5000.00',
      fill_count: 1,
      target_base_amount: '0.30000003',
    });
    const filledRow = makeRow({ status: 'FILLED', filled_base_amount: '0.30000003', fill_count: 2 });

    mockDb.query
      .mockResolvedValueOnce({ rows: [activeRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [filledRow] });

    const publishFilled = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishFilled, jest.fn());

    const fillCb = (service as any).handleLpFill.bind(service);
    await fillCb({
      lpOrderId: 'SIM-lp-1',
      fillBaseAmount: '0.20000002',
      fillQuoteAmount: '10000.00',
      isFinalFill: true,
    });

    // Should NOT lose precision and correctly identify as complete
    expect(publishFilled).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FILLED' }),
      true,
    );
  });

  // ── 15. handleExecutionSubmitted — institutionId=null handled ─────────────

  it('15. handles payload with null institutionId (individual user)', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ institution_id: null })] })
      .mockResolvedValueOnce({ rows: [] });

    await service.handleExecutionSubmitted(makePayload({ institutionId: null }));

    const insertCall = mockDb.query.mock.calls[1];
    // institution_id should be null in INSERT
    expect(insertCall[1]).toContain(null);
  });

  // ── 16. SELL order routing ────────────────────────────────────────────────

  it('16. routes SELL orders correctly to LP with correct side', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ side: 'SELL' })] })
      .mockResolvedValueOnce({ rows: [] });

    await service.handleExecutionSubmitted(makePayload({ side: 'SELL', orderId: 'sell-order-1' }));

    expect(mockRouter.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({ side: 'SELL' }),
    );
  });

  // ── 17. No publish callback registered → no crash on fill ────────────────

  it('17. handles missing publish callbacks gracefully — no crash on fill', async () => {
    const activeRow = makeRow({ status: 'SUBMITTED_TO_LP', fill_count: 0 });
    const filledRow = makeRow({ status: 'FILLED' });

    mockDb.query
      .mockResolvedValueOnce({ rows: [activeRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [filledRow] });

    // No setPublishCallbacks call — publishFilledFn is null
    const fillCb = (service as any).handleLpFill.bind(service);
    // Should not throw even without a callback wired
    await expect(fillCb({
      lpOrderId: 'SIM-lp-1',
      fillBaseAmount: '1.0',
      fillQuoteAmount: '50000',
      isFinalFill: true,
    })).resolves.not.toThrow();
  });

  // ── 18. EXECUTION_SUBMITTED with matching active — no LP submit ───────────

  it('18. EXECUTION_SUBMITTED when PARTIALLY_FILLED already exists — no double submit', async () => {
    mockDb.query.mockResolvedValueOnce({
      rows: [makeRow({ status: 'PARTIALLY_FILLED' })],
    });

    await service.handleExecutionSubmitted(makePayload());

    expect(mockRouter.submitOrder).not.toHaveBeenCalled();
    expect(mockDb.query).toHaveBeenCalledTimes(1);
  });
});
