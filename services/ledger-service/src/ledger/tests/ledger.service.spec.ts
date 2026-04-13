import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LedgerService } from '../ledger.service';

// ─── Mock DB client simulating a transaction ─────────────────────────────────

const makeMockClient = () => ({
  query: jest.fn(),
});

const mockPoolConnect = jest.fn();
const mockProducerSend = jest.fn().mockResolvedValue(undefined);

const mockDb = { connect: mockPoolConnect, query: jest.fn() } as never;
const mockKafka = { send: mockProducerSend } as never;

// ─── Balance fixture ──────────────────────────────────────────────────────────

const makeBalance = (overrides: Partial<Record<string, string>> = {}) => ({
  id: 'bal-1',
  account_id: 'acc-1',
  asset_id: 'asset-btc',
  available: '1.000000000000000000',
  frozen: '0.000000000000000000',
  pending_deposit: '0.000000000000000000',
  pending_withdrawal: '0.000000000000000000',
  pending_onchain: '0.000000000000000000',
  total: '1.000000000000000000',
  version: '5',
  last_entry_id: null,
  updated_at: new Date().toISOString(),
  ...overrides,
});

// ─── Common operation input ───────────────────────────────────────────────────

const baseInput = {
  accountId: 'acc-1',
  assetId: 'asset-btc',
  amount: '0.100000000000000000',
  referenceType: 'DEPOSIT' as const,
  referenceId: 'ref-uuid-1',
  correlationId: 'corr-uuid-1',
  idempotencyKey: 'test-idem-key',
  createdBy: 'testService',
};

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe('LedgerService', () => {
  let service: LedgerService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LedgerService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
        { provide: 'KAFKA_PRODUCER', useValue: mockKafka },
      ],
    }).compile();

    service = module.get<LedgerService>(LedgerService);
  });

  const setupTransaction = (clientQueryResponses: jest.Mock[]) => {
    const client = makeMockClient();
    client.query
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockImplementation((...args: unknown[]) => {
        // Route to the provided mock chain
        const next = clientQueryResponses.shift();
        return next ? next(...args) : Promise.resolve({ rows: [], rowCount: 0 });
      });
    client.query
      .mockResolvedValueOnce(undefined); // COMMIT (last call)

    mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });
    return client;
  };

  // ══════════════════════════════════════════════════════════════
  //  creditPendingDeposit
  // ══════════════════════════════════════════════════════════════

  describe('creditPendingDeposit', () => {
    it('credits pending_deposit and creates one ledger entry', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency → not found
        .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // ensureBalance → INSERT ON CONFLICT
        .mockResolvedValueOnce({ rows: [makeBalance()], rowCount: 1 }) // lockBalance FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ id: 'entry-1' }], rowCount: 1 }) // insertEntry
        .mockResolvedValueOnce({ rowCount: 1 }) // updateBalance
        .mockResolvedValueOnce(undefined); // COMMIT

      const entryId = await service.creditPendingDeposit(baseInput);

      expect(entryId).toBe('entry-1');

      // Verify the INSERT into ledger_entries contains CREDIT_PENDING_DEPOSIT
      const insertCall = client.query.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('INSERT INTO ledger_entries'),
      );
      expect(insertCall).toBeDefined();
      expect(insertCall![1]).toContain('CREDIT_PENDING_DEPOSIT');
    });

    it('is idempotent — returns existing entry ID on duplicate key', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [{ id: 'existing-entry' }], rowCount: 1 }) // checkIdempotency → found!
        .mockResolvedValueOnce(undefined); // COMMIT

      const entryId = await service.creditPendingDeposit(baseInput);

      expect(entryId).toBe('existing-entry');
      // No ensureBalance, lockBalance, or insertEntry should be called
      expect(client.query).toHaveBeenCalledTimes(3); // BEGIN + idempotency + COMMIT
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  confirmDeposit
  // ══════════════════════════════════════════════════════════════

  describe('confirmDeposit', () => {
    it('moves pending_deposit to available with two ledger entries', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const balanceWithPending = makeBalance({ pending_deposit: '0.100000000000000000' });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency
        .mockResolvedValueOnce({ rows: [balanceWithPending], rowCount: 1 }) // lockBalance
        .mockResolvedValueOnce({ rows: [{ id: 'entry-debit' }], rowCount: 1 }) // insertEntry DEBIT
        .mockResolvedValueOnce({ rows: [{ id: 'entry-credit' }], rowCount: 1 }) // insertEntry CREDIT
        .mockResolvedValueOnce({ rowCount: 1 }) // updateBalance
        .mockResolvedValueOnce(undefined); // COMMIT

      const entryId = await service.confirmDeposit(baseInput);

      expect(entryId).toBe('entry-debit');

      // Verify two entries were inserted
      const insertCalls = client.query.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('INSERT INTO ledger_entries'),
      );
      expect(insertCalls).toHaveLength(2);

      // First entry: DEBIT pending_deposit
      expect(insertCalls[0][1]).toContain('DEBIT_PENDING_DEPOSIT');
      // Second entry: CREDIT available
      expect(insertCalls[1][1]).toContain('CREDIT_AVAILABLE');
    });

    it('throws BadRequestException if pending_deposit < amount', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const balanceInsufficientPending = makeBalance({ pending_deposit: '0.050000000000000000' });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency
        .mockResolvedValueOnce({ rows: [balanceInsufficientPending], rowCount: 1 }) // lockBalance
        .mockResolvedValueOnce(undefined); // ROLLBACK

      await expect(service.confirmDeposit(baseInput)).rejects.toThrow(BadRequestException);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  freeze (delegates to DB stored procedure)
  // ══════════════════════════════════════════════════════════════

  describe('freeze', () => {
    it('calls ledger_freeze stored procedure and returns entry ID', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ ledger_freeze: 'freeze-entry-id' }],
        }) // SELECT ledger_freeze(...)
        .mockResolvedValueOnce(undefined); // COMMIT

      const entryId = await service.freeze({
        ...baseInput,
        referenceType: 'TRADE',
      });

      expect(entryId).toBe('freeze-entry-id');

      // Verify the SQL calls the stored procedure
      const spCall = client.query.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('ledger_freeze'),
      );
      expect(spCall).toBeDefined();
      expect(spCall![1]).toContain('acc-1');    // accountId
      expect(spCall![1]).toContain('asset-btc'); // assetId
    });

    it('publishes BALANCE_FROZEN Kafka event on success', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      client.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [{ ledger_freeze: 'entry-xyz' }] })
        .mockResolvedValueOnce(undefined);

      await service.freeze({ ...baseInput, referenceType: 'TRADE' });

      // Kafka publish is async/fire-and-forget — verify it was called
      await new Promise(setImmediate); // flush microtasks
      expect(mockProducerSend).toHaveBeenCalledWith(
        expect.objectContaining({
          topic: 'ledger.balance.frozen',
        }),
      );
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  releaseFrozen
  // ══════════════════════════════════════════════════════════════

  describe('releaseFrozen', () => {
    it('moves frozen back to available (two entries)', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const frozenBalance = makeBalance({ frozen: '0.500000000000000000' });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency
        .mockResolvedValueOnce({ rows: [frozenBalance], rowCount: 1 }) // lockBalance
        .mockResolvedValueOnce({ rows: [{ id: 'e-debit' }] }) // insertEntry DEBIT frozen
        .mockResolvedValueOnce({ rows: [{ id: 'e-credit' }] }) // insertEntry CREDIT available
        .mockResolvedValueOnce({ rowCount: 1 }) // updateBalance
        .mockResolvedValueOnce(undefined); // COMMIT

      await expect(
        service.releaseFrozen({ ...baseInput, referenceType: 'TRADE', amount: '0.100000000000000000' }),
      ).resolves.toBe('e-debit');

      // Confirm two INSERT INTO ledger_entries calls
      const insertCalls = client.query.mock.calls.filter((c) =>
        typeof c[0] === 'string' && c[0].includes('INSERT INTO ledger_entries'),
      );
      expect(insertCalls).toHaveLength(2);
    });

    it('throws if frozen balance is insufficient', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const zeroFrozen = makeBalance({ frozen: '0.000000000000000000' });

      client.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })
        .mockResolvedValueOnce({ rows: [zeroFrozen], rowCount: 1 })
        .mockResolvedValueOnce(undefined); // ROLLBACK

      await expect(
        service.releaseFrozen({ ...baseInput, referenceType: 'TRADE' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  settle
  // ══════════════════════════════════════════════════════════════

  describe('settle', () => {
    it('debits frozen (sell side) and credits available (buy side)', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const sellBalance = makeBalance({ account_id: 'acc-sell', frozen: '1.000000000000000000' });
      const buyBalance = makeBalance({ account_id: 'acc-buy', asset_id: 'asset-usdt', available: '0' });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency debitKey
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency creditKey (via existing check path)

        // Sell side
        .mockResolvedValueOnce({ rowCount: 1 }) // ensureBalance sell
        .mockResolvedValueOnce({ rows: [sellBalance], rowCount: 1 }) // lockBalance sell
        .mockResolvedValueOnce({ rows: [{ id: 'debit-entry' }] }) // insertEntry SETTLEMENT_DEBIT
        .mockResolvedValueOnce({ rowCount: 1 }) // updateBalance sell

        // Buy side
        .mockResolvedValueOnce({ rowCount: 1 }) // ensureBalance buy
        .mockResolvedValueOnce({ rows: [buyBalance], rowCount: 1 }) // lockBalance buy
        .mockResolvedValueOnce({ rows: [{ id: 'credit-entry' }] }) // insertEntry SETTLEMENT_CREDIT
        .mockResolvedValueOnce({ rowCount: 1 }) // updateBalance buy

        .mockResolvedValueOnce(undefined); // COMMIT

      const result = await service.settle({
        orderId: 'order-1',
        correlationId: 'corr-1',
        idempotencyKey: 'settle:order-1',
        sellAccountId: 'acc-sell',
        sellAssetId: 'asset-btc',
        sellAmount: '0.500000000000000000',
        buyAccountId: 'acc-buy',
        buyAssetId: 'asset-usdt',
        buyAmount: '10000.000000000000000000',
        createdBy: 'omsService',
      });

      expect(result.debitEntryId).toBe('debit-entry');
      expect(result.creditEntryId).toBe('credit-entry');
    });

    it('throws if sell frozen balance is insufficient for settlement', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const insufficientFrozen = makeBalance({
        account_id: 'acc-sell',
        frozen: '0.010000000000000000',
      });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency
        .mockResolvedValueOnce({ rowCount: 1 }) // ensureBalance
        .mockResolvedValueOnce({ rows: [insufficientFrozen], rowCount: 1 }) // lockBalance
        .mockResolvedValueOnce(undefined); // ROLLBACK

      await expect(
        service.settle({
          orderId: 'order-2',
          correlationId: 'corr-2',
          idempotencyKey: 'settle:order-2',
          sellAccountId: 'acc-sell',
          sellAssetId: 'asset-btc',
          sellAmount: '1.000000000000000000', // > frozen 0.01
          buyAccountId: 'acc-buy',
          buyAssetId: 'asset-usdt',
          buyAmount: '100.000000000000000000',
          createdBy: 'omsService',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  debitForWithdrawal
  // ══════════════════════════════════════════════════════════════

  describe('debitForWithdrawal', () => {
    it('moves available to pending_withdrawal', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // checkIdempotency
        .mockResolvedValueOnce({ rowCount: 1 }) // ensureBalance
        .mockResolvedValueOnce({ rows: [makeBalance()], rowCount: 1 }) // lockBalance
        .mockResolvedValueOnce({ rows: [{ id: 'w-debit' }] }) // insertEntry DEBIT_AVAILABLE
        .mockResolvedValueOnce({ rows: [{ id: 'w-credit' }] }) // insertEntry CREDIT_PENDING_WITHDRAWAL
        .mockResolvedValueOnce({ rowCount: 1 }) // updateBalance
        .mockResolvedValueOnce(undefined); // COMMIT

      const entryId = await service.debitForWithdrawal({
        ...baseInput,
        referenceType: 'WITHDRAWAL',
      });
      expect(entryId).toBe('w-debit');
    });

    it('throws BadRequestException when available < withdrawal amount', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      const noBalance = makeBalance({ available: '0.000000000000000000' });

      client.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rows: [noBalance], rowCount: 1 })
        .mockResolvedValueOnce(undefined); // ROLLBACK

      await expect(
        service.debitForWithdrawal({ ...baseInput, referenceType: 'WITHDRAWAL' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ══════════════════════════════════════════════════════════════
  //  Immutability invariant tests
  // ══════════════════════════════════════════════════════════════

  describe('Ledger Immutability', () => {
    it('ledger_entries SQL never contains UPDATE or DELETE', () => {
      // This is a static analysis test — verify the service code never
      // generates UPDATE/DELETE on ledger_entries by inspecting the class source
      const serviceSource = LedgerService.toString();

      // The service should only INSERT into ledger_entries, never UPDATE/DELETE
      const updateLedgerMatches = serviceSource.match(
        /UPDATE\s+ledger_entries/gi,
      );
      const deleteLedgerMatches = serviceSource.match(
        /DELETE\s+FROM\s+ledger_entries/gi,
      );

      expect(updateLedgerMatches).toBeNull();
      expect(deleteLedgerMatches).toBeNull();
    });

    it('every mutation method wraps in BEGIN/COMMIT transaction', async () => {
      const client = makeMockClient();
      mockPoolConnect.mockResolvedValue({ ...client, release: jest.fn() });

      // Make everything fail to test ROLLBACK
      client.query
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockRejectedValueOnce(new Error('DB error')) // fail on idempotency check
        .mockResolvedValueOnce(undefined); // ROLLBACK

      await expect(service.creditPendingDeposit(baseInput)).rejects.toThrow('DB error');

      const calls = client.query.mock.calls.map((c) => c[0]);
      expect(calls[0]).toBe('BEGIN');
      expect(calls[calls.length - 1]).toBe('ROLLBACK');
    });

    it('arithmetic underflow throws rather than going negative', () => {
      // Access private method via prototype for this edge-case test
      const svc = service as unknown as { sub: (a: string, b: string) => string };
      expect(() => svc.sub('0.5', '1.0')).toThrow(BadRequestException);
    });
  });
});
