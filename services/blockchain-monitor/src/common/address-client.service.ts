import { Injectable, Logger } from '@nestjs/common';

export interface AddressOwnershipResult {
  userId: string;
  institutionId: string | null;
  depositAddressId: string;
  chain: string;
  assetSymbol: string;
}

/**
 * AddressClientService — M8 → M7 HTTP client
 *
 * Calls M7 Deposit Address Service's internal endpoint to resolve
 * whether a given on-chain address belongs to a CASP user.
 *
 * Returns null if the address is unknown (external/LP address).
 * Fail-open: if M7 is unreachable, returns null (we log but don't crash the monitor).
 * This is intentionally fail-OPEN (vs fail-closed for IAM/Ledger) because:
 *   - Missing an address lookup means we skip crediting — we can replay later.
 *   - Crashing the monitor would stop ALL chain monitoring, which is worse.
 */
@Injectable()
export class AddressClientService {
  private readonly logger = new Logger(AddressClientService.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor() {
    this.baseUrl   = process.env.DEPOSIT_ADDRESS_BASE_URL ?? 'http://localhost:3007';
    this.apiKey    = process.env.MONITOR_TO_ADDRESS_API_KEY ?? '';
    this.timeoutMs = parseInt(process.env.ADDRESS_CLIENT_TIMEOUT_MS ?? '5000', 10);
  }

  async resolveAddress(address: string, chain: string): Promise<AddressOwnershipResult | null> {
    try {
      const url = `${this.baseUrl}/internal/address-lookup?address=${encodeURIComponent(address)}&chain=${encodeURIComponent(chain)}`;
      const res = await fetch(url, {
        headers: { 'X-Service-Key': this.apiKey },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 404) return null;
      if (!res.ok) {
        this.logger.warn(`Address lookup HTTP ${res.status} for ${address}@${chain}`);
        return null;
      }

      const data = await res.json() as AddressOwnershipResult | null;
      return data;
    } catch (err) {
      // Fail-open: log but return null so the monitor keeps running
      this.logger.error(`Address lookup failed for ${address}@${chain}: ${(err as Error).message}`);
      return null;
    }
  }
}
