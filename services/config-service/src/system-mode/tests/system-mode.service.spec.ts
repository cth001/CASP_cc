import { Test, TestingModule } from '@nestjs/testing';
import { SystemModeService } from '../system-mode.service';
import { POOL_TOKEN } from '../../common/database.module';
import { KafkaProducerService } from '../../common/kafka.module';
import { SystemMode } from '@casp/shared';

const mockQuery = jest.fn();
const mockPoolClient = { query: jest.fn(), release: jest.fn() };
const mockPool = {
  query: mockQuery,
  connect: jest.fn().mockResolvedValue(mockPoolClient),
};
const mockKafka = { publish: jest.fn().mockResolvedValue(undefined) };

describe('SystemModeService', () => {
  let service: SystemModeService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SystemModeService,
        { provide: POOL_TOKEN, useValue: mockPool },
        { provide: KafkaProducerService, useValue: mockKafka },
      ],
    }).compile();

    service = module.get<SystemModeService>(SystemModeService);
  });

  describe('onModuleInit', () => {
    it('should load NORMAL mode from DB', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ value: 'NORMAL' }] });
      await service.onModuleInit();
      expect(service.getCurrentMode()).toBe(SystemMode.NORMAL);
    });

    it('should default to NORMAL when config not found', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      await service.onModuleInit();
      expect(service.getCurrentMode()).toBe(SystemMode.NORMAL);
    });
  });

  describe('isOperationAllowed', () => {
    const setup = async (mode: SystemMode) => {
      mockQuery.mockResolvedValueOnce({ rows: [{ value: mode }] });
      await service.onModuleInit();
    };

    it('NORMAL - all operations allowed', async () => {
      await setup(SystemMode.NORMAL);
      expect(service.isOperationAllowed('RFQ')).toBe(true);
      expect(service.isOperationAllowed('WITHDRAWAL')).toBe(true);
      expect(service.isOperationAllowed('DEPOSIT')).toBe(true);
      expect(service.isOperationAllowed('READ')).toBe(true);
    });

    it('DEGRADED - all operations still allowed (services check LP/chain themselves)', async () => {
      await setup(SystemMode.DEGRADED);
      expect(service.isOperationAllowed('RFQ')).toBe(true);
      expect(service.isOperationAllowed('WITHDRAWAL')).toBe(true);
    });

    it('READ_ONLY - only READ allowed', async () => {
      await setup(SystemMode.READ_ONLY);
      expect(service.isOperationAllowed('RFQ')).toBe(false);
      expect(service.isOperationAllowed('WITHDRAWAL')).toBe(false);
      expect(service.isOperationAllowed('DEPOSIT')).toBe(false);
      expect(service.isOperationAllowed('READ')).toBe(true);
    });

    it('EMERGENCY - only READ allowed', async () => {
      await setup(SystemMode.EMERGENCY);
      expect(service.isOperationAllowed('RFQ')).toBe(false);
      expect(service.isOperationAllowed('WITHDRAWAL')).toBe(false);
      expect(service.isOperationAllowed('READ')).toBe(true);
    });
  });

  describe('switchMode', () => {
    beforeEach(async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ value: 'NORMAL' }] });
      await service.onModuleInit();
    });

    it('should switch mode, update DB, and publish Kafka event', async () => {
      mockPoolClient.query
        .mockResolvedValueOnce(undefined)  // BEGIN
        .mockResolvedValueOnce(undefined)  // INSERT system_mode_log
        .mockResolvedValueOnce(undefined)  // UPDATE config_entries
        .mockResolvedValueOnce(undefined); // COMMIT

      await service.switchMode(SystemMode.READ_ONLY, 'Security incident', 'MANUAL', 'admin-id');

      expect(service.getCurrentMode()).toBe(SystemMode.READ_ONLY);
      expect(mockKafka.publish).toHaveBeenCalledTimes(1);
      expect(mockKafka.publish).toHaveBeenCalledWith(
        expect.stringContaining('system_mode'),
        expect.objectContaining({ fromMode: 'NORMAL', toMode: 'READ_ONLY' }),
      );
      expect(mockPoolClient.query).toHaveBeenCalledWith('BEGIN');
      expect(mockPoolClient.query).toHaveBeenCalledWith('COMMIT');
    });

    it('should not switch if mode is already the target', async () => {
      await service.switchMode(SystemMode.NORMAL, 'no-op', 'MANUAL');
      expect(mockPoolClient.query).not.toHaveBeenCalled();
      expect(mockKafka.publish).not.toHaveBeenCalled();
    });

    it('should rollback and re-throw on DB error', async () => {
      mockPoolClient.query
        .mockResolvedValueOnce(undefined)              // BEGIN
        .mockRejectedValueOnce(new Error('DB error')); // INSERT fails

      await expect(
        service.switchMode(SystemMode.EMERGENCY, 'test', 'MANUAL'),
      ).rejects.toThrow('DB error');

      expect(mockPoolClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(service.getCurrentMode()).toBe(SystemMode.NORMAL); // mode unchanged
    });

    it('should switch to EMERGENCY and update in-memory state atomically', async () => {
      mockPoolClient.query
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);

      await service.switchMode(SystemMode.EMERGENCY, 'Critical attack', 'ALERT_AUTO');

      // In-memory updated
      expect(service.getCurrentMode()).toBe(SystemMode.EMERGENCY);
      // Kafka notified
      expect(mockKafka.publish).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ toMode: 'EMERGENCY' }),
      );
    });
  });
});
