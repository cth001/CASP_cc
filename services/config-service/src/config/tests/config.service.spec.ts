import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ForbiddenException } from '@nestjs/common';
import { ConfigService, ConfigEntry } from '../config.service';
import { POOL_TOKEN } from '../../common/database.module';
import { KafkaProducerService } from '../../common/kafka.module';

// ── Helpers ───────────────────────────────────────────────────
const makeEntry = (overrides: Partial<ConfigEntry> = {}): ConfigEntry => ({
  id: 'uuid-1',
  configKey: 'quote.ttl_seconds',
  configGroup: 'QUOTE',
  value: 60,
  valueType: 'INTEGER',
  description: 'Quote TTL',
  version: 1,
  isHighRisk: false,
  isActive: true,
  updatedBy: undefined,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

// ── Mocks ─────────────────────────────────────────────────────
const mockQuery = jest.fn();
const mockConnect = jest.fn();
const mockPoolClient = {
  query: jest.fn(),
  release: jest.fn(),
};

const mockPool = {
  query: mockQuery,
  connect: mockConnect.mockResolvedValue(mockPoolClient),
};

const mockKafka = {
  publish: jest.fn().mockResolvedValue(undefined),
};

// ── Test Suite ────────────────────────────────────────────────
describe('ConfigService', () => {
  let service: ConfigService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ConfigService,
        { provide: POOL_TOKEN, useValue: mockPool },
        { provide: KafkaProducerService, useValue: mockKafka },
      ],
    }).compile();

    service = module.get<ConfigService>(ConfigService);
  });

  // ── onModuleInit ──────────────────────────────────────────
  describe('onModuleInit', () => {
    it('should load all active configs into cache', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          { config_key: 'quote.ttl_seconds', value: 60 },
          { config_key: 'withdrawal.enabled', value: true },
        ],
      });

      await service.onModuleInit();

      expect(service.get('quote.ttl_seconds')).toBe(60);
      expect(service.get('withdrawal.enabled')).toBe(true);
    });
  });

  // ── get / getOrThrow ──────────────────────────────────────
  describe('get', () => {
    it('should return cached value', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ config_key: 'quote.ttl_seconds', value: 60 }],
      });
      await service.onModuleInit();

      expect(service.get<number>('quote.ttl_seconds')).toBe(60);
    });

    it('should return undefined for unknown key', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      await service.onModuleInit();

      expect(service.get('nonexistent.key')).toBeUndefined();
    });
  });

  describe('getOrThrow', () => {
    it('should throw NotFoundException for missing key', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      await service.onModuleInit();

      expect(() => service.getOrThrow('missing.key')).toThrow(NotFoundException);
    });
  });

  // ── create ────────────────────────────────────────────────
  describe('create', () => {
    it('should insert new config and update cache', async () => {
      const entry = makeEntry();
      // First call is onModuleInit (empty), second is INSERT
      mockQuery
        .mockResolvedValueOnce({ rows: [] })       // onModuleInit
        .mockResolvedValueOnce({ rows: [entry] }); // INSERT

      await service.onModuleInit();
      const result = await service.create(
        { configKey: 'quote.ttl_seconds', configGroup: 'QUOTE', value: 60, valueType: 'INTEGER' },
        'actor-uuid',
      );

      expect(result).toEqual(entry);
      expect(service.get('quote.ttl_seconds')).toBe(60);
      expect(mockKafka.publish).toHaveBeenCalledTimes(1);
    });
  });

  // ── update ────────────────────────────────────────────────
  describe('update', () => {
    it('should update value, create version history, and broadcast Kafka event', async () => {
      const original = makeEntry({ value: 60, version: 1 });
      const updated = makeEntry({ value: 90, version: 2 });

      mockQuery
        .mockResolvedValueOnce({ rows: [] })             // onModuleInit
        .mockResolvedValueOnce({ rows: [original] });    // findByKey

      mockPoolClient.query
        .mockResolvedValueOnce(undefined)                // BEGIN
        .mockResolvedValueOnce(undefined)                // INSERT version
        .mockResolvedValueOnce({ rows: [updated] })      // UPDATE entry
        .mockResolvedValueOnce(undefined);               // COMMIT

      await service.onModuleInit();
      const result = await service.update(
        'quote.ttl_seconds',
        { value: 90, changeReason: 'Extending TTL for testing' },
        'actor-uuid',
      );

      expect(result.value).toBe(90);
      expect(service.get('quote.ttl_seconds')).toBe(90);
      expect(mockKafka.publish).toHaveBeenCalledTimes(1);
      expect(mockPoolClient.query).toHaveBeenCalledWith('BEGIN');
      expect(mockPoolClient.query).toHaveBeenCalledWith('COMMIT');
    });

    it('should throw ForbiddenException when updating high-risk config without approvalRef', async () => {
      const highRiskEntry = makeEntry({ isHighRisk: true });
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [highRiskEntry] });

      await service.onModuleInit();

      await expect(
        service.update('withdrawal.enabled', { value: false, changeReason: 'test' }, 'actor'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should allow high-risk update when approvalRef provided', async () => {
      const highRiskEntry = makeEntry({ isHighRisk: true });
      const updated = makeEntry({ isHighRisk: true, value: false, version: 2 });

      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [highRiskEntry] });

      mockPoolClient.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [updated] })
        .mockResolvedValueOnce(undefined);

      await service.onModuleInit();

      await expect(
        service.update(
          'withdrawal.enabled',
          { value: false, changeReason: 'Disable withdrawals', approvalRef: 'TICKET-123' },
          'actor',
        ),
      ).resolves.toEqual(updated);
    });

    it('should rollback DB transaction on error', async () => {
      const entry = makeEntry();
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [entry] });

      mockPoolClient.query
        .mockResolvedValueOnce(undefined)              // BEGIN
        .mockRejectedValueOnce(new Error('DB error')); // INSERT version fails

      await service.onModuleInit();

      await expect(
        service.update('quote.ttl_seconds', { value: 90, changeReason: 'fail' }, 'actor'),
      ).rejects.toThrow('DB error');

      expect(mockPoolClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(mockPoolClient.release).toHaveBeenCalled();
    });
  });

  // ── findByKey ─────────────────────────────────────────────
  describe('findByKey', () => {
    it('should return entry when found', async () => {
      const entry = makeEntry();
      mockQuery.mockResolvedValueOnce({ rows: [entry] });

      const result = await service.findByKey('quote.ttl_seconds');
      expect(result).toEqual(entry);
    });

    it('should throw NotFoundException when key does not exist', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      await expect(service.findByKey('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });

  // ── rollback ──────────────────────────────────────────────
  describe('rollback', () => {
    it('should throw NotFoundException when version does not exist', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // version query returns nothing

      await expect(
        service.rollback('quote.ttl_seconds', 99, 'actor'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ── refreshCache ──────────────────────────────────────────
  describe('refreshCache', () => {
    it('should clear and reload cache from DB', async () => {
      // First load
      mockQuery.mockResolvedValueOnce({
        rows: [{ config_key: 'quote.ttl_seconds', value: 60 }],
      });
      await service.onModuleInit();
      expect(service.get('quote.ttl_seconds')).toBe(60);

      // Simulate value changed in DB, refresh
      mockQuery.mockResolvedValueOnce({
        rows: [{ config_key: 'quote.ttl_seconds', value: 120 }],
      });
      await service.refreshCache();

      expect(service.get('quote.ttl_seconds')).toBe(120);
    });
  });
});
