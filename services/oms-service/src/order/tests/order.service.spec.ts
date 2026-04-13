import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException, ConflictException, ForbiddenException, ServiceUnavailableException,
} from '@nestjs/common';
import { OrderService } from '../order.service';
import { LedgerClientService } from '../../common/ledger-client.service';
import { RfqClientService } from '../../common/rfq-client.service';
import { KafkaProducerService } from '../../kafka/kafka-producer.service';
import { OrderRow } from '../dto/order.dto';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const mockQuery  = jest.fn();
const mockFreeze = jest.fn().mockResolvedValue(undefined);
const mockReleaseFrozen = jest.fn().mockResolvedValue(undefined);
const mockSettle = jest.fn().mockResolvedValue(undefined);
const mockGetQuote = jest.fn();

const mockPublishCreated        = jest.fn().mockResolvedValue(undefined);
const mockPublishStatusChanged  = jest.fn().mockResolvedValue(undefined);
const mockPublishFilled         = jest.fn().mockResolvedValue(undefined);
const mockPublishSettled        = jest.fn().mockResolvedValue(undefined);
const mockPublishFailed         = jest.fn().mockResolvedValue(undefined);
const mockPublishExecSubmitted  = jest.fn().mockResolvedValue(undefined);

const mockDb     = { query: mockQuery } as never;
const mockLedger = { freeze: mockFreeze, releaseFrozen: mockReleaseFrozen, settle: mockSettle } as never;
const mockRfq    = { getQuote: mockGetQuote } as never;
const mockKafka  = {
  publishOrderCreated: mockPublishCreated,
  publishOrderStatusChanged: mockPublishStatusChanged,
  publishOrderFilled: mockPublishFilled,
  publishOrderSettled: mockPublishSettled,
  publishOrderFailed: mockPublishFailed,
  publishExecutionSubmitted: mockPublishExecSubmitted,
} as never;

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const USER_ID   = 'user-uuid-1';
const QUOTE_ID  = 'quote-uuid-1';
const AUTH_ID   = 'auth-uuid-1';
const ORDER_ID  = 'order-uuid-1';

const QUOTE_SNAPSHOT = {
  id: QUOTE_ID, rfq_id: 'rfq-1', status: 'CONSUMED',
  base_asset_symbol: 'BTC', quote_asset_symbol: 'USDT',
  side: 'BUY' as const,
  base_amount: '0.100000000000000000', quote_amount: '6500.000000000000000000',
  fee_amount: '13.000000000000000000', net_amount: '6513.000000000000000000',
  user_id: USER_ID, institution_id: null,
  expires_at: new Date(Date.now() + 30_000).toISOString(),
};

