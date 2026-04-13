import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';

export interface FireblocksGenerateAddressParams {
  vaultAccountId: string;
  fireblocksAssetId: string;   // 'ETH', 'USDT_ERC20', 'BTC', 'USDT_TRC20', etc.
  description?: string;
}

export interface FireblocksAddressResult {
  address: string;
  legacyAddress?: string;       // BTC P2SH / bech32 alternative
  tag?: string;                 // XRP/XLM memo tag
  derivationPath?: string;
}

/**
 * FireblocksClientService — M7 Deposit Address Service
 *
 * Wraps the Fireblocks API for vault address generation.
 *
 * MVP mode (FIREBLOCKS_SIMULATE=true):
 *   Generates a deterministic address based on vaultAccountId + assetId.
 *   Uses SHA-256(vaultAccountId + assetId + secret) as the address seed.
 *   This lets us run full E2E without a real Fireblocks account.
 *
 * Production mode:
 *   POST https://api.fireblocks.io/v1/vault/accounts/{vaultAccountId}/{assetId}/addresses
 *   Requires FIREBLOCKS_API_KEY + FIREBLOCKS_API_SECRET_PATH (private key).
 *   Returns {address, legacyAddress, tag, derivationPath}.
 *
 * Vault model:
 *   - Each CASP user maps to a Fireblocks vault account.
 *   - Vault account ID stored in deposit_addresses.fireblocks_vault_account_id.
 *   - For MVP: one shared vault account, separate deposit address per user.
 *   - For production: one vault account per user (better isolation).
 */
@Injectable()
export class FireblocksClientService {
  private readonly logger = new Logger(FireblocksClientService.name);
  private readonly simulate: boolean;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor() {
    this.simulate  = process.env.FIREBLOCKS_SIMULATE !== 'false'; // default true (MVP)
    this.baseUrl   = process.env.FIREBLOCKS_BASE_URL ?? 'https://api.fireblocks.io';
    this.apiKey    = process.env.FIREBLOCKS_API_KEY ?? '';
    this.timeoutMs = parseInt(process.env.FIREBLOCKS_TIMEOUT_MS ?? '10000', 10);
  }

  /**
   * Generate or retrieve a deposit address for a vault account + asset.
   * Idempotent: calling twice returns the same address (Fireblocks guarantees this).
   */
  async generateAddress(params: FireblocksGenerateAddressParams): Promise<FireblocksAddressResult> {
    if (this.simulate) {
      return this.simulateAddress(params);
    }
    return this.callFireblocks(params);
  }

  // ── Simulated address generation (deterministic, no external call) ──────────

  private simulateAddress(params: FireblocksGenerateAddressParams): FireblocksAddressResult {
    const seed = `${params.vaultAccountId}:${params.fireblocksAssetId}:casp-mvp-seed`;
    const hash = createHash('sha256').update(seed).digest('hex');

    const asset = params.fireblocksAssetId.toUpperCase();

    if (asset === 'BTC') {
      // Bech32 P2WPKH address (starts with bc1q, 42 chars)
      return {
        address: `bc1q${hash.slice(0, 38)}`,
        legacyAddress: `1${hash.slice(0, 33)}`,
        derivationPath: "m/84'/0'/0'/0/0",
      };
    }

    if (asset.startsWith('USDT_TRC20') || asset === 'TRX') {
      // TRON address (starts with T, 34 chars, base58)
      return {
        address: `T${hash.slice(0, 33)}`,
        derivationPath: "m/195'/0'/0'/0/0",
      };
    }

    if (asset === 'XRP' || asset === 'XLM') {
      // Ripple/Stellar: shared address with memo tag
      return {
        address: `r${hash.slice(0, 33)}`,
        tag: String(parseInt(hash.slice(0, 8), 16) % 4294967295),
        derivationPath: "m/144'/0'/0'/0/0",
      };
    }

    // Default: EVM-compatible (0x..., 42 chars)
    return {
      address: `0x${hash.slice(0, 40)}`,
      derivationPath: "m/44'/60'/0'/0/0",
    };
  }

  // ── Production Fireblocks API call ──────────────────────────────────────────

  private async callFireblocks(params: FireblocksGenerateAddressParams): Promise<FireblocksAddressResult> {
    const url = `${this.baseUrl}/v1/vault/accounts/${params.vaultAccountId}/${params.fireblocksAssetId}/addresses`;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'X-API-Key': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ description: params.description ?? 'CASP deposit address' }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Fireblocks API ${res.status}: ${body}`);
      }

      const data = await res.json() as any;
      return {
        address: data.address,
        legacyAddress: data.legacyAddress,
        tag: data.tag,
        derivationPath: data.derivationPath,
      };
    } catch (err) {
      this.logger.error(`Fireblocks generateAddress failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Fireblocks address generation unavailable');
    }
  }
}
