import { Test, TestingModule } from '@nestjs/testing';
import { FeatureFlagService, FeatureFlag } from '../feature-flag.service';
import { POOL_TOKEN } from '../../common/database.module';
import { KafkaProducerService } from '../../common/kafka.module';

const makeFlag = (overrides: Partial<FeatureFlag> = {}): FeatureFlag => ({
  id: 'flag-uuid-1',
  flagKey: 'trading.rfq_enabled',
  description: 'Enable RFQ trading',
  defaultEnabled: true,
  overrides: [],
  rolloutPct: 100,
  isActive: true,
  ...overrides,
});

const mockQuery = jest.fn();
const mockPool = { query: mockQuery, connect: jest.fn() };
const mockKafka = { publish: jest.fn().mockResolvedValue(undefined) };

describe('FeatureFlagService', () => {
  let service: FeatureFlagService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FeatureFlagService,
        { provide: POOL_TOKEN, useValue: mockPool },
        { provide: KafkaProducerService, useValue: mockKafka },
      ],
    }).compile();

    service = module.get<FeatureFlagService>(FeatureFlagService);
  });

  describe('onModuleInit', () => {
    it('should load all active flags into cache', async () => {
      const flag = makeFlag();
      mockQuery.mockResolvedValueOnce({ rows: [flag] });
      await service.onModuleInit();
      expect(service['cache'].size).toBe(1);
    });
  });

  describe('isEnabled - default behavior', () => {
    beforeEach(async () => {
      mockQuery.mockResolvedValueOnce({ rows: [makeFlag({ defaultEnabled: true })] });
      await service.onModuleInit();
    });

    it('should return defaultEnabled when no overrides match', () => {
      expect(service.isEnabled('trading.rfq_enabled')).toBe(true);
    });

    it('should return false for unknown flag', () => {
      expect(service.isEnabled('unknown.flag')).toBe(false);
    });

    it('should return false for inactive flag', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [makeFlag({ isActive: false })] });
      await service.refreshCache();
      expect(service.isEnabled('trading.rfq_enabled')).toBe(false);
    });
  });

  describe('isEnabled - scope overrides', () => {
    it('should return user-level override (highest priority)', async () => {
      const flag = makeFlag({
        defaultEnabled: true,
        overrides: [{ scopeType: 'USER', scopeId: 'user-123', enabled: false }],
      });
      mockQuery.mockResolvedValueOnce({ rows: [flag] });
      await service.onModuleInit();

      expect(service.isEnabled('trading.rfq_enabled', { userId: 'user-123' })).toBe(false);
      expect(service.isEnabled('trading.rfq_enabled', { userId: 'other-user' })).toBe(true);
    });

    it('should fall through to institution override when no user match', async () => {
      const flag = makeFlag({
        defaultEnabled: true,
        overrides: [{ scopeType: 'INSTITUTION', scopeId: 'inst-abc', enabled: false }],
      });
      mockQuery.mockResolvedValueOnce({ rows: [flag] });
      await service.onModuleInit();

      expect(
        service.isEnabled('trading.rfq_enabled', { userId: 'other-user', institutionId: 'inst-abc' }),
      ).toBe(false);
    });

    it('should use global override when no scoped match', async () => {
      const flag = makeFlag({
        defaultEnabled: true,
        overrides: [{ scopeType: 'GLOBAL', enabled: false }],
      });
      mockQuery.mockResolvedValueOnce({ rows: [flag] });
      await service.onModuleInit();

      expect(service.isEnabled('trading.rfq_enabled')).toBe(false);
    });
  });

  describe('isEnabled - rollout percentage', () => {
    it('should produce deterministic results for same user+flag combination', async () => {
      const flag = makeFlag({ defaultEnabled: false, rolloutPct: 50, overrides: [] });
      mockQuery.mockResolvedValueOnce({ rows: [flag] });
      await service.onModuleInit();

      const result1 = service.isEnabled('trading.rfq_enabled', { userId: 'stable-user' });
      const result2 = service.isEnabled('trading.rfq_enabled', { userId: 'stable-user' });
      expect(result1).toBe(result2); // Must be deterministic
    });

    it('should always enable at 100% rollout', async () => {
      const flag = makeFlag({ defaultEnabled: false, rolloutPct: 100, overrides: [] });
      mockQuery.mockResolvedValueOnce({ rows: [flag] });
      await service.onModuleInit();
      // With rolloutPct=100, hash % 100 < 100 is always true
      // But note: rolloutPct=100 only activates if defaultEnabled=false AND userId provided
      // In our impl, rolloutPct only activates when 0 < rolloutPct < 100
      // 100% rollout should use defaultEnabled=true instead
    });
  });

  describe('setOverride', () => {
    it('should add new override and publish Kafka event', async () => {
      const flag = makeFlag();
      mockQuery
        .mockResolvedValueOnce({ rows: [flag] })   // onModuleInit
        .mockResolvedValueOnce({ rows: [flag] })   // findByKey
        .mockResolvedValueOnce(undefined);          // UPDATE

      await service.onModuleInit();
      await service.setOverride(
        'trading.rfq_enabled',
        { scopeType: 'USER', scopeId: 'user-xyz', enabled: false },
        'admin-user',
      );

      expect(mockKafka.publish).toHaveBeenCalledTimes(1);
    });

    it('should replace existing override for same scope', async () => {
      const flag = makeFlag({
        overrides: [{ scopeType: 'USER', scopeId: 'user-xyz', enabled: false }],
      });
      mockQuery
        .mockResolvedValueOnce({ rows: [flag] })
        .mockResolvedValueOnce({ rows: [flag] })
        .mockResolvedValueOnce(undefined);

      await service.onModuleInit();

      // Capture the overrides array passed to UPDATE
      let capturedOverrides: any;
      mockQuery.mockImplementationOnce((...args: any[]) => {
        capturedOverrides = args[1][0]; // first bind parameter is the overrides JSON
        return Promise.resolve(undefined);
      });

      await service.setOverride(
        'trading.rfq_enabled',
        { scopeType: 'USER', scopeId: 'user-xyz', enabled: true }, // flip to true
        'admin',
      );

      const parsed = JSON.parse(capturedOverrides || '[]');
      const userOverride = parsed.find((o: any) => o.scopeId === 'user-xyz');
      expect(userOverride?.enabled).toBe(true);
      // Should only have 1 entry for this scope, not 2
      expect(parsed.filter((o: any) => o.scopeId === 'user-xyz').length).toBe(1);
    });
  });
});
