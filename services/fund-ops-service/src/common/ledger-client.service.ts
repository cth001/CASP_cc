import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export interface LedgerPendingDepositParams {
  idempotencyKey: string;
  userId: string;
  assetSymbol: string;
  amount: string;
  txHash: string;
  chain: string;
}

export interface LedgerConfirmDepositParams {
  idempotencyKey: string;
  userId: string;
  assetSymbol: string;
  amount: string;
}

export interface LedgerFreezeParams {
  idempotencyKey: string;
  userId: string;
  assetSymbol: string;
  amount: string;
}

export interface LedgerDebitParams {
  idempotencyKey: string;
  userId: string;
  assetSymbol: string;
  amount: string;
  txHash: string;
}

/**
 * LedgerClientService — M9 → M10 HTTP client
 *
 * Wraps M10 Ledger Service operations needed for fund movements:
 *   - pendingDeposit(): creates pending_deposit entry (DETECTED phase)
 *   - confirmDeposit(): moves pending_deposit → available (CREDITING phase)
 *   - freeze(): locks available → frozen (withdrawal pre-broadcast)
 *   - debitFrozen(): settle frozen funds out (withdrawal post-confirm)
 *   - releaseFrozen(): return frozen funds to available (withdrawal failure/cancel)
 *
 * All calls are fail-closed: any error throws ServiceUnavailableException.
 * DB state (CREDITING/SETTLING) is written BEFORE the HTTP call so that
 * a crash during the call can be safely retried.
 */
@Injectable()
export class LedgerClientService {
  private readonly logger = new Logger(LedgerClientService.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor() {
    this.baseUrl   = process.env.LEDGER_BASE_URL ?? 'http://localhost:3010';
    this.apiKey    = process.env.FUND_OPS_TO_LEDGER_API_KEY ?? '';
    this.timeoutMs = parseInt(process.env.LEDGER_TIMEOUT_MS ?? '8000', 10);
  }

  async pendingDeposit(params: LedgerPendingDepositParams): Promise<void> {
    await this.post('/ops/pending-deposit', params);
  }

  async confirmDeposit(params: LedgerConfirmDepositParams): Promise<void> {
    await this.post('/ops/confirm-deposit', params);
  }

  async freeze(params: LedgerFreezeParams): Promise<void> {
    await this.post('/ops/freeze', params);
  }

  async releaseFrozen(params: LedgerFreezeParams): Promise<void> {
    await this.post('/ops/release-frozen', params);
  }

  async debitFrozen(params: LedgerDebitParams): Promise<void> {
    await this.post('/ops/debit-frozen', params);
  }

  private async post(path: string, body: unknown): Promise<void> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Key': this.apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Ledger ${path} HTTP ${res.status}: ${text}`);
      }
    } catch (err) {
      this.logger.error(`Ledger call ${path} failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException(`Ledger service unavailable: ${(err as Error).message}`);
    }
  }
}
