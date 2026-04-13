import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { WithdrawalService } from '../withdrawal.service';
import { LedgerClientService } from '../../common/ledger-client.service';
import { FireblocksClientService } from '../../common/fireblocks-client.service';
import { WithdrawalRow, CreateWithdrawalDto, RiskApprovedPayload, RiskRejectedPayload } from '../dto/withdrawal.dto';

function makeRow(overrides: Partial<WithdrawalRow> = {}): WithdrawalRow {
  return {
    id: 'wd-uuid-1', user_id: 'user-uuid-1', institution_id: null,
    chain: 'ETHEREUM', asset_symbol: 'USDT', amount: '1000.00',
    to_address: '0xEXTERNAL', address_tag: null,
    fee_amount: null, net_amount: null,
    tx_hash: null, fireblocks_tx_id: null,
    status: 'RISK_PENDING', failure_reason: null,
    freeze_idempotency_key: 'wd:key-1:freeze',
    debit_idempotency_key: 'wd:key-1:debit',
    risk_decision_id: null, approved_by: null,
    requested_at: new Date().toISOString(),
    risk_submitted_at: new Date().toISOString(),
    approved_at: null, broadcast_at: null,
    confirmed_at: null, settled_at: null,
    failed_at: null, cancelled_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

const makeDto = (): CreateWithdrawalDto => ({
  chain: 'ETHEREUM', assetSymbol: 'USDT', amount: '1000.00',
  toAddress: '0xEXTERNAL_WALLET',
});

describe('WithdrawalService', () => {
  let service: WithdrawalService;
  let mockDb: { query: jest.Mock };
  let mockLedger: { freeze: jest.Mock; releaseFrozen: jest.Mock; debitFrozen: jest.Mock };
  let mockFireblocks: { broadcastWithdrawal: jest.Mock };

  beforeEach(async () => {
    mockDb = { query: jest.fn() };
    mockLedger = {
      freeze: jest.fn().mockResolvedValue(undefined),
      releaseFrozen: jest.fn().mockResolvedValue(undefined),
      debitFrozen: jest.fn().mockResolvedValue(undefined),
    };
    mockFireblocks = {
      broadcastWithdrawal: jest.fn().mockResolvedValue({
        fireblocksTransactionId: 'FB-TX-001',
        txHash: '0xTX_HASH',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WithdrawalService,
        { provide: 'DB_POOL', useValue: mockDb },
        { provide: LedgerClientService, useValue: mockLedger },
        { provide: FireblocksClientService, useValue: mockFireblocks },
      ],
    }).compile();

    service = module.get<WithdrawalService>(WithdrawalService);
  });

  afterEach(() => jest.clearAllMocks());

  // ── 1. createWithdrawal → INSERT + freeze + RISK_PENDING ─────────────────

  it('1. createWithdrawal creates row, freezes Ledger, moves to RISK_PENDING', async () => {
    const row = makeRow({ status: 'REQUESTED' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [row] })  // INSERT RETURNING
      .mockResolvedValueOnce({ rows: [] });     // UPDATE RISK_PENDING

    const publishRequested = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishRequested, jest.fn());

    await service.createWithdrawal(makeDto(), 'user-uuid-1', null);

    expect(mockLedger.freeze).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-uuid-1', assetSymbol: 'USDT' }),
    );
    expect(publishRequested).toHaveBeenCalledWith(
      expect.objectContaining({ withdrawalId: 'wd-uuid-1' }),
    );
  });

  // ── 2. Ledger freeze failure → withdrawal FAILED immediately ─────────────

  it('2. createWithdrawal FAILS immediately when Ledger.freeze throws', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [makeRow({ status: 'REQUESTED' })] })  // INSERT
      .mockResolvedValueOnce({ rows: [] });  // UPDATE FAILED

    mockLedger.freeze.mockRejectedValueOnce(new Error('Insufficient balance'));

    const publishRequested = jest.fn();
    service.setPublishCallbacks(publishRequested, jest.fn());

    await expect(
      service.createWithdrawal(makeDto(), 'user-uuid-1', null),
    ).rejects.toThrow();

    expect(publishRequested).not.toHaveBeenCalled();
  });

  // ── 3. Zero-amount withdrawal rejected by validation ─────────────────────

  it('3. createWithdrawal throws BadRequestException for zero amount', async () => {
    await expect(
      service.createWithdrawal({ ...makeDto(), amount: '0' }, 'user-uuid-1', null),
    ).rejects.toThrow(BadRequestException);
    expect(mockLedger.freeze).not.toHaveBeenCalled();
  });

  // ── 4. RISK_APPROVED → APPROVED → BROADCASTING → BROADCAST ───────────────

  it('4. handleRiskApproved broadcasts via Fireblocks, transitions to BROADCAST', async () => {
    const w = makeRow({ status: 'RISK_PENDING' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [w] })  // findById
      .mockResolvedValueOnce({ rows: [] })   // UPDATE APPROVED
      .mockResolvedValueOnce({ rows: [] })   // UPDATE BROADCASTING
      .mockResolvedValueOnce({ rows: [] });  // UPDATE BROADCAST

    const payload: RiskApprovedPayload = {
      requestId: 'wd-uuid-1', requestType: 'WITHDRAWAL',
      userId: 'user-uuid-1', decision: 'APPROVED',
      decisionId: 'dec-uuid-1', timestamp: new Date().toISOString(),
    };

    await service.handleRiskApproved(payload);

    expect(mockFireblocks.broadcastWithdrawal).toHaveBeenCalledWith(
      expect.objectContaining({ withdrawalId: 'wd-uuid-1' }),
    );
  });

  // ── 5. RISK_REJECTED → release frozen + RISK_REJECTED status ─────────────

  it('5. handleRiskRejected releases frozen funds and marks RISK_REJECTED', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [makeRow()] })  // findById
      .mockResolvedValueOnce({ rows: [] });            // UPDATE RISK_REJECTED

    await service.handleRiskRejected({
      requestId: 'wd-uuid-1', requestType: 'WITHDRAWAL',
      userId: 'user-uuid-1', decision: 'REJECTED',
      decisionId: 'dec-uuid-1', reason: 'Daily limit exceeded',
      timestamp: new Date().toISOString(),
    });

    expect(mockLedger.releaseFrozen).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'wd:key-1:freeze' }),
    );
  });

  // ── 6. Fireblocks broadcast failure → FAILED + release frozen ─────────────

  it('6. marks FAILED and releases frozen when Fireblocks.broadcastWithdrawal throws', async () => {
    const w = makeRow({ status: 'RISK_PENDING' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [w] })  // findById
      .mockResolvedValueOnce({ rows: [] })   // UPDATE APPROVED
      .mockResolvedValueOnce({ rows: [] })   // UPDATE BROADCASTING
      .mockResolvedValueOnce({ rows: [] });  // UPDATE FAILED

    mockFireblocks.broadcastWithdrawal.mockRejectedValueOnce(new Error('Fireblocks down'));

    await service.handleRiskApproved({
      requestId: 'wd-uuid-1', requestType: 'WITHDRAWAL',
      userId: 'user-uuid-1', decision: 'APPROVED',
      decisionId: 'dec-uuid-1', timestamp: new Date().toISOString(),
    });

    expect(mockLedger.releaseFrozen).toHaveBeenCalled();
  });

  // ── 7. OUTBOUND blockchain CONFIRMED → debitFrozen → SETTLED ─────────────

  it('7. handleTxConfirmed(OUTBOUND) calls Ledger.debitFrozen and marks SETTLED', async () => {
    const w = makeRow({ status: 'BROADCAST', tx_hash: '0xTX', debit_idempotency_key: 'wd:key-1:debit' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [w] })  // findByTxHash
      .mockResolvedValueOnce({ rows: [] })   // UPDATE CONFIRMED
      .mockResolvedValueOnce({ rows: [] })   // UPDATE SETTLING
      .mockResolvedValueOnce({ rows: [] });  // UPDATE SETTLED

    const publishSettled = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(jest.fn(), publishSettled);

    await service.handleTxConfirmed({
      txId: 'tx-uuid-1', chain: 'ETHEREUM', txHash: '0xTX',
      fromAddress: null, toAddress: '0xEXTERNAL', assetSymbol: 'USDT',
      amount: '1000', direction: 'OUTBOUND',
      userId: null, institutionId: null, blockNumber: 1001000,
      timestamp: new Date().toISOString(),
    });

    expect(mockLedger.debitFrozen).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'wd:key-1:debit' }),
    );
    expect(publishSettled).toHaveBeenCalledWith(
      expect.objectContaining({ withdrawalId: 'wd-uuid-1' }),
    );
  });

  // ── 8. INBOUND CONFIRMED → ignored by withdrawal handler ─────────────────

  it('8. handleTxConfirmed ignores INBOUND transactions', async () => {
    await service.handleTxConfirmed({
      txId: 'tx-uuid-1', chain: 'ETHEREUM', txHash: '0xTX',
      fromAddress: '0xSENDER', toAddress: '0xCASP', assetSymbol: 'USDT',
      amount: '500', direction: 'INBOUND',
      userId: 'user-uuid-1', institutionId: null, blockNumber: 1001000,
      timestamp: new Date().toISOString(),
    });
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  // ── 9. cancelWithdrawal — cancellable status ──────────────────────────────

  it('9. cancelWithdrawal succeeds for RISK_PENDING withdrawal and releases frozen funds', async () => {
    const w = makeRow({ status: 'RISK_PENDING' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [w] })                          // findById
      .mockResolvedValueOnce({ rows: [{ ...w, status: 'CANCELLED' }] }); // UPDATE CANCELLED RETURNING

    const result = await service.cancelWithdrawal('wd-uuid-1', 'user-uuid-1');

    expect(mockLedger.releaseFrozen).toHaveBeenCalled();
    expect(result.status).toBe('CANCELLED');
  });

  // ── 10. cancelWithdrawal — non-cancellable status ─────────────────────────

  it('10. cancelWithdrawal throws ConflictException for BROADCAST withdrawal', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ status: 'BROADCAST' })] });

    await expect(
      service.cancelWithdrawal('wd-uuid-1', 'user-uuid-1'),
    ).rejects.toThrow(ConflictException);

    expect(mockLedger.releaseFrozen).not.toHaveBeenCalled();
  });

  // ── 11. cancelWithdrawal — wrong user ────────────────────────────────────

  it('11. cancelWithdrawal throws BadRequestException when userId does not match', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ user_id: 'other-user' })] });

    await expect(
      service.cancelWithdrawal('wd-uuid-1', 'user-uuid-1'),
    ).rejects.toThrow(BadRequestException);
  });

  // ── 12. cancelWithdrawal — not found ─────────────────────────────────────

  it('12. cancelWithdrawal throws NotFoundException when withdrawal not found', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    await expect(service.cancelWithdrawal('nonexistent', 'user-uuid-1')).rejects.toThrow(NotFoundException);
  });

  // ── 13. RISK_APPROVED on already-terminal withdrawal → no-op ─────────────

  it('13. handleRiskApproved is a no-op for already-terminal withdrawal', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ status: 'SETTLED' })] });
    await service.handleRiskApproved({
      requestId: 'wd-uuid-1', requestType: 'WITHDRAWAL',
      userId: 'user-uuid-1', decision: 'APPROVED',
      decisionId: 'dec-uuid-1', timestamp: new Date().toISOString(),
    });
    expect(mockFireblocks.broadcastWithdrawal).not.toHaveBeenCalled();
  });

  // ── 14. Ledger.debitFrozen failure → stays SETTLING for retry ─────────────

  it('14. stays in SETTLING when Ledger.debitFrozen throws (crash-safe retry anchor)', async () => {
    const w = makeRow({ status: 'BROADCAST', tx_hash: '0xTX' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [w] })
      .mockResolvedValueOnce({ rows: [] })  // UPDATE CONFIRMED
      .mockResolvedValueOnce({ rows: [] }); // UPDATE SETTLING

    mockLedger.debitFrozen.mockRejectedValueOnce(new Error('Ledger timeout'));

    const publishSettled = jest.fn();
    service.setPublishCallbacks(jest.fn(), publishSettled);

    await expect(service.handleTxConfirmed({
      txId: 'tx-1', chain: 'ETHEREUM', txHash: '0xTX',
      fromAddress: null, toAddress: '0xEXT', assetSymbol: 'USDT',
      amount: '1000', direction: 'OUTBOUND',
      userId: null, institutionId: null, blockNumber: 1001,
      timestamp: new Date().toISOString(),
    })).resolves.not.toThrow();

    expect(publishSettled).not.toHaveBeenCalled();
  });
});
