import {
  Controller,
  Post,
  Get,
  Delete,
  Param,
  Body,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiSecurity,
} from '@nestjs/swagger';
import { QuoteService } from './quote.service';
import { IssueQuoteDto, ReplaceQuoteDto } from './dto/quote.dto';
import { AuthGuard } from '../common/guards/auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

interface AuthUser {
  sub?: string;
  isServiceCall?: boolean;
}

@ApiTags('quotes')
@ApiBearerAuth()
@ApiSecurity('x-service-key')
@UseGuards(AuthGuard)
@Controller('quotes')
export class QuoteController {
  constructor(private readonly quoteService: QuoteService) {}

  // ─── POST /quotes ─────────────────────────────────────────────

  @Post()
  @ApiOperation({
    summary: 'Issue a quote for an RFQ',
    description:
      'Trader issues a priced quote for an ASSIGNED RFQ. Creates an immutable pricing snapshot ' +
      'and transitions the RFQ to QUOTED. Quote TTL starts immediately.',
  })
  @ApiResponse({ status: 201, description: 'Quote issued successfully' })
  @ApiResponse({ status: 400, description: 'RFQ not in ASSIGNED state or invalid pricing data' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  issueQuote(
    @Body() dto: IssueQuoteDto,
    @CurrentUser() user: AuthUser,
  ) {
    const traderId = user.sub ?? 'system';
    return this.quoteService.issueQuote(dto, traderId);
  }

  // ─── GET /quotes/:id ──────────────────────────────────────────

  @Get(':id')
  @ApiOperation({ summary: 'Get a quote by ID' })
  @ApiResponse({ status: 200, description: 'Quote details with pricing snapshot' })
  @ApiResponse({ status: 404, description: 'Quote not found' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.quoteService.findById(id);
  }

  // ─── GET /quotes/rfq/:rfqId ───────────────────────────────────

  @Get('rfq/:rfqId')
  @ApiOperation({
    summary: 'List all quotes for an RFQ',
    description: 'Returns all quote versions for the given RFQ, ordered by version descending.',
  })
  @ApiResponse({ status: 200, description: 'List of quotes' })
  listByRfq(@Param('rfqId', ParseUUIDPipe) rfqId: string) {
    return this.quoteService.findByRfqId(rfqId);
  }

  // ─── GET /quotes/:id/snapshot ─────────────────────────────────

  @Get(':id/snapshot')
  @ApiOperation({
    summary: 'Get the immutable pricing snapshot for a quote',
    description:
      'Returns the LP market data captured at quote issuance time. This record is immutable ' +
      'and never updated — it exists for compliance and audit purposes.',
  })
  @ApiResponse({ status: 200, description: 'Pricing snapshot' })
  @ApiResponse({ status: 404, description: 'Snapshot not found' })
  getSnapshot(@Param('id', ParseUUIDPipe) id: string) {
    return this.quoteService.getPricingSnapshot(id);
  }

  // ─── POST /quotes/:id/view ────────────────────────────────────

  @Post(':id/view')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Mark a quote as viewed by the customer',
    description:
      'Transitions quote from ISSUED → VIEWED. Must be called by the customer who owns ' +
      'the originating RFQ. Idempotent if already VIEWED.',
  })
  @ApiResponse({ status: 200, description: 'Quote marked as viewed' })
  @ApiResponse({ status: 400, description: 'Quote not in ISSUED state' })
  viewQuote(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    const userId = user.sub ?? '';
    return this.quoteService.viewQuote(id, userId);
  }

  // ─── POST /quotes/:id/consume ─────────────────────────────────

  @Post(':id/consume')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Consume a quote (internal service use)',
    description:
      'Called by M13 Trade Authorization Service via X-Service-Key when a trade is authorized. ' +
      'Transitions ISSUED/VIEWED → CONSUMED and removes the quote from the TTL sorted set.',
  })
  @ApiResponse({ status: 200, description: 'Quote consumed' })
  @ApiResponse({ status: 400, description: 'Quote not in consumable state' })
  @ApiResponse({ status: 409, description: 'Concurrent state change conflict' })
  consumeQuote(@Param('id', ParseUUIDPipe) id: string) {
    return this.quoteService.consumeQuote(id);
  }

  // ─── POST /quotes/:id/replace ─────────────────────────────────

  @Post(':id/replace')
  @ApiOperation({
    summary: 'Re-price / replace an existing live quote',
    description:
      'Issues a new version of the quote at updated pricing. The old quote is marked REPLACED ' +
      'with a forward pointer to the new quote. Both transitions are atomic. Version number ' +
      'increments. The `:id` param must match `replacesQuoteId` in the body.',
  })
  @ApiResponse({ status: 201, description: 'New quote version issued' })
  @ApiResponse({ status: 400, description: 'Original quote not replaceable or RFQ mismatch' })
  replaceQuote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceQuoteDto,
    @CurrentUser() user: AuthUser,
  ) {
    if (dto.replacesQuoteId !== id) {
      // Belt-and-braces: body must agree with URL param
      throw new Error('replacesQuoteId in body must match URL :id param');
    }
    const traderId = user.sub ?? 'system';
    return this.quoteService.replaceQuote(dto, traderId);
  }

  // ─── DELETE /quotes/:id ───────────────────────────────────────

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Invalidate a live quote',
    description:
      'Manually invalidates an ISSUED or VIEWED quote. Publishes QUOTE_EXPIRED event. ' +
      'Used by traders or risk engine to pull a quote before a customer can consume it.',
  })
  @ApiResponse({ status: 200, description: 'Quote invalidated' })
  @ApiResponse({ status: 400, description: 'Quote not in invalidatable state' })
  invalidateQuote(@Param('id', ParseUUIDPipe) id: string) {
    return this.quoteService.invalidateQuote(id, 'TRADER_CANCELLED');
  }
}
