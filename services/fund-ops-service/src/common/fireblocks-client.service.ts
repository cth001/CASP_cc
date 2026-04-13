import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';

export interface FireblocksBroadcastParams {
  withdrawalId: string;
  userId: string;
  chain: string;
  assetSymbol: string;
  toAddress: string;
  amount: string;
  addressTag?: string;
}

export interface FireblocksBroadcastResult {
  fireblocksTransactionId: string;
  txHash: string | null; // may be null while tx is pending in Fireblocks
}

/**
 * FireblocksClientService (Fund Ops) — M9 → Fireblocks
 *
 * Used for broadcasting withdrawal transactions to the blockchain.
 *
 * MVP simulation:
 *   Returns deterministic txHash based on withdrawalId.
 *   Real implementation would call Fireblocks Transaction API.
 */
@Injectable()
export class FireblocksClientService {
  private readonly logger = new Logger(FireblocksClientService.name);
  private readonly simulate: boolean;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor() {
    this.simulate  = process.env.FIREBLOCKS_SIMULATE !== 'false';
    this.baseUrl   = process.env.FIREBLOCKS_BASE_URL ?? 'https://api.fireblocks.io';
    this.apiKey    = process.env.FIREBLOCKS_API_KEY ?? '';
    this.timeoutMs = parseInt(process.env.FIREBLOCKS_TIMEOUT_MS ?? '15000', 10);
  }

  async broadcastWithdrawal(params: FireblocksBroadcastParams): Promise<FireblocksBroadcastResult> {
    if (this.simulate) {
      const seed = `withdraw:${params.withdrawalId}:${params.chain}`;
      const hash = createHash('sha256').update(seed).digest('hex');
      const fireblocksTransactionId = `FB-${hash.slice(0, 16).toUpperCase()}`;
      const txHash = params.chain === 'BITCOIN'
        ? hash.slice(0, 64)
        : `0x${hash.slice(0, 64)}`;

      this.logger.log(`[SIM] Broadcast withdrawal ${params.withdrawalId} → txHash=${txHash}`);
      return { fireblocksTransactionId, txHash };
    }

    return this.callFireblocks(params);
  }

  private async callFireblocks(params: FireblocksBroadcastParams): Promise<FireblocksBroadcastResult> {
    const url = `${this.baseUrl}/v1/transactions`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'X-API-Key': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          assetId: params.assetSymbol,
          amount: params.amount,
          source: { type: 'VAULT_ACCOUNT', id: '0' },
          destination: { type: 'ONE_TIME_ADDRESS', oneTimeAddress: { address: params.toAddress, tag: params.addressTag } },
          note: `CASP withdrawal ${params.withdrawalId}`,
          externalTxId: params.withdrawalId,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Fireblocks broadcast HTTP ${res.status}: ${body}`);
      }

      const data = await res.json() as any;
      return { fireblocksTransactionId: data.id, txHash: data.txHash ?? null };
    } catch (err) {
      this.logger.error(`Fireblocks broadcast failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Fireblocks withdrawal broadcast unavailable');
    }
  }
}
