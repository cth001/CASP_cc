import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as crypto from 'crypto';

export interface LedgerFreezeParams {
  accountId: string;       // userId (mapped to ledger account)
  assetId: string;         // asset symbol used as ID in MVP (prod: UUID from Asset Registry)
  amount: string;          // decimal string e.g. "1.500000000000000000"
  referenceId: string;     // orderId
  correlationId: string;   // correlationId for double-entry grouping
  idempotencyKey: string;  // unique per operation — prevents double-freeze
}

export interface LedgerSettleParams {
  sellAccountId: string;
  sellAssetId: string;
  sellAmount: string;
  buyAccountId: string;
  buyAssetId: string;
  buyAmount: string;
  referenceId: string;
  correlationId: string;
  idempotencyKey: string;
}

export interface LedgerReleaseParams {
  accountId: string;
  assetId: string;
  amount: string;
  referenceId: string;
  correlationId: string;
  idempotencyKey: string;
}

/**
 * LedgerClientService
 *
 * Service-to-service HTTP client for M10 Ledger Service.
 * Calls:
 *   POST {LEDGER_BASE_URL}/ops/freeze         — freeze funds before execution
 *   POST {LEDGER_BASE_URL}/ops/release-frozen — release on cancel/failure
 *   POST {LEDGER_BASE_URL}/ops/settle         — settle completed trade
 *
 * All calls are synchronous HTTP (fail-closed). A Ledger failure rolls the
 * OMS state back to allow retry — orders remain in FREEZING/SETTLING state
 * until success or manual intervention.
 *
 * MVP note: assetId uses the symbol string directly. Post-MVP: resolve symbol
 * → UUID via Asset Registry service before calling Ledger.
 */
@Injectable()
export class LedgerClientService {
  private readonly logger = new Logger(LedgerClientService.name);
  private readonly ledgerBaseUrl: string;
  private readonly serviceKey: string;

  constructor() {
    this.ledgerBaseUrl = process.env.LEDGER_BASE_URL ?? 'http://ledger-service:3010';
    this.serviceKey = process.env.OMS_TO_LEDGER_API_KEY ?? '';
  }

  async freeze(params: LedgerFreezeParams): Promise<void> {
    await this.post('/ops/freeze', params);
  }

  async releaseFrozen(params: LedgerReleaseParams): Promise<void> {
    await this.post('/ops/release-frozen', params);
  }

  async settle(params: LedgerSettleParams): Promise<void> {
    await this.post('/ops/settle', params);
  }

  private async post(path: string, body: unknown): Promise<void> {
    const url = `${this.ledgerBaseUrl}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Key': this.serviceKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
    } catch (err) {
      this.logger.error(`Ledger ${path} network error: ${(err as Error).message}`);
      throw new ServiceUnavailableException(`Ledger service unavailable: ${path}`);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.error(`Ledger ${path} returned HTTP ${res.status}: ${text}`);
      throw new ServiceUnavailableException(
        `Ledger operation failed (HTTP ${res.status}): ${path}`,
      );
    }
  }
}
