import {
  Injectable,
  Logger,
  Inject,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { FireblocksClientService } from '../common/fireblocks-client.service';
import {
  DepositAddressRow,
  GetOrCreateAddressDto,
  ListAddressesDto,
  AddressOwnershipResult,
  CHAIN_ASSET_TO_FIREBLOCKS,
} from './dto/address.dto';

/**
 * AddressService — M7 Deposit Address Generation
 *
 * Core contract:
 *   getOrCreate(userId, chain, asset) → always returns the SAME address for
 *   the same (userId, chain, asset) triple. The PostgreSQL partial unique index
 *   ensures atomicity even under concurrent requests.
 *
 * Address generation flow:
 *   1. Check DB for existing ACTIVE address → return if found (idempotent).
 *   2. Determine Fireblocks asset ID from chain+asset pair.
 *   3. Call FireblocksClientService.generateAddress() → {address, tag, path}.
 *   4. INSERT into deposit_addresses with ON CONFLICT DO NOTHING (race guard).
 *   5. Return the canonical row (may be from step 1 or step 4).
 *
 * Race condition handling:
 *   Two concurrent requests for the same (userId, chain, asset) will both call
 *   Fireblocks. The second INSERT will hit the partial unique index and fail.
 *   We catch the conflict and re-fetch the winner's row.
 *
 * Vault account mapping (MVP):
 *   Vault account ID = FIREBLOCKS_DEFAULT_VAULT_ACCOUNT_ID env var.
 *   Production: map userId → vaultAccountId (stored in user profile or IAM).
 */
@Injectable()
export class AddressService {
  private readonly logger = new Logger(AddressService.name);
  private readonly defaultVaultAccountId: string;

  constructor(
    @Inject('DB_POOL') private readonly db: Pool,
    private readonly fireblocks: FireblocksClientService,
  ) {
    this.defaultVaultAccountId = process.env.FIREBLOCKS_DEFAULT_VAULT_ACCOUNT_ID ?? 'vault-0';
  }

  // ── Public API ────────────────────────────────────────────────────────────

  async getOrCreateAddress(
    dto: GetOrCreateAddressDto,
    userId: string,
    institutionId: string | null,
  ): Promise<DepositAddressRow> {
    // 1. Fast path: return existing active address
    const existing = await this.findActive(userId, dto.chain, dto.assetSymbol);
    if (existing) return existing;

    // 2. Validate chain + asset pair
    const fireblocksAssetId = CHAIN_ASSET_TO_FIREBLOCKS[`${dto.chain}:${dto.assetSymbol}`];
    if (!fireblocksAssetId) {
      throw new BadRequestException(
        `Unsupported chain+asset combination: ${dto.chain}/${dto.assetSymbol}`,
      );
    }

    // 3. Generate address via Fireblocks
    const vaultAccountId = await this.resolveVaultAccountId(userId);
    const fbResult = await this.fireblocks.generateAddress({
      vaultAccountId,
      fireblocksAssetId,
      description: `CASP deposit: user=${userId} chain=${dto.chain} asset=${dto.assetSymbol}`,
    });

    this.logger.log(
      `Generated address for userId=${userId} chain=${dto.chain} asset=${dto.assetSymbol}: ${fbResult.address}`,
    );

    // 4. Persist (ON CONFLICT DO NOTHING to handle races)
    try {
      const res = await this.db.query<DepositAddressRow>(
        `INSERT INTO deposit_addresses
           (user_id, institution_id, chain, asset_symbol, address, address_tag,
            fireblocks_vault_account_id, fireblocks_asset_id, derivation_path, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE')
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          userId,
          institutionId,
          dto.chain,
          dto.assetSymbol,
          fbResult.address,
          fbResult.tag ?? null,
          vaultAccountId,
          fireblocksAssetId,
          fbResult.derivationPath ?? null,
        ],
      );

      if (res.rows[0]) return res.rows[0];

      // Race: another request won — fetch the winner
      const winner = await this.findActive(userId, dto.chain, dto.assetSymbol);
      if (!winner) throw new Error('Concurrent address generation race — could not resolve winner');
      return winner;
    } catch (err) {
      // Re-fetch on unique violation (belt-and-suspenders)
      const fallback = await this.findActive(userId, dto.chain, dto.assetSymbol);
      if (fallback) return fallback;
      throw err;
    }
  }

  async listAddresses(
    userId: string,
    dto: ListAddressesDto,
  ): Promise<DepositAddressRow[]> {
    const conditions = ['user_id = $1', "status = 'ACTIVE'"];
    const params: unknown[] = [userId];

    if (dto.chain) {
      params.push(dto.chain);
      conditions.push(`chain = $${params.length}`);
    }
    if (dto.assetSymbol) {
      params.push(dto.assetSymbol);
      conditions.push(`asset_symbol = $${params.length}`);
    }

    const res = await this.db.query<DepositAddressRow>(
      `SELECT * FROM deposit_addresses WHERE ${conditions.join(' AND ')} ORDER BY chain, asset_symbol`,
      params,
    );
    return res.rows;
  }

  /**
   * Internal endpoint called by M8 Blockchain Monitor to resolve
   * who owns a given on-chain address.
   */
  async resolveAddressOwnership(
    address: string,
    chain: string,
  ): Promise<AddressOwnershipResult | null> {
    const res = await this.db.query<DepositAddressRow>(
      `SELECT * FROM deposit_addresses WHERE address = $1 AND chain = $2 LIMIT 1`,
      [address.toLowerCase(), chain],
    );
    const row = res.rows[0];
    if (!row) return null;

    return {
      userId: row.user_id,
      institutionId: row.institution_id,
      depositAddressId: row.id,
      chain: row.chain,
      assetSymbol: row.asset_symbol,
    };
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async findActive(
    userId: string,
    chain: string,
    assetSymbol: string,
  ): Promise<DepositAddressRow | null> {
    const res = await this.db.query<DepositAddressRow>(
      `SELECT * FROM deposit_addresses
       WHERE user_id = $1 AND chain = $2 AND asset_symbol = $3 AND status = 'ACTIVE'
       LIMIT 1`,
      [userId, chain, assetSymbol],
    );
    return res.rows[0] ?? null;
  }

  /**
   * MVP: all users share one vault account.
   * Production: look up per-user vault account from IAM or a user_vaults table.
   */
  private async resolveVaultAccountId(userId: string): Promise<string> {
    return this.defaultVaultAccountId;
  }
}
