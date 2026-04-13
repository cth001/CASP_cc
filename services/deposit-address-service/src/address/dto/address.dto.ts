import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsIn, IsOptional, IsUUID } from 'class-validator';

// ── Supported chains & assets ─────────────────────────────────────────────────
export const SUPPORTED_CHAINS = ['ETHEREUM', 'BITCOIN', 'TRON', 'POLYGON'] as const;
export const SUPPORTED_ASSETS = ['USDT', 'USDC', 'ETH', 'BTC', 'MATIC', 'TRX'] as const;

export type SupportedChain = typeof SUPPORTED_CHAINS[number];
export type SupportedAsset = typeof SUPPORTED_ASSETS[number];

// Chain → Fireblocks asset ID map (for MVP supported pairs)
export const CHAIN_ASSET_TO_FIREBLOCKS: Record<string, string> = {
  'ETHEREUM:USDT':  'USDT_ERC20',
  'ETHEREUM:USDC':  'USDC_ERC20',
  'ETHEREUM:ETH':   'ETH',
  'TRON:USDT':      'USDT_TRC20',
  'TRON:TRX':       'TRX',
  'BITCOIN:BTC':    'BTC',
  'POLYGON:USDT':   'USDT_POLYGON',
  'POLYGON:USDC':   'USDC_POLYGON',
  'POLYGON:MATIC':  'MATIC_POLYGON',
};

// ── DB row ────────────────────────────────────────────────────────────────────
export interface DepositAddressRow {
  id: string;
  user_id: string;
  institution_id: string | null;
  chain: string;
  asset_symbol: string;
  address: string;
  address_tag: string | null;
  address_format: string;
  fireblocks_vault_account_id: string | null;
  fireblocks_asset_id: string | null;
  derivation_path: string | null;
  status: 'ACTIVE' | 'DEPRECATED';
  created_at: string;
  updated_at: string;
}

// ── Request DTOs ──────────────────────────────────────────────────────────────
export class GetOrCreateAddressDto {
  @ApiProperty({ enum: SUPPORTED_CHAINS, example: 'ETHEREUM' })
  @IsIn(SUPPORTED_CHAINS)
  chain!: SupportedChain;

  @ApiProperty({ enum: SUPPORTED_ASSETS, example: 'USDT' })
  @IsIn(SUPPORTED_ASSETS)
  assetSymbol!: SupportedAsset;
}

export class ListAddressesDto {
  @ApiPropertyOptional({ enum: SUPPORTED_CHAINS })
  @IsOptional()
  @IsIn(SUPPORTED_CHAINS)
  chain?: SupportedChain;

  @ApiPropertyOptional({ enum: SUPPORTED_ASSETS })
  @IsOptional()
  @IsIn(SUPPORTED_ASSETS)
  assetSymbol?: SupportedAsset;
}

// ── Internal: address ownership lookup (called by M8) ────────────────────────
export interface AddressOwnershipResult {
  userId: string;
  institutionId: string | null;
  depositAddressId: string;
  chain: string;
  assetSymbol: string;
}
