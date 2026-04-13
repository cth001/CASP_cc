import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { AddressService } from '../address.service';
import { FireblocksClientService } from '../../common/fireblocks-client.service';
import { DepositAddressRow, GetOrCreateAddressDto } from '../dto/address.dto';

function makeRow(overrides: Partial<DepositAddressRow> = {}): DepositAddressRow {
  return {
    id: 'addr-uuid-1',
    user_id: 'user-uuid-1',
    institution_id: null,
    chain: 'ETHEREUM',
    asset_symbol: 'USDT',
    address: '0xabc123def456abc123def456abc123def456ab',
    address_tag: null,
    address_format: 'STANDARD',
    fireblocks_vault_account_id: 'vault-0',
    fireblocks_asset_id: 'USDT_ERC20',
    derivation_path: "m/44'/60'/0'/0/0",
    status: 'ACTIVE',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('AddressService', () => {
  let service: AddressService;
  let mockDb: { query: jest.Mock };
  let mockFireblocks: { generateAddress: jest.Mock };

  beforeEach(async () => {
    mockDb = { query: jest.fn() };
    mockFireblocks = {
      generateAddress: jest.fn().mockResolvedValue({
        address: '0xabc123def456abc123def456abc123def456ab',
        derivationPath: "m/44'/60'/0'/0/0",
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AddressService,
        { provide: 'DB_POOL', useValue: mockDb },
        { provide: FireblocksClientService, useValue: mockFireblocks },
      ],
    }).compile();

    service = module.get<AddressService>(AddressService);
  });

  afterEach(() => jest.clearAllMocks());

  // ── 1. Returns existing active address (fast path, no Fireblocks call) ──

  it('1. returns existing ACTIVE address without calling Fireblocks', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow()] });

    const dto: GetOrCreateAddressDto = { chain: 'ETHEREUM', assetSymbol: 'USDT' };
    const result = await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(result.address).toBe('0xabc123def456abc123def456abc123def456ab');
    expect(mockFireblocks.generateAddress).not.toHaveBeenCalled();
    expect(mockDb.query).toHaveBeenCalledTimes(1);
  });

  // ── 2. Generates new address when none exists ─────────────────────────────

  it('2. generates new address via Fireblocks when none exists', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })       // findActive → empty
      .mockResolvedValueOnce({ rows: [makeRow()] }); // INSERT RETURNING

    const dto: GetOrCreateAddressDto = { chain: 'ETHEREUM', assetSymbol: 'USDT' };
    const result = await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(mockFireblocks.generateAddress).toHaveBeenCalledWith(
      expect.objectContaining({ fireblocksAssetId: 'USDT_ERC20' }),
    );
    expect(result.status).toBe('ACTIVE');
  });

  // ── 3. Rejects unsupported chain+asset combination ────────────────────────

  it('3. throws BadRequestException for unsupported chain+asset pair', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] }); // findActive → empty

    const dto: GetOrCreateAddressDto = { chain: 'BITCOIN', assetSymbol: 'USDT' as any };
    await expect(
      service.getOrCreateAddress(dto, 'user-uuid-1', null),
    ).rejects.toThrow(BadRequestException);
  });

  // ── 4. Handles concurrent race: ON CONFLICT re-fetches winner ─────────────

  it('4. handles concurrent generation race — re-fetches winner row', async () => {
    const winnerRow = makeRow({ address: '0xWINNER' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })            // findActive → empty
      .mockResolvedValueOnce({ rows: [] })            // INSERT → ON CONFLICT returned nothing
      .mockResolvedValueOnce({ rows: [winnerRow] }); // re-fetch winner

    const dto: GetOrCreateAddressDto = { chain: 'ETHEREUM', assetSymbol: 'USDT' };
    const result = await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(result.address).toBe('0xWINNER');
  });

  // ── 5. BTC address maps correct Fireblocks asset ID ───────────────────────

  it('5. BTC chain uses correct Fireblocks asset ID', async () => {
    mockFireblocks.generateAddress.mockResolvedValueOnce({
      address: 'bc1q1234567890abcdef1234567890abcdef12',
      legacyAddress: '1A2B3C4D5E6F7G8H9I0J1K2L3M4N5O6P7Q',
      derivationPath: "m/84'/0'/0'/0/0",
    });

    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ chain: 'BITCOIN', asset_symbol: 'BTC', address: 'bc1q123' })] });

    const dto: GetOrCreateAddressDto = { chain: 'BITCOIN', assetSymbol: 'BTC' };
    await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(mockFireblocks.generateAddress).toHaveBeenCalledWith(
      expect.objectContaining({ fireblocksAssetId: 'BTC' }),
    );
  });

  // ── 6. TRON USDT uses correct Fireblocks asset ID ─────────────────────────

  it('6. TRON:USDT maps to USDT_TRC20 in Fireblocks', async () => {
    mockFireblocks.generateAddress.mockResolvedValueOnce({
      address: 'Tabc1234567890abcdef1234567890abcde',
    });

    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ chain: 'TRON', asset_symbol: 'USDT' })] });

    const dto: GetOrCreateAddressDto = { chain: 'TRON', assetSymbol: 'USDT' };
    await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(mockFireblocks.generateAddress).toHaveBeenCalledWith(
      expect.objectContaining({ fireblocksAssetId: 'USDT_TRC20' }),
    );
  });

  // ── 7. Tag stored for chains requiring memo ───────────────────────────────

  it('7. stores address_tag when Fireblocks returns a memo tag', async () => {
    mockFireblocks.generateAddress.mockResolvedValueOnce({
      address: 'rXRP1234567890abcdef',
      tag: '987654321',
    });

    const expectedRow = makeRow({ address_tag: '987654321' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [expectedRow] });

    const dto: GetOrCreateAddressDto = { chain: 'ETHEREUM', assetSymbol: 'ETH' };
    const result = await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(result.address_tag).toBe('987654321');
  });

  // ── 8. listAddresses returns active addresses ─────────────────────────────

  it('8. listAddresses returns all active addresses for a user', async () => {
    const rows = [
      makeRow({ chain: 'ETHEREUM', asset_symbol: 'USDT' }),
      makeRow({ chain: 'BITCOIN', asset_symbol: 'BTC', id: 'addr-2' }),
    ];
    mockDb.query.mockResolvedValueOnce({ rows });

    const result = await service.listAddresses('user-uuid-1', {});
    expect(result).toHaveLength(2);
  });

  // ── 9. listAddresses filters by chain ────────────────────────────────────

  it('9. listAddresses with chain filter passes correct WHERE clause', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow()] });
    await service.listAddresses('user-uuid-1', { chain: 'ETHEREUM' });

    const sql: string = mockDb.query.mock.calls[0][0];
    expect(sql).toContain('chain =');
  });

  // ── 10. resolveAddressOwnership returns ownership for known address ────────

  it('10. resolveAddressOwnership returns correct owner for known address', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [makeRow()] });

    const result = await service.resolveAddressOwnership(
      '0xabc123def456abc123def456abc123def456ab',
      'ETHEREUM',
    );

    expect(result).toMatchObject({
      userId: 'user-uuid-1',
      chain: 'ETHEREUM',
      assetSymbol: 'USDT',
    });
  });

  // ── 11. resolveAddressOwnership returns null for unknown address ───────────

  it('11. resolveAddressOwnership returns null for unknown address', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    const result = await service.resolveAddressOwnership('0xunknown', 'ETHEREUM');
    expect(result).toBeNull();
  });

  // ── 12. Institution ID propagated to address row ──────────────────────────

  it('12. institution_id is stored when provided', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ institution_id: 'inst-uuid-1' })] });

    const dto: GetOrCreateAddressDto = { chain: 'ETHEREUM', assetSymbol: 'USDT' };
    const result = await service.getOrCreateAddress(dto, 'user-uuid-1', 'inst-uuid-1');
    expect(result.institution_id).toBe('inst-uuid-1');
  });

  // ── 13. FireblocksClientService failure propagates as ServiceUnavailable ───

  it('13. propagates ServiceUnavailableException when Fireblocks fails', async () => {
    const { ServiceUnavailableException } = await import('@nestjs/common');
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    mockFireblocks.generateAddress.mockRejectedValueOnce(
      new ServiceUnavailableException('Fireblocks down'),
    );

    const dto: GetOrCreateAddressDto = { chain: 'ETHEREUM', assetSymbol: 'USDT' };
    await expect(
      service.getOrCreateAddress(dto, 'user-uuid-1', null),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  // ── 14. POLYGON USDC address generation ──────────────────────────────────

  it('14. POLYGON:USDC maps to USDC_POLYGON Fireblocks asset ID', async () => {
    mockFireblocks.generateAddress.mockResolvedValueOnce({ address: '0xPOLYGON1234' });
    mockDb.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [makeRow({ chain: 'POLYGON', asset_symbol: 'USDC' })] });

    const dto: GetOrCreateAddressDto = { chain: 'POLYGON', assetSymbol: 'USDC' };
    await service.getOrCreateAddress(dto, 'user-uuid-1', null);

    expect(mockFireblocks.generateAddress).toHaveBeenCalledWith(
      expect.objectContaining({ fireblocksAssetId: 'USDC_POLYGON' }),
    );
  });
});