function makeOrder(overrides: Partial<OrderRow> = {}): OrderRow {
  return {
    id: ORDER_ID, quote_id: QUOTE_ID, authorization_id: AUTH_ID,
    user_id: USER_ID, institution_id: null,
    base_asset_symbol: 'BTC', quote_asset_symbol: 'USDT', side: 'BUY',
    base_amount: '0.100000000000000000', quote_amount: '6500.000000000000000000',
    fee_amount: '13.000000000000000000', net_amount: '6513.000000000000000000',
    filled_base_amount: '0', filled_quote_amount: '0',
    status: 'AUTHORIZED',
    freeze_idempotency_key: `order:${ORDER_ID}:freeze`,
    settle_idempotency_key: null,
    lp_order_id: null, lp_name: null,
    failure_reason: null, failed_at: null,
    authorized_at: new Date().toISOString(),
    frozen_at: null, submitted_at: null, filled_at: null,
    settled_at: null, cancelled_at: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    ...overrides,
  } as OrderRow;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('OrderService', () => {
  let service: OrderService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrderService,
        { provide: 'DATABASE_POOL',      useValue: mockDb     },
        { provide: LedgerClientService,  useValue: mockLedger },
        { provide: RfqClientService,     useValue: mockRfq    },
        { provide: KafkaProducerService, useValue: mockKafka  },
      ],
    }).compile();

    service = module.get<OrderService>(OrderService);
  });

  // ── createFromAuthorization ────────────────────────────────────────────────

  describe('createFromAuthorization', () => {
    const authPayload = {
      authorizationId: AUTH_ID, referenceId: QUOTE_ID, referenceType: 'QUOTE',
      userId: USER_ID, institutionId: null, confirmedAt: new Date().toISOString(),
      timestamp: new Date().toISOString(),
    };

    it('creates order, freezes funds, and publishes to LP', async () => {
      const order = makeOrder();
      const frozenOrder = makeOrder({ status: 'FROZEN', frozen_at: new Date().toISOString() });
      const submittingOrder = makeOrder({ status: 'SUBMITTING' });

      mockQuery
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })         // no existing order
        .mockResolvedValueOnce({ rowCount: 1, rows: [order] })    // INSERT
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })          // appendEvent AUTHORIZED
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ status: 'FREEZING' }] }) // transition AUTHORIZED→FREEZING
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })          // appendEvent FREEZING
        .mockResolvedValueOnce({ rowCount: 1, rows: [frozenOrder] }) // transition FREEZING→FROZEN
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })           // appendEvent FROZEN
        .mockResolvedValueOnce({ rowCount: 1, rows: [submittingOrder] }) // transition FROZEN→SUBMITTING
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });          // appendEvent SUBMITTING

      mockGetQuote.mockResolvedValueOnce(QUOTE_SNAPSHOT);

      await service.createFromAuthorization(authPayload);

      expect(mockGetQuote).toHaveBeenCalledWith(QUOTE_ID);
      expect(mockFreeze).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: USER_ID, assetId: 'USDT' }), // BUY → freeze quote asset
      );
      expect(mockPublishCreated).toHaveBeenCalledTimes(1);
      expect(mockPublishExecSubmitted).toHaveBeenCalledTimes(1);
    });

    it('is idempotent — skips if order already exists for quote', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder()] }); // existing found

      await service.createFromAuthorization(authPayload);

      expect(mockGetQuote).not.toHaveBeenCalled();
      expect(mockFreeze).not.toHaveBeenCalled();
    });

    it('marks order FAILED when Ledger freeze throws', async () => {
      const order = makeOrder();
      mockQuery
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [order] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })          // appendEvent
        .mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder({ status: 'FREEZING' })] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })          // appendEvent
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })          // markFailed UPDATE
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });         // appendEvent FAILED

      mockGetQuote.mockResolvedValueOnce(QUOTE_SNAPSHOT);
      mockFreeze.mockRejectedValueOnce(new ServiceUnavailableException('Ledger down'));

      await service.createFromAuthorization(authPayload);

      expect(mockPublishFailed).toHaveBeenCalledWith(ORDER_ID, expect.stringContaining('freeze'));
    });
  });

  // ── handleExecutionFilled ──────────────────────────────────────────────────

  describe('handleExecutionFilled', () => {
    const fillPayload = {
      orderId: ORDER_ID, lpOrderId: 'lp-1', lpName: 'LP_A',
      filledBaseAmount: '0.100000000000000000',
      filledQuoteAmount: '6500.000000000000000000',
      isComplete: true,
      timestamp: new Date().toISOString(),
    };

    it('transitions SUBMITTED→FILLED→SETTLING→SETTLED on full fill', async () => {
      const submittedOrder = makeOrder({ status: 'SUBMITTED' });
      const filledOrder    = makeOrder({ status: 'FILLED', filled_base_amount: '0.1', filled_quote_amount: '6500' });
      const settledOrder   = makeOrder({ status: 'SETTLED', settled_at: new Date().toISOString() });

      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [submittedOrder] }) // findById
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })                // UPDATE FILLED
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })                // appendEvent FILLED
        .mockResolvedValueOnce({ rowCount: 1, rows: [filledOrder] })    // SELECT after fill
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })                // UPDATE SETTLING
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })                // appendEvent SETTLING
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })                // UPDATE SETTLED
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })                // appendEvent SETTLED
        .mockResolvedValueOnce({ rowCount: 1, rows: [settledOrder] });  // SELECT after settle

      await service.handleExecutionFilled(fillPayload);

      expect(mockSettle).toHaveBeenCalledTimes(1);
      expect(mockPublishSettled).toHaveBeenCalledTimes(1);
    });

    it('transitions SUBMITTED→PARTIALLY_FILLED on partial fill', async () => {
      const submittedOrder = makeOrder({ status: 'SUBMITTED' });
      const partialPayload = { ...fillPayload, filledBaseAmount: '0.05', isComplete: false };

      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [submittedOrder] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })   // UPDATE PARTIALLY_FILLED
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });  // appendEvent

      await service.handleExecutionFilled(partialPayload);

      expect(mockSettle).not.toHaveBeenCalled();
      expect(mockPublishFilled).not.toHaveBeenCalled();
    });

    it('ignores EXECUTION_FILLED for unknown orderId', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
      await service.handleExecutionFilled(fillPayload);
      expect(mockSettle).not.toHaveBeenCalled();
    });

    it('ignores EXECUTION_FILLED for already-terminal order', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder({ status: 'SETTLED' })] });
      await service.handleExecutionFilled(fillPayload);
      expect(mockSettle).not.toHaveBeenCalled();
    });
  });

  // ── handleExecutionFailed ──────────────────────────────────────────────────

  describe('handleExecutionFailed', () => {
    const failPayload = {
      orderId: ORDER_ID, lpOrderId: 'lp-1', reason: 'LP_INSUFFICIENT_LIQUIDITY',
      timestamp: new Date().toISOString(),
    };

    it('marks order FAILED and releases frozen funds', async () => {
      const frozenOrder = makeOrder({ status: 'FROZEN' });
      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [frozenOrder] }) // findById
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })             // UPDATE FAILED
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });            // appendEvent

      await service.handleExecutionFailed(failPayload);

      expect(mockReleaseFrozen).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: USER_ID }),
      );
      expect(mockPublishFailed).toHaveBeenCalledWith(ORDER_ID, failPayload.reason);
    });

    it('ignores EXECUTION_FAILED for unknown order', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
      await service.handleExecutionFailed(failPayload);
      expect(mockReleaseFrozen).not.toHaveBeenCalled();
    });
  });

  // ── cancelOrder ───────────────────────────────────────────────────────────

  describe('cancelOrder', () => {
    it('cancels an AUTHORIZED order without releasing (not yet frozen)', async () => {
      const authOrder = makeOrder({ status: 'AUTHORIZED' });
      const cancelledOrder = makeOrder({ status: 'CANCELLED', cancelled_at: new Date().toISOString() });

      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [authOrder] })    // findById
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })              // UPDATE CANCELLED
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })              // appendEvent
        .mockResolvedValueOnce({ rowCount: 1, rows: [cancelledOrder] }) // SELECT after cancel
        ;

      const result = await service.cancelOrder(ORDER_ID, USER_ID);

      expect(result.status).toBe('CANCELLED');
      expect(mockReleaseFrozen).not.toHaveBeenCalled(); // AUTHORIZED = not frozen yet
    });

    it('cancels a FROZEN order and releases funds', async () => {
      const frozenOrder = makeOrder({ status: 'FROZEN' });
      const cancelledOrder = makeOrder({ status: 'CANCELLED', cancelled_at: new Date().toISOString() });

      mockQuery
        .mockResolvedValueOnce({ rowCount: 1, rows: [frozenOrder] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [cancelledOrder] });

      await service.cancelOrder(ORDER_ID, USER_ID);

      expect(mockReleaseFrozen).toHaveBeenCalledTimes(1);
    });

    it('throws ForbiddenException for wrong user', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder({ user_id: 'other-user' })] });
      await expect(service.cancelOrder(ORDER_ID, USER_ID)).rejects.toThrow(ForbiddenException);
    });

    it('throws ConflictException for non-cancellable status (SUBMITTED)', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder({ status: 'SUBMITTED' })] });
      await expect(service.cancelOrder(ORDER_ID, USER_ID)).rejects.toThrow(ConflictException);
    });

    it('throws NotFoundException for unknown order', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
      await expect(service.cancelOrder(ORDER_ID, USER_ID)).rejects.toThrow(NotFoundException);
    });
  });

  // ── getOrder ──────────────────────────────────────────────────────────────

  describe('getOrder', () => {
    it('returns order for its owner', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder()] });
      const result = await service.getOrder(ORDER_ID, USER_ID);
      expect(result.id).toBe(ORDER_ID);
    });

    it('throws ForbiddenException for another user', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [makeOrder({ user_id: 'other' })] });
      await expect(service.getOrder(ORDER_ID, USER_ID)).rejects.toThrow(ForbiddenException);
    });

    it('throws NotFoundException for unknown order', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
      await expect(service.getOrder(ORDER_ID, USER_ID)).rejects.toThrow(NotFoundException);
    });
  });

  // ── listOrders ────────────────────────────────────────────────────────────

  describe('listOrders', () => {
    it('returns orders for the given user', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [makeOrder(), makeOrder({ id: 'order-2' })] });
      const results = await service.listOrders(USER_ID, { limit: 20, offset: 0 });
      expect(results).toHaveLength(2);
    });
  });
});
