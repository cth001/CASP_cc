import {
  Controller,
  Get,
  Param,
  Query,
  ParseUUIDPipe,
  ParseIntPipe,
  Optional,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiSecurity,
  ApiQuery,
} from '@nestjs/swagger';
import { DecisionsService } from './decisions.service';
import { AuthGuard } from '../common/guards/auth.guard';

@ApiTags('decisions')
@ApiBearerAuth()
@ApiSecurity('x-service-key')
@UseGuards(AuthGuard)
@Controller('decisions')
export class DecisionsController {
  constructor(private readonly decisionsService: DecisionsService) {}

  // ─── GET /decisions/stats ─────────────────────────────────────

  @Get('stats')
  @ApiOperation({
    summary: 'Aggregated outcome statistics for a rolling time window',
    description: 'Returns approval/rejection/manual-review counts and rejection rate %.',
  })
  @ApiQuery({ name: 'hours', required: false, type: Number, description: 'Lookback window in hours (default: 24)' })
  @ApiResponse({ status: 200, description: 'Aggregated stats' })
  getStats(@Query('hours') @Optional() hours?: string) {
    const h = hours ? parseInt(hours, 10) : 24;
    return this.decisionsService.getStats(h);
  }

  // ─── GET /decisions/manual-review ─────────────────────────────

  @Get('manual-review')
  @ApiOperation({
    summary: 'List decisions flagged for manual review (last 7 days)',
    description: 'Returns decisions with outcome=MANUAL_REVIEW for the compliance queue.',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Manual review queue' })
  listManualReview(@Query('limit') @Optional() limit?: string) {
    return this.decisionsService.findPendingManualReview(limit ? parseInt(limit, 10) : 100);
  }

  // ─── GET /decisions/:id ───────────────────────────────────────

  @Get(':id')
  @ApiOperation({ summary: 'Get a single risk decision by ID' })
  @ApiResponse({ status: 200, description: 'Risk decision with full evaluation context' })
  @ApiResponse({ status: 404, description: 'Decision not found' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.decisionsService.findById(id);
  }

  // ─── GET /decisions/reference/:type/:id ───────────────────────

  @Get('reference/:type/:id')
  @ApiOperation({
    summary: 'Get all decisions for a specific RFQ or withdrawal',
    description: 'type is RFQ or WITHDRAWAL; id is the reference UUID.',
  })
  @ApiResponse({ status: 200, description: 'List of decisions for this reference' })
  findByReference(
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.decisionsService.findByReference(type, id);
  }

  // ─── GET /decisions/user/:userId ──────────────────────────────

  @Get('user/:userId')
  @ApiOperation({ summary: 'List risk decisions for a user (newest first)' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'before', required: false, description: 'ISO timestamp cursor for pagination' })
  @ApiResponse({ status: 200, description: 'List of decisions for user' })
  findByUser(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query('limit') @Optional() limit?: string,
    @Query('before') @Optional() before?: string,
  ) {
    return this.decisionsService.findByUser(
      userId,
      limit ? parseInt(limit, 10) : 50,
      before ? new Date(before) : undefined,
    );
  }
}
