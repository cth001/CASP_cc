import { IsUUID, IsNumberString, IsOptional, IsNumber, IsObject, Min, Max } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class IssueQuoteDto {
  @ApiProperty({ description: 'RFQ UUID this quote is responding to' })
  @IsUUID()
  rfqId: string;

  @ApiProperty({ description: 'Amount of base asset (e.g. 1 BTC)' })
  @IsNumberString()
  baseAmount: string;

  @ApiProperty({ description: 'Total quote currency amount (e.g. 65000 USDT)' })
  @IsNumberString()
  quoteAmount: string;

  @ApiPropertyOptional({ description: 'Markup in basis points (e.g. 15 = 0.15%)' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10000)
  markupBps?: number;

  @ApiPropertyOptional({ description: 'Fee in basis points (e.g. 10 = 0.10%)' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10000)
  feeBps?: number;

  @ApiPropertyOptional({ description: 'TTL in seconds (default: 60, max: 300)' })
  @IsOptional()
  @IsNumber()
  @Min(10)
  @Max(300)
  ttlSeconds?: number;

  @ApiProperty({
    description: 'LP market data snapshot at time of pricing',
    example: {
      lpId: 'lp-coinbase-prime',
      lpBid: '64980.00',
      lpAsk: '65020.00',
      lpSpread: '40.00',
      lpDataTimestamp: '2026-04-08T10:00:00Z',
      midPrice: '65000.00',
      rawPricingData: {},
    },
  })
  @IsObject()
  pricingSnapshot: {
    lpId: string;
    lpBid?: string;
    lpAsk?: string;
    lpSpread?: string;
    lpDataTimestamp: string;
    midPrice: string;
    rawPricingData: Record<string, unknown>;
  };
}

export class ReplaceQuoteDto extends IssueQuoteDto {
  @ApiProperty({ description: 'UUID of the quote being replaced' })
  @IsUUID()
  replacesQuoteId: string;
}
