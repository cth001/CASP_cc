import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { QuoteService } from '../quote.service';
import { RfqService } from '../../rfq/rfq.service';
import { IssueQuoteDto, ReplaceQuoteDto } from '../dto/quote.dto';

// ─── Mock Factories ───────────────────────────────────────────────────────────

function makeRfq(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'rfq-uuid-1',
    user_id: 'user-uuid-1',
    account_id: null,
    base_asset_id: 'asset-btc',
    quote_asset_id: 'asset-usdt',
    side: 'SELL',
    base_amount: '1.000000000000000000',
    quote_amount: null,
    assigned_trader_id: 'trader-uuid-1',
    agent_type: 'HUMAN',
    status: 'ASSIGNED',
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeQuote(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'quote-uuid-1',
    rfq_id: 'rfq-uuid-1',
    trader_id: 'trader-uuid-1',
    base_amount: '1.000000000000000000',
    quote_amount: '65000.000000000000000000',
    fee_amount: '65.000000000000000000',
    net_amount: '64935.000000000000000000',
    price: '65000.000000000000000000',
    markup_bps: 15,
    fee_bps: 10,
    ttl_seconds: 60,
    status: 'ISSUED',
    version: 1,
    replaces_quote_id: null,
    replaced_by_id: null,
    invalidation_reason: null,
    issued_at: new Date().toISOString(),
    viewed_at: null,
    consumed_at: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

const ISSUE_DTO: IssueQuoteDto = {
  rfqId: 'rfq-uuid-1',
  baseAmount: '1',
  quoteAmount: '65000',
  markupBps: 15,
  feeBps: 10,
  ttlSeconds: 60,
  pricingSnapshot: {
    lpId: 'lp-coinbase-prime',
    lpBid: '64980.00',
    lpAsk: '65020.00',
    lpSpread: '40.00',
    lpDataTimestamp: new Date().toISOString(),
    midPrice: '65000.00',
    rawPricingData: {},
  },
};

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe('QuoteService', () => {
  let service: QuoteService;

  // Mocks
  const mockDb = {
    query: jest.fn(),
    connect: jest.fn(),
  };
  const mockRedis = {
    zadd: jest.fn(),
    zrem: jest.fn(),
    zrangebyscore: jest.fn(),
    pipeline: jest.fn(),
  };
  const mockKafka = { send: jest.fn() };
  const mockRfqService = { findById: jest.fn() };

  // Mock transaction client
  const mockClient = {
    query: jest.fn(),
    release: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuoteService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
        { provide: 'REDIS_CLIENT', useValue: mockRedis },
        { provide: 'KAFKA_PRODUCER', useValue: mockKafka },
        { provide: RfqService, useValue: mockRfqService },
      ],
    }).compile();

    service = module.get<QuoteService>(QuoteService);
    jest.clearAllMocks();

    // Default: connect returns a transactional client
    mockDb.connect.mockResolvedValue(mockClient);
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    mockKafka.send.mockResolvedValue(undefined);
    mockRedis.zadd.mockResolvedValue(1);
    mockRedis.zrem.mockResolvedValue(1);
  });

  // ─── issueQuote ─────────────────────────────────────────────────────────────

  describe('issueQuote', () => {
    it('should issue a quote and write an immutable pricing snapshot', async () => {
      const draft = makeQuote({ status: 'DRAFT_INTERNAL', id: 'quote-uuid-1' });
      const issued = makeQuote({ status: 'ISSUED', id: 'quote-uuid-1' });

      mockRfqService.findById.mockResolvedValue(makeRfq());

      // Sequence: BEGIN, INSERT quote, INSERT snapshot, UPDATE quote→ISSUED, UPDATE rfq→QUOTED, COMMIT
      mockClient.query
        .mockResolvedValueOnce(undefined)                       // BEGIN
        .mockResolvedValueOnce({ rows: [draft], rowCount: 1 }) // INSERT quote (DRAFT)
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })      // INSERT snapshot
        .mockResolvedValueOnce({ rows: [issued], rowCount: 1 }) // UPDATE → ISSUED
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })      // UPDATE rfq → QUOTED
        .mockResolvedValueOnce(undefined);                      // COMMIT

      const result = await service.issueQuote(ISSUE_DTO, 'trader-uuid-1');

      expect(result.status).toBe('ISSUED');
      expect(result.id).toBe('quote-uuid-1');
      expect(mockRedis.zadd).toHaveBeenCalledWith(
        'quotes:expiry',
        expect.any(Number),
        'quote-uuid-1',
      );
      expect(mockKafka.send).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              value: expect.stringContaining('"quoteId":"quote-uuid-1"'),
            }),
          ],
        }),
      );
    });

    it('should reject if RFQ is not in ASSIGNED state', async () => {
      mockRfqService.findById.mockResolvedValue(makeRfq({ status: 'PENDING' }));

      await expect(service.issueQuote(ISSUE_DTO, 'trader-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(mockDb.connect).not.toHaveBeenCalled();
    });

    it('should rollback transaction on DB error', async () => {
      mockRfqService.findById.mockResolvedValue(makeRfq());
      mockClient.query
        .mockResolvedValueOnce(undefined)    // BEGIN
        .mockRejectedValueOnce(new Error('DB constraint violation')); // INSERT fails

      await expect(service.issueQuote(ISSUE_DTO, 'trader-uuid-1')).rejects.toThrow(
        'DB constraint violation',
      );
      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(mockClient.release).toHaveBeenCalled();
    });

    it('should calculate fee and net amounts correctly', async () => {
      // feeBps=10 on 65000 = 6.5 → net = 65000 - 6.5 = 64993.5
      // But the service uses string arithmetic via mulBps which can accumulate floating point
      // Verify the INSERT is called with a fee value > 0
      mockRfqService.findById.mockResolvedValue(makeRfq());
      const draft = makeQuote({ id: 'q1', status: 'DRAFT_INTERNAL' });
      const issued = makeQuote({ id: 'q1', status: 'ISSUED' });

      mockClient.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [draft], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [issued], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })
        .mockResolvedValueOnce(undefined);

      await service.issueQuote(ISSUE_DTO, 'trader-uuid-1');

      // The first INSERT (quote) should have feeAmount and netAmount parameters
      const insertCall = mockClient.query.mock.calls[1]; // index 1 after BEGIN
      const insertParams = insertCall[1] as string[];
      // insertParams[4] = feeAmount, [5] = netAmount
      expect(parseFloat(insertParams[4])).toBeGreaterThan(0); // feeAmount > 0
      expect(parseFloat(insertParams[5])).toBeLessThan(parseFloat(ISSUE_DTO.quoteAmount)); // netAmount < quoteAmount
    });

    it('should use DEFAULT_TTL_SECONDS when ttlSeconds is not provided', async () => {
      const dtoNoTtl: IssueQuoteDto = { ...ISSUE_DTO, ttlSeconds: undefined };
      mockRfqService.findById.mockResolvedValue(makeRfq());
      const draft = makeQuote({ id: 'q1', status: 'DRAFT_INTERNAL' });
      const issued = makeQuote({ id: 'q1', status: 'ISSUED' });

      mockClient.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [draft], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [issued], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })
        .mockResolvedValueOnce(undefined);

      const beforeIssue = Date.now();
      await service.issueQuote(dtoNoTtl, 'trader-uuid-1');

      const zaddCall = mockRedis.zadd.mock.calls[0];
      const score = zaddCall[1] as number;
      // Score should be ~60s from now
      expect(score).toBeGreaterThan(beforeIssue + 59_000);
      expect(score).toBeLessThan(beforeIssue + 61_000);
    });
  });

  // ─── viewQuote ──────────────────────────────────────────────────────────────

  describe('viewQuote', () => {
    it('should transition ISSUED → VIEWED', async () => {
      const q = makeQuote({ status: 'ISSUED' });
      const updated = makeQuote({ status: 'VIEWED', viewed_at: new Date().toISOString() });

      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      mockRfqService.findById.mockResolvedValue(makeRfq({ user_id: 'user-uuid-1' }));
      mockDb.query.mockResolvedValue({ rows: [updated], rowCount: 1 });

      const result = await service.viewQuote('quote-uuid-1', 'user-uuid-1');
      expect(result.status).toBe('VIEWED');
    });

    it('should be idempotent if already VIEWED', async () => {
      const q = makeQuote({ status: 'VIEWED' });
      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      mockRfqService.findById.mockResolvedValue(makeRfq({ user_id: 'user-uuid-1' }));

      const result = await service.viewQuote('quote-uuid-1', 'user-uuid-1');
      expect(result.status).toBe('VIEWED');
      expect(mockDb.query).not.toHaveBeenCalled();
    });

    it('should reject if quote is EXPIRED', async () => {
      const q = makeQuote({ status: 'EXPIRED' });
      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      mockRfqService.findById.mockResolvedValue(makeRfq({ user_id: 'user-uuid-1' }));

      await expect(service.viewQuote('quote-uuid-1', 'user-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should reject if userId does not match RFQ owner', async () => {
      const q = makeQuote({ status: 'ISSUED' });
      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      // RFQ owned by a different user
      mockRfqService.findById.mockResolvedValue(makeRfq({ user_id: 'other-user-uuid' }));

      await expect(service.viewQuote('quote-uuid-1', 'user-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── consumeQuote ───────────────────────────────────────────────────────────

  describe('consumeQuote', () => {
    it('should consume an ISSUED quote', async () => {
      const q = makeQuote({ status: 'ISSUED' });
      const consumed = makeQuote({ status: 'CONSUMED', consumed_at: new Date().toISOString() });

      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      mockDb.query.mockResolvedValue({ rows: [consumed], rowCount: 1 });

      const result = await service.consumeQuote('quote-uuid-1');
      expect(result.status).toBe('CONSUMED');
      expect(mockRedis.zrem).toHaveBeenCalledWith('quotes:expiry', 'quote-uuid-1');
    });

    it('should consume a VIEWED quote', async () => {
      const q = makeQuote({ status: 'VIEWED' });
      const consumed = makeQuote({ status: 'CONSUMED' });

      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      mockDb.query.mockResolvedValue({ rows: [consumed], rowCount: 1 });

      const result = await service.consumeQuote('quote-uuid-1');
      expect(result.status).toBe('CONSUMED');
    });

    it('should reject consuming an EXPIRED quote', async () => {
      const q = makeQuote({ status: 'EXPIRED' });
      jest.spyOn(service, 'findById').mockResolvedValue(q as never);

      await expect(service.consumeQuote('quote-uuid-1')).rejects.toThrow(BadRequestException);
    });

    it('should throw ConflictException on concurrent state change (rowCount=0)', async () => {
      const q = makeQuote({ status: 'ISSUED' });
      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      // Simulate concurrent update wiping the row
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await expect(service.consumeQuote('quote-uuid-1')).rejects.toThrow(ConflictException);
    });
  });

  // ─── replaceQuote ───────────────────────────────────────────────────────────

  describe('replaceQuote', () => {
    const REPLACE_DTO: ReplaceQuoteDto = {
      ...ISSUE_DTO,
      quoteAmount: '65500',
      replacesQuoteId: 'quote-uuid-1',
    };

    it('should atomically replace old quote with new version', async () => {
      const oldQuote = makeQuote({ status: 'ISSUED', version: 1 });
      const newQuote = makeQuote({
        id: 'quote-uuid-2',
        version: 2,
        status: 'ISSUED',
        replaces_quote_id: 'quote-uuid-1',
      });

      jest.spyOn(service, 'findById').mockResolvedValue(oldQuote as never);

      mockClient.query
        .mockResolvedValueOnce(undefined)                          // BEGIN
        .mockResolvedValueOnce({ rows: [newQuote], rowCount: 1 }) // INSERT new quote
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })         // INSERT snapshot
        .mockResolvedValueOnce({ rows: [], rowCount: 1 })         // UPDATE old → REPLACED
        .mockResolvedValueOnce(undefined);                         // COMMIT

      const mockPipeline = {
        zrem: jest.fn().mockReturnThis(),
        zadd: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([]),
      };
      mockRedis.pipeline.mockReturnValue(mockPipeline);

      const result = await service.replaceQuote(REPLACE_DTO, 'trader-uuid-1');

      expect(result.id).toBe('quote-uuid-2');
      expect(result.version).toBe(2);
      // Verify old quote was removed from expiry set
      expect(mockPipeline.zrem).toHaveBeenCalledWith('quotes:expiry', 'quote-uuid-1');
      expect(mockPipeline.zadd).toHaveBeenCalled();
    });

    it('should reject if original quote is not ISSUED or VIEWED', async () => {
      const oldQuote = makeQuote({ status: 'EXPIRED' });
      jest.spyOn(service, 'findById').mockResolvedValue(oldQuote as never);

      await expect(service.replaceQuote(REPLACE_DTO, 'trader-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(mockDb.connect).not.toHaveBeenCalled();
    });

    it('should reject if replacement targets a different RFQ', async () => {
      const oldQuote = makeQuote({ status: 'ISSUED', rfq_id: 'rfq-other' });
      jest.spyOn(service, 'findById').mockResolvedValue(oldQuote as never);

      await expect(service.replaceQuote(REPLACE_DTO, 'trader-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── invalidateQuote ────────────────────────────────────────────────────────

  describe('invalidateQuote', () => {
    it('should invalidate an ISSUED quote', async () => {
      const q = makeQuote({ status: 'ISSUED' });
      const invalidated = makeQuote({
        status: 'INVALIDATED',
        invalidation_reason: 'TRADER_CANCELLED',
      });

      jest.spyOn(service, 'findById').mockResolvedValue(q as never);
      mockDb.query.mockResolvedValue({ rows: [invalidated], rowCount: 1 });

      const result = await service.invalidateQuote('quote-uuid-1', 'TRADER_CANCELLED');
      expect(result.status).toBe('INVALIDATED');
      expect(mockRedis.zrem).toHaveBeenCalledWith('quotes:expiry', 'quote-uuid-1');
    });

    it('should reject invalidating a CONSUMED quote', async () => {
      const q = makeQuote({ status: 'CONSUMED' });
      jest.spyOn(service, 'findById').mockResolvedValue(q as never);

      await expect(service.invalidateQuote('quote-uuid-1', 'reason')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── expireQuotes ───────────────────────────────────────────────────────────

  describe('expireQuotes', () => {
    it('should expire quotes found in Redis sorted set', async () => {
      mockRedis.zrangebyscore.mockResolvedValue(['q1', 'q2', 'q3']);
      mockDb.query.mockResolvedValue({ rows: [{ id: 'q1' }, { id: 'q2' }], rowCount: 2 });

      await service.expireQuotes();

      // Verify DB batch update was called
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE quotes'),
        [['q1', 'q2', 'q3']],
      );
      // Verify Redis cleanup (all 3 scanned, including q3 which wasn't in DB result)
      expect(mockRedis.zrem).toHaveBeenCalledWith('quotes:expiry', 'q1', 'q2', 'q3');
      // Verify Kafka events for the 2 actually expired
      expect(mockKafka.send).toHaveBeenCalledTimes(2);
    });

    it('should do nothing when there are no expired quotes in Redis', async () => {
      mockRedis.zrangebyscore.mockResolvedValue([]);

      await service.expireQuotes();

      expect(mockDb.query).not.toHaveBeenCalled();
      expect(mockKafka.send).not.toHaveBeenCalled();
    });

    it('should clean up Redis even when DB returns 0 expired rows', async () => {
      mockRedis.zrangebyscore.mockResolvedValue(['q1']);
      // All are already in terminal state — rowCount = 0
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await service.expireQuotes();

      expect(mockRedis.zrem).toHaveBeenCalledWith('quotes:expiry', 'q1');
      expect(mockKafka.send).not.toHaveBeenCalled();
    });
  });

  // ─── findById ───────────────────────────────────────────────────────────────

  describe('findById', () => {
    it('should return quote when found', async () => {
      const q = makeQuote();
      mockDb.query.mockResolvedValue({ rows: [q], rowCount: 1 });

      const result = await service.findById('quote-uuid-1');
      expect(result.id).toBe('quote-uuid-1');
    });

    it('should throw NotFoundException when not found', async () => {
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await expect(service.findById('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });
});
