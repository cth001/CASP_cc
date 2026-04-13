import { Test, TestingModule } from '@nestjs/testing';
import { MonitorService } from '../monitor.service';
import { AddressClientService } from '../../common/address-client.service';
import { DetectedTxRow, ChainConfigRow, SimulatedChainTx } from '../dto/monitor.dto';

const ETH_CONFIG: ChainConfigRow = {
  chain: 'ETHEREUM', required_confirmations: 12, polling_interval_ms: 15000,
  is_active: true, rpc_url: null, native_asset_symbol: 'ETH', decimals: 18,
};

function makeTx(overrides: Partial<SimulatedChainTx> = {}): SimulatedChainTx {
  return {
    chain: 'ETHEREUM',
    txHash: `0x${Math.random().toString(16).slice(2).padEnd(64, '0')}`,
    fromAddress: '0xSENDER',
    toAddress: '0xRECEIVER',
    assetSymbol: 'USDT',
    amount: '1000.000000',
    blockNumber: 1000000,
    confirmationCount: 0,
    direction: 'INBOUND',
    ...overrides,
  };
}

function makeRow(overrides: Partial<DetectedTxRow> = {}): DetectedTxRow {
  return {
    id: 'tx-uuid-1',
    chain: 'ETHEREUM',
    tx_hash: '0xabc',
    block_number: 1000000,
    block_hash: null,
    from_address: '0xSENDER',
    to_address: '0xRECEIVER',
    asset_symbol: 'USDT',
    asset_contract: null,
    amount: '1000.000000',
    raw_amount: null,
    confirmation_count: 0,
    required_confirmations: 12,
    direction: 'INBOUND',
    status: 'DETECTED',
    user_id: 'user-uuid-1',
    institution_id: null,
    deposit_address_id: 'addr-uuid-1',
    detected_at: new Date().toISOString(),
    confirmed_at: null,
    orphaned_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('MonitorService', () => {
  let service: MonitorService;
  let mockDb: { query: jest.Mock };
  let mockAddressClient: { resolveAddress: jest.Mock };

  beforeEach(async () => {
    mockDb = { query: jest.fn() };
    mockAddressClient = {
      resolveAddress: jest.fn().mockResolvedValue({
        userId: 'user-uuid-1', institutionId: null,
        depositAddressId: 'addr-uuid-1', chain: 'ETHEREUM', assetSymbol: 'USDT',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MonitorService,
        { provide: 'DB_POOL', useValue: mockDb },
        { provide: AddressClientService, useValue: mockAddressClient },
      ],
    }).compile();

    service = module.get<MonitorService>(MonitorService);

    // Seed chain config directly (bypass DB in tests)
    (service as any).chainConfigs.set('ETHEREUM', ETH_CONFIG);
    (service as any).chainConfigs.set('TRON', {
      ...ETH_CONFIG, chain: 'TRON', required_confirmations: 20, polling_interval_ms: 3000,
    });
  });

  afterEach(() => jest.clearAllMocks());

  // ── 1. Ingest new tx → INSERT + publish DETECTED ──────────────────────────

  it('1. ingestTransaction creates row and publishes BLOCKCHAIN_TX_DETECTED', async () => {
    const tx = makeTx();
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })            // findByTxHash → not found
      .mockResolvedValueOnce({ rows: [makeRow()] }); // INSERT RETURNING

    const publishDetected = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishDetected, jest.fn());

    const result = await service.ingestTransaction(tx);

    expect(result).not.toBeNull();
    expect(publishDetected).toHaveBeenCalledWith(
      expect.objectContaining({ txHash: tx.txHash, userId: 'user-uuid-1' }),
    );
  });

  // ── 2. Duplicate tx → returns existing row, no re-insert ─────────────────

  it('2. ingestTransaction is idempotent — returns existing row without re-inserting', async () => {
    const tx = makeTx({ txHash: '0xDUPLICATE' });
    const existing = makeRow({ tx_hash: '0xDUPLICATE', status: 'CONFIRMING' });
    mockDb.query.mockResolvedValueOnce({ rows: [existing] }); // findByTxHash → found

    const publishDetected = jest.fn();
    service.setPublishCallbacks(publishDetected, jest.fn());

    const result = await service.ingestTransaction(tx);

    expect(result?.status).toBe('CONFIRMING');
    expect(publishDetected).not.toHaveBeenCalled();
    expect(mockDb.query).toHaveBeenCalledTimes(1);
  });

  // ── 3. Unknown chain → returns null ──────────────────────────────────────

  it('3. ingestTransaction returns null for unknown/inactive chain', async () => {
    const tx = makeTx({ chain: 'UNKNOWNCHAIN' });
    const result = await service.ingestTransaction(tx);
    expect(result).toBeNull();
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  // ── 4. Address ownership resolved and stored ──────────────────────────────

  it('4. resolves address ownership via AddressClient on ingest', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow()] });

    const tx = makeTx({ toAddress: '0xCASP_DEPOSIT_ADDR' });
    await service.ingestTransaction(tx);

    expect(mockAddressClient.resolveAddress).toHaveBeenCalledWith('0xCASP_DEPOSIT_ADDR', 'ETHEREUM');
  });

  // ── 5. Unknown address → ownership null but ingest still succeeds ─────────

  it('5. ingests tx with null ownership when address unknown (fail-open)', async () => {
    mockAddressClient.resolveAddress.mockResolvedValueOnce(null);
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ user_id: null, deposit_address_id: null })] });

    const tx = makeTx({ toAddress: '0xEXTERNAL' });
    const result = await service.ingestTransaction(tx);
    expect(result).not.toBeNull();
  });

  // ── 6. AddressClient failure → fail-open, ingest continues ───────────────

  it('6. address client failure is fail-open — ingest proceeds with null ownership', async () => {
    mockAddressClient.resolveAddress.mockRejectedValueOnce(new Error('M7 unreachable'));
    // AddressClientService itself catches the error and returns null, so MonitorService gets null
    mockAddressClient.resolveAddress.mockResolvedValueOnce(null);

    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ user_id: null })] });

    const tx = makeTx();
    const result = await service.ingestTransaction(tx);
    expect(result).not.toBeNull();
  });

  // ── 7. updateConfirmations increments count ────────────────────────────────

  it('7. updateConfirmations increments confirmation_count for active txs', async () => {
    const activeRow = makeRow({ confirmation_count: 5, status: 'CONFIRMING' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [activeRow] })  // SELECT active
      .mockResolvedValueOnce({ rows: [] });            // UPDATE

    const publishConfirmed = jest.fn();
    service.setPublishCallbacks(jest.fn(), publishConfirmed);

    await service.updateConfirmations('ETHEREUM');

    expect(mockDb.query).toHaveBeenCalledTimes(2);
    expect(publishConfirmed).not.toHaveBeenCalled(); // 6/12 — not yet confirmed
  });

  // ── 8. updateConfirmations: reaches threshold → CONFIRMED + event ─────────

  it('8. updateConfirmations publishes BLOCKCHAIN_TX_CONFIRMED when threshold reached', async () => {
    const activeRow = makeRow({ confirmation_count: 11, status: 'CONFIRMING' }); // one away
    mockDb.query
      .mockResolvedValueOnce({ rows: [activeRow] })
      .mockResolvedValueOnce({ rows: [] }); // UPDATE

    const publishConfirmed = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(jest.fn(), publishConfirmed);

    await service.updateConfirmations('ETHEREUM');

    expect(publishConfirmed).toHaveBeenCalledWith(
      expect.objectContaining({ txHash: activeRow.tx_hash, chain: 'ETHEREUM' }),
    );
  });

  // ── 9. tx already confirmed on ingest → both DETECTED + CONFIRMED fire ────

  it('9. ingest of already-confirmed tx fires both DETECTED and CONFIRMED events', async () => {
    const confirmedTx = makeTx({ confirmationCount: 15 }); // > ETH required (12)
    const confirmedRow = makeRow({ status: 'CONFIRMED', confirmation_count: 15 });

    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [confirmedRow] });

    const publishDetected = jest.fn().mockResolvedValue(undefined);
    const publishConfirmed = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishDetected, publishConfirmed);

    await service.ingestTransaction(confirmedTx);

    expect(publishDetected).toHaveBeenCalledTimes(1);
    expect(publishConfirmed).toHaveBeenCalledTimes(1);
  });

  // ── 10. loadChainConfigs reads from DB ────────────────────────────────────

  it('10. loadChainConfigs reads chain_configs from DB and populates map', async () => {
    mockDb.query.mockResolvedValueOnce({
      rows: [
        { chain: 'ETHEREUM', required_confirmations: 12, polling_interval_ms: 15000,
          is_active: true, rpc_url: null, native_asset_symbol: 'ETH', decimals: 18 },
      ],
    });

    (service as any).chainConfigs.clear();
    await service.loadChainConfigs();
    expect(service.getChainConfigs()).toHaveLength(1);
    expect(service.getChainConfigs()[0].chain).toBe('ETHEREUM');
  });

  // ── 11. getActiveTransactions returns only DETECTED/CONFIRMING ─────────────

  it('11. getActiveTransactions filters to DETECTED and CONFIRMING status only', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow({ status: 'CONFIRMING' })] });
    const rows = await service.getActiveTransactions('ETHEREUM');
    expect(rows).toHaveLength(1);
    const sql: string = mockDb.query.mock.calls[0][0];
    expect(sql).toContain("IN ('DETECTED','CONFIRMING')");
  });

  // ── 12. OUTBOUND tx ingest (withdrawal confirmation tracking) ────────────

  it('12. ingests OUTBOUND tx for withdrawal confirmation tracking', async () => {
    const tx = makeTx({ direction: 'OUTBOUND', toAddress: '0xEXTERNAL_LP' });
    mockAddressClient.resolveAddress.mockResolvedValueOnce(null); // external address
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ direction: 'OUTBOUND', user_id: null })] });

    const publishDetected = jest.fn().mockResolvedValue(undefined);
    service.setPublishCallbacks(publishDetected, jest.fn());

    const result = await service.ingestTransaction(tx);
    expect(result?.direction).toBe('OUTBOUND');
    expect(publishDetected).toHaveBeenCalled();
  });

  // ── 13. updateConfirmations with no active txs → no DB writes ────────────

  it('13. updateConfirmations is a no-op when no active txs exist', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] }); // empty SELECT

    await service.updateConfirmations('ETHEREUM');

    expect(mockDb.query).toHaveBeenCalledTimes(1); // only SELECT, no UPDATE
  });

  // ── 14. updateConfirmations with unknown chain → exits early ─────────────

  it('14. updateConfirmations returns immediately for unknown chain', async () => {
    await service.updateConfirmations('UNKNOWNCHAIN');
    expect(mockDb.query).not.toHaveBeenCalled();
  });
});
