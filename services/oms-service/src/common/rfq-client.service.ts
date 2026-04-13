import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

export interface QuoteSnapshot {
  id: string;
  rfq_id: string;
  status: string;
  base_asset_symbol: string;
  quote_asset_symbol: string;
  side: 'BUY' | 'SELL';
  base_amount: string;
  quote_amount: string;
  fee_amount: string;
  net_amount: string;
  user_id: string;
  institution_id: string | null;
  expires_at: string;
}

/**
 * RfqClientService
 *
 * Service-to-service HTTP client for M12 RFQ & Quote Service.
 * Used by OMS to fetch quote details when processing AUTHORIZATION_CONFIRMED,
 * so the order record can store an immutable copy of the trade specification.
 *
 * Endpoint: GET {RFQ_BASE_URL}/quotes/:id
 * Auth: X-Service-Key header
 */
@Injectable()
export class RfqClientService {
  private readonly logger = new Logger(RfqClientService.name);
  private readonly rfqBaseUrl: string;
  private readonly serviceKey: string;

  constructor() {
    this.rfqBaseUrl = process.env.RFQ_BASE_URL ?? 'http://rfq-service:3012';
    this.serviceKey = process.env.OMS_TO_RFQ_API_KEY ?? '';
  }

  async getQuote(quoteId: string): Promise<QuoteSnapshot> {
    const url = `${this.rfqBaseUrl}/quotes/${quoteId}`;
    let res: Response;

    try {
      res = await fetch(url, {
        headers: { 'X-Service-Key': this.serviceKey },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      this.logger.error(`RFQ getQuote network error: ${(err as Error).message}`);
      throw new ServiceUnavailableException('RFQ service unavailable');
    }

    if (res.status === 404) {
      throw new NotFoundException(`Quote ${quoteId} not found in RFQ service`);
    }
    if (!res.ok) {
      throw new ServiceUnavailableException(`RFQ service returned HTTP ${res.status}`);
    }

    return res.json() as Promise<QuoteSnapshot>;
  }
}
