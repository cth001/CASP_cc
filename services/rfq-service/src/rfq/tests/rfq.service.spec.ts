import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { RfqService } from '../rfq.service';
import { CreateRfqDto, AssignTraderDto } from '../dto/rfq.dto';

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
    assigned_trader_id: null,
    agent_type: null,
    risk_decision_id: null,
    risk_result: null,
    status: 'PENDING',
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    client_notes: null,
    source_channel: 'WEB',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

const CREATE_DTO: CreateRfqDto = {
  baseAssetId: 'asset-btc',
  quoteAssetId: 'asset-usdt',
  side: 'SELL',
  baseAmount: '1',
};

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe('RfqService', () => {
  let service: RfqService;

  const mockDb = { query: jest.fn(), connect: jest.fn() };
  const mockKafka = { send: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RfqService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
        { provide: 'KAFKA_PRODUCER', useValue: mockKafka },
      ],
    }).compile();

    service = module.get<RfqService>(RfqService);
    jest.clearAllMocks();
    mockKafka.send.mockResolvedValue(undefined);
  });

  // ─── create ─────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('should create an RFQ with baseAmount and publish RFQ_CREATED', async () => {
      const rfq = makeRfq();
      // First query = asset validation, second = INSERT
      mockDb.query
        .mockResolvedValueOnce({ rows: [{}, {}], rowCount: 2 })
        .mockResolvedValueOnce({ rows: [rfq], rowCount: 1 });

      const result = await service.create(CREATE_DTO, 'user-uuid-1');

      expect(result.id).toBe('rfq-uuid-1');
      expect(result.status).toBe('PENDING');
      expect(mockKafka.send).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              value: expect.stringContaining('"rfqId":"rfq-uuid-1"'),
            }),
          ],
        }),
      );
    });

    it('should reject when neither baseAmount nor quoteAmount provided', async () => {
      const dto: CreateRfqDto = { ...CREATE_DTO, baseAmount: undefined };
      await expect(service.create(dto, 'user-uuid-1')).rejects.toThrow(BadRequestException);
      expect(mockDb.query).not.toHaveBeenCalled();
    });

    it('should reject when both baseAmount and quoteAmount are provided', async () => {
      const dto: CreateRfqDto = { ...CREATE_DTO, quoteAmount: '65000' };
      await expect(service.create(dto, 'user-uuid-1')).rejects.toThrow(BadRequestException);
    });

    it('should reject when base and quote assets are the same', async () => {
      const dto: CreateRfqDto = {
        ...CREATE_DTO,
        quoteAssetId: CREATE_DTO.baseAssetId,
        baseAmount: '1',
      };
      await expect(service.create(dto, 'user-uuid-1')).rejects.toThrow(BadRequestException);
    });

    it('should reject when assets are invalid or inactive', async () => {
      // Asset validation returns only 1 row (one asset missing/inactive)
      mockDb.query.mockResolvedValueOnce({ rows: [{}], rowCount: 1 });

      await expect(service.create(CREATE_DTO, 'user-uuid-1')).rejects.toThrow(BadRequestException);
    });
  });

  // ─── assign ─────────────────────────────────────────────────────────────────

  describe('assign', () => {
    const ASSIGN_DTO: AssignTraderDto = { traderId: 'trader-uuid-1' };

    it('should assign a trader to a PENDING RFQ', async () => {
      const pending = makeRfq({ status: 'PENDING' });
      const assigned = makeRfq({
        status: 'ASSIGNED',
        assigned_trader_id: 'trader-uuid-1',
        agent_type: 'HUMAN',
      });

      jest.spyOn(service, 'findById').mockResolvedValue(pending as never);
      mockDb.query.mockResolvedValue({ rows: [assigned], rowCount: 1 });

      const result = await service.assign('rfq-uuid-1', ASSIGN_DTO);
      expect(result.status).toBe('ASSIGNED');
      expect(result.assigned_trader_id).toBe('trader-uuid-1');
    });

    it('should reject assigning a non-PENDING RFQ', async () => {
      const quoted = makeRfq({ status: 'QUOTED' });
      jest.spyOn(service, 'findById').mockResolvedValue(quoted as never);

      await expect(service.assign('rfq-uuid-1', ASSIGN_DTO)).rejects.toThrow(BadRequestException);
    });

    it('should expire and reject assigning an expired RFQ', async () => {
      const expired = makeRfq({
        status: 'PENDING',
        expires_at: new Date(Date.now() - 1000).toISOString(), // already past
      });
      jest.spyOn(service, 'findById').mockResolvedValue(expired as never);
      // expire() calls db.query
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await expect(service.assign('rfq-uuid-1', ASSIGN_DTO)).rejects.toThrow(BadRequestException);
    });

    it('should default agentType to AI when no traderId given', async () => {
      const pending = makeRfq({ status: 'PENDING' });
      const assigned = makeRfq({ status: 'ASSIGNED', agent_type: 'AI' });

      jest.spyOn(service, 'findById').mockResolvedValue(pending as never);
      mockDb.query.mockResolvedValue({ rows: [assigned], rowCount: 1 });

      const result = await service.assign('rfq-uuid-1', {} as AssignTraderDto);
      expect(result.agent_type).toBe('AI');
    });
  });

  // ─── cancel ─────────────────────────────────────────────────────────────────

  describe('cancel', () => {
    it('should cancel a PENDING RFQ owned by the user', async () => {
      const pending = makeRfq({ status: 'PENDING', user_id: 'user-uuid-1' });
      const cancelled = makeRfq({ status: 'CANCELLED' });

      jest.spyOn(service, 'findById').mockResolvedValue(pending as never);
      mockDb.query.mockResolvedValue({ rows: [cancelled], rowCount: 1 });

      const result = await service.cancel('rfq-uuid-1', 'user-uuid-1');
      expect(result.status).toBe('CANCELLED');
    });

    it('should cancel an ASSIGNED RFQ', async () => {
      const assigned = makeRfq({ status: 'ASSIGNED', user_id: 'user-uuid-1' });
      const cancelled = makeRfq({ status: 'CANCELLED' });

      jest.spyOn(service, 'findById').mockResolvedValue(assigned as never);
      mockDb.query.mockResolvedValue({ rows: [cancelled], rowCount: 1 });

      const result = await service.cancel('rfq-uuid-1', 'user-uuid-1');
      expect(result.status).toBe('CANCELLED');
    });

    it('should reject cancelling another user's RFQ', async () => {
      const rfq = makeRfq({ status: 'PENDING', user_id: 'other-user' });
      jest.spyOn(service, 'findById').mockResolvedValue(rfq as never);

      await expect(service.cancel('rfq-uuid-1', 'user-uuid-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should reject cancelling a terminal status RFQ', async () => {
      const rfq = makeRfq({ status: 'EXPIRED', user_id: 'user-uuid-1' });
      jest.spyOn(service, 'findById').mockResolvedValue(rfq as never);

      await expect(service.cancel('rfq-uuid-1', 'user-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── listQueue ───────────────────────────────────────────────────────────────

  describe('listQueue', () => {
    it('should return PENDING and ASSIGNED RFQs', async () => {
      const rfqs = [makeRfq({ status: 'PENDING' }), makeRfq({ status: 'ASSIGNED' })];
      mockDb.query.mockResolvedValue({ rows: rfqs, rowCount: 2 });

      const result = await service.listQueue();
      expect(result).toHaveLength(2);
      // Query should filter on PENDING/ASSIGNED statuses
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining("status IN ('PENDING','ASSIGNED')"),
        expect.any(Array),
      );
    });

    it('should filter by traderId when specified', async () => {
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await service.listQueue('trader-uuid-1', 10);

      const queryArgs = mockDb.query.mock.calls[0];
      expect(queryArgs[0]).toContain('assigned_trader_id');
    });
  });

  // ─── findById ───────────────────────────────────────────────────────────────

  describe('findById', () => {
    it('should throw NotFoundException when RFQ does not exist', async () => {
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 0 });
      await expect(service.findById('nonexistent-uuid')).rejects.toThrow(NotFoundException);
    });

    it('should return the RFQ when found', async () => {
      const rfq = makeRfq();
      mockDb.query.mockResolvedValue({ rows: [rfq], rowCount: 1 });

      const result = await service.findById('rfq-uuid-1');
      expect(result.id).toBe('rfq-uuid-1');
    });
  });

  // ─── rejectByRisk ────────────────────────────────────────────────────────────

  describe('rejectByRisk', () => {
    it('should update RFQ status to REJECTED_BY_RISK', async () => {
      mockDb.query.mockResolvedValue({ rows: [], rowCount: 1 });

      await expect(
        service.rejectByRisk('rfq-uuid-1', 'risk-decision-1', 'EXCEEDED_LIMIT'),
      ).resolves.not.toThrow();

      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining("'REJECTED_BY_RISK'"),
        expect.arrayContaining(['risk-decision-1', 'EXCEEDED_LIMIT', 'rfq-uuid-1']),
      );
    });
  });
});
