import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { RulesService } from '../rules.service';
import { RiskEngineService } from '../../engine/risk-engine.service';
import { CreateRuleDto, UpdateRuleDto } from '../dto/rule.dto';

function makeRule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rule-uuid-1',
    name: 'Max 10 trades/hr',
    description: null,
    rule_type: 'VELOCITY_TRADE',
    parameters: { maxCount: 10, windowSeconds: 3600 },
    scope: 'GLOBAL',
    scope_target: null,
    action: 'REJECT',
    is_active: false,
    version: 1,
    approved_by: null,
    approved_at: null,
    created_by: 'creator-uuid',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('RulesService', () => {
  let service: RulesService;

  const mockDb = { query: jest.fn() };
  const mockRiskEngine = { invalidateRuleCache: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RulesService,
        { provide: 'DATABASE_POOL', useValue: mockDb },
        { provide: RiskEngineService, useValue: mockRiskEngine },
      ],
    }).compile();

    service = module.get<RulesService>(RulesService);
    jest.clearAllMocks();
    mockRiskEngine.invalidateRuleCache.mockResolvedValue(undefined);
  });

  // ─── create ─────────────────────────────────────────────────

  describe('create', () => {
    const CREATE_DTO: CreateRuleDto = {
      name: 'Max 10 trades/hr',
      ruleType: 'VELOCITY_TRADE',
      parameters: { maxCount: 10, windowSeconds: 3600 },
    };

    it('should create a rule and invalidate cache', async () => {
      const rule = makeRule();
      mockDb.query.mockResolvedValueOnce({ rows: [rule], rowCount: 1 });

      const result = await service.create(CREATE_DTO, 'creator-uuid');

      expect(result.id).toBe('rule-uuid-1');
      expect(result.approved_at).toBeNull(); // pending approval
      expect(mockRiskEngine.invalidateRuleCache).toHaveBeenCalled();
    });

    it('should reject invalid VELOCITY parameters', async () => {
      const badDto: CreateRuleDto = {
        name: 'Bad rule',
        ruleType: 'VELOCITY_TRADE',
        parameters: { maxCount: -1, windowSeconds: 3600 }, // invalid: maxCount <= 0
      };
      await expect(service.create(badDto, 'user')).rejects.toThrow(BadRequestException);
      expect(mockDb.query).not.toHaveBeenCalled();
    });

    it('should reject invalid AMOUNT_LIMIT parameters', async () => {
      const badDto: CreateRuleDto = {
        name: 'Bad amount rule',
        ruleType: 'AMOUNT_LIMIT_TRADE',
        parameters: { maxAmountUsd: 'not-a-number' },
      };
      await expect(service.create(badDto, 'user')).rejects.toThrow(BadRequestException);
    });

    it('should reject ASSET_RESTRICTION with no blocked assets', async () => {
      const badDto: CreateRuleDto = {
        name: 'Empty restriction',
        ruleType: 'ASSET_RESTRICTION',
        parameters: {},
      };
      await expect(service.create(badDto, 'user')).rejects.toThrow(BadRequestException);
    });

    it('should reject KYB rule with invalid level', async () => {
      const badDto: CreateRuleDto = {
        name: 'Bad KYB',
        ruleType: 'KYB_LEVEL_REQUIRED',
        parameters: { minLevel: 5 }, // only 1, 2, 3 are valid
      };
      await expect(service.create(badDto, 'user')).rejects.toThrow(BadRequestException);
    });
  });

  // ─── approve ────────────────────────────────────────────────

  describe('approve', () => {
    it('should approve a pending rule and set is_active=true', async () => {
      const pending = makeRule({ created_by: 'creator-uuid', approved_at: null });
      const approved = makeRule({
        approved_by: 'approver-uuid',
        approved_at: new Date().toISOString(),
        is_active: true,
      });

      mockDb.query
        .mockResolvedValueOnce({ rows: [pending], rowCount: 1 }) // findById
        .mockResolvedValueOnce({ rows: [approved], rowCount: 1 }); // UPDATE

      const result = await service.approve('rule-uuid-1', 'approver-uuid');

      expect(result.is_active).toBe(true);
      expect(result.approved_by).toBe('approver-uuid');
      expect(mockRiskEngine.invalidateRuleCache).toHaveBeenCalled();
    });

    it('should reject self-approval (four-eyes principle)', async () => {
      const pending = makeRule({ created_by: 'same-user', approved_at: null });
      mockDb.query.mockResolvedValueOnce({ rows: [pending], rowCount: 1 });

      await expect(service.approve('rule-uuid-1', 'same-user')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should reject approving an already-approved rule', async () => {
      const already = makeRule({ approved_at: new Date().toISOString() });
      mockDb.query.mockResolvedValueOnce({ rows: [already], rowCount: 1 });

      await expect(service.approve('rule-uuid-1', 'approver-uuid')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  // ─── update ─────────────────────────────────────────────────

  describe('update', () => {
    it('should update name without bumping version', async () => {
      const rule = makeRule({ approved_at: new Date().toISOString(), is_active: true });
      const updated = makeRule({ name: 'New name', is_active: true });

      mockDb.query
        .mockResolvedValueOnce({ rows: [rule], rowCount: 1 })  // findById
        .mockResolvedValueOnce({ rows: [updated], rowCount: 1 }); // UPDATE

      const result = await service.update('rule-uuid-1', { name: 'New name' }, 'user');
      expect(result.name).toBe('New name');
    });

    it('should bump version and clear approval when parameters change', async () => {
      const rule = makeRule({ approved_at: new Date().toISOString(), is_active: true, version: 1 });
      const bumped = makeRule({ version: 2, approved_at: null, is_active: false });

      mockDb.query
        .mockResolvedValueOnce({ rows: [rule], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [bumped], rowCount: 1 });

      const dto: UpdateRuleDto = { parameters: { maxCount: 20, windowSeconds: 3600 } };
      const result = await service.update('rule-uuid-1', dto, 'user');

      expect(result.version).toBe(2);
      expect(result.approved_at).toBeNull();
      expect(result.is_active).toBe(false);
    });
  });

  // ─── setActive ───────────────────────────────────────────────

  describe('setActive', () => {
    it('should activate an approved rule', async () => {
      const approved = makeRule({ approved_at: new Date().toISOString(), is_active: false });
      const active = makeRule({ is_active: true });

      mockDb.query
        .mockResolvedValueOnce({ rows: [approved], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [active], rowCount: 1 });

      const result = await service.setActive('rule-uuid-1', true);
      expect(result.is_active).toBe(true);
    });

    it('should reject activating an unapproved rule', async () => {
      const unapproved = makeRule({ approved_at: null });
      mockDb.query.mockResolvedValueOnce({ rows: [unapproved], rowCount: 1 });

      await expect(service.setActive('rule-uuid-1', true)).rejects.toThrow(BadRequestException);
    });

    it('should deactivate without approval check', async () => {
      const active = makeRule({ approved_at: new Date().toISOString(), is_active: true });
      const inactive = makeRule({ is_active: false });

      mockDb.query
        .mockResolvedValueOnce({ rows: [active], rowCount: 1 })
        .mockResolvedValueOnce({ rows: [inactive], rowCount: 1 });

      const result = await service.setActive('rule-uuid-1', false);
      expect(result.is_active).toBe(false);
    });
  });

  // ─── findById ────────────────────────────────────────────────

  describe('findById', () => {
    it('should throw NotFoundException for unknown rule', async () => {
      mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      await expect(service.findById('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });
});
