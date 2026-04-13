import { Test, TestingModule } from '@nestjs/testing';
import { DepositService } from '../deposit.service';
import { LedgerClientService } from '../../common/ledger-client.service';
import { DepositRow, BlockchainTxDetectedPayload, BlockchainTxConfirmedPayload } from '../dto/deposit.dto';

function makeRow(overrides: Partial<DepositRow> = {}): DepositRow {
  return {
    id: 'dep-uuid-1', user_id: 'user-uuid-1', institution_id: null,
    chain: 'ETHEREUM', asset_symbol: 'USDT', amount: '1000.000000',
    from_address: '0xSENDER', to_address: '0xCASP_DEPOSIT',
    tx_hash: '0xabc', block_number: 1000000,
    deposit_address_id: 'addr-uuid-1', blockchain_tx_id: 'tx-uuid-1',
    confirmation_count: 12, required_confirmations: 12,
    status: 'CONFIRMED', failure_reason: null,
    ledger_idempotency_key: 'deposit:key-1',
    detected_at: new Date().toISOString(),
    confirmed_at: new Date().toISOString(),
    credited_at: null, failed_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeDetectedPayload(overrides: Partial<BlockchainTxDetectedPayload> = {}): BlockchainTxDetectedPayload {
  return {
    txId: 'tx-uuid-1', chain: 'ETHEREUM', txHash: '0xabc',
    fromAddress: '0xSENDER', toAddress: '0xCASP_DEPOSIT',
    assetSymbol: 'USDT', amount: '1000.000000',
    direction: 'INBOUND', userId: 'user-uuid-1', institutionId: null,
    depositAddressId: 'addr-uuid-1', blockNumber: 1000000,
    confirmationCount: 0, requiredConfirmations: 12,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function makeConfirmedPayload(overrides: Partial<BlockchainTxConfirmedPayload> = {}): BlockchainTxConfirmedPayload {
  return {
    txId: 'tx-uuid-1', chain: 'ETHEREUM', txHash: '0xabc',
    fromAddress: '0xSENDER', toAddress: '0xCASP_DEPOSIT',
    assetSymbol: 'USDT', amount: '1000.000000',
    direction: 'INBOUND', userId: 'user-uuid-1', institutionId: null,
    depositAddressId: 'addr-uuid-1', blockNumber: 1000001,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

describe('DepositService', () => {
  let service: DepositService;
  let mockDb: { query: jest.Mock };
  let mockLedger: { pendingDeposit: jest.Mock; confirmDeposit: jest.Mock };

  beforeEach(async () => {
    mockDb = { query: jest.fn() };
    mockLedger = {
      pendingDeposit: jest.fn().mockResolvedValue(undefined),
      confirmDeposit: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DepositService,
        { provide: 'DB_POOL', useValue: mockDb },
        { provide: LedgerClientService, useValue: mockLedger },
      ],
    }).compile();

    service = module.get<DepositService>(DepositService);
  });

  afterEach(() => jest.clearAllMocks());

  // ── 1. DETECTED → creates row + calls Ledger pendingDeposit ──────────────

  it('1. handleTxDetected creates deposit row and calls Ledger.pendingDeposit', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })   // findByTxHash → none
      .mockResolvedValueOnce({ rows: [] })   // INSERT
      .mockResolvedValueOnce({ rows: [] });  // UPDATE PENDING_CONFIRMATION

    await service.handleTxDetected(makeDetectedPayload());

    expect(mockLedger.pendingDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-uuid-1', assetSymbol: 'USDT' }),
    );
  });

  // ── 2. Duplicate DETECTED → idempotent, no double insert ─────────────────

  it('2. handleTxDetected is idempotent — skips if deposit already exists', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ status: 'PENDING_CONFIRMATION' })] });

    await service.handleTxDetected(makeDetectedPayload());

    expect(mockLedger.pendingDeposit).not.toHaveBeenCalled();
    expect(mockDb.query).toHaveBeenCalledTimes(1);
  });

  // ── 3. OUTBOUND tx → silently ignored ────────────────────────────────────

  it('3. handleTxDetected ignores OUTBOUND transactions', async () => {
    await service.handleTxDetected(makeDetectedPayload({ direction: 'OUTBOUND' }));
    expect(mockDb.query).not.toHaveBeenCalled();
    expect(mockLedger.pendingDeposit).not.toHaveBeenCalled();
  });

  // ── 4. Unknown userId → skip (unresolved address) ────────────────────────

  it('4. handleTxDetected skips tx with null userId (unresolved address)', async () => {
    await service.handleTxDetected(makeDetectedPayload({ userId: null }));
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  // ── 5. Ledger pendingDeposit failure → deposit marked FAILED ─────────────

  it('5. marks deposit FAILED when Ledger.pendingDeposit throws', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })  // findByTxHash
      .mockResolvedValueOnce({ rows: [] })  // INSERT
      .mockResolvedValueOnce({ rows: [] }); // UPDATE FAILED

    mockLedger.pendingDeposit.mockRejectedValueOnce(new Error('Ledger down'));

    await service.handleTxDetected(makeDetectedPayload());

    const updateCall = mockDb.query.mock.calls[2][0] as string;
    expect(updateCall).toContain('FAILED');
  });

  // ── 6. CONFIRMED → CREDITING → Ledger confirmDeposit → CREDITED ──────────

  it('6. handleTxConfirmed transitions CONFIRMED→CREDITING→CREDITED', async () => {
    const confirmedRow = makeRow({ status: 'CONFIRMED' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [confirmedRow] })  // findByTxHash
      .mockResolvedValueOnce({ rows: [] })               // UPDATE CONFIRMED
      .mockResolvedValueOnce({ rows: [] })               // UPDATE CREDITING
      .mockResolvedValueOnce({ rows: [] });              // UPDATE CREDITED

    const publishCredited = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishCredited);

    await service.handleTxConfirmed(makeConfirmedPayload());

    expect(mockLedger.confirmDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'deposit:key-1' }),
    );
    expect(publishCredited).toHaveBeenCalledWith(
      expect.objectContaining({ depositId: 'dep-uuid-1', userId: 'user-uuid-1' }),
    );
  });

  // ── 7. Double CONFIRMED event → idempotent, already terminal ─────────────

  it('7. handleTxConfirmed is idempotent — skips if deposit already CREDITED', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ status: 'CREDITED' })] });

    const publishCredited = jest.fn();
    service.setPublishCallbacks(publishCredited);

    await service.handleTxConfirmed(makeConfirmedPayload());

    expect(mockLedger.confirmDeposit).not.toHaveBeenCalled();
    expect(publishCredited).not.toHaveBeenCalled();
  });

  // ── 8. Confirmed but no deposit record → graceful skip ───────────────────

  it('8. handleTxConfirmed skips if no deposit record found (unknown address)', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    await service.handleTxConfirmed(makeConfirmedPayload({ txHash: '0xunknown' }));
    expect(mockLedger.confirmDeposit).not.toHaveBeenCalled();
  });

  // ── 9. Ledger confirmDeposit failure → stays CREDITING for retry ──────────

  it('9. stays in CREDITING when Ledger.confirmDeposit throws (safe for retry)', async () => {
    const row = makeRow({ status: 'CONFIRMED' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [] })  // UPDATE CONFIRMED
      .mockResolvedValueOnce({ rows: [] }); // UPDATE CREDITING

    mockLedger.confirmDeposit.mockRejectedValueOnce(new Error('Ledger timeout'));

    const publishCredited = jest.fn();
    service.setPublishCallbacks(publishCredited);

    // Should not throw — stays in CREDITING for next Kafka redelivery
    await expect(service.handleTxConfirmed(makeConfirmedPayload())).resolves.not.toThrow();
    expect(publishCredited).not.toHaveBeenCalled();
  });

  // ── 10. OUTBOUND CONFIRMED → ignored by deposit handler ──────────────────

  it('10. handleTxConfirmed ignores OUTBOUND transactions', async () => {
    await service.handleTxConfirmed(makeConfirmedPayload({ direction: 'OUTBOUND' }));
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  // ── 11. listDeposits queries correct user ─────────────────────────────────

  it('11. listDeposits returns deposits for the specified user', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow(), makeRow({ id: 'dep-2' })] });
    const results = await service.listDeposits('user-uuid-1');
    expect(results).toHaveLength(2);
    const sql: string = mockDb.query.mock.calls[0][0];
    expect(sql).toContain('user_id = $1');
  });

  // ── 12. PENDING_CONFIRMATION deposit → CONFIRMED triggers credit ──────────

  it('12. PENDING_CONFIRMATION deposit also proceeds to credit on handleTxConfirmed', async () => {
    const pendingRow = makeRow({ status: 'PENDING_CONFIRMATION' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [pendingRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const publishCredited = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishCredited);

    await service.handleTxConfirmed(makeConfirmedPayload());

    expect(mockLedger.confirmDeposit).toHaveBeenCalled();
  });
});
