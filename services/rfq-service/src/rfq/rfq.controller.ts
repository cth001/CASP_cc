import {
  Controller, Get, Post, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { RfqService } from './rfq.service';
import { CreateRfqDto, AssignTraderDto, RfqQueryDto } from './dto/rfq.dto';
import { AuthGuard } from '../common/guards/auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { JwtPayload } from '@casp/auth-sdk';

@ApiTags('rfq')
@Controller('rfq')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class RfqController {
  constructor(private rfqService: RfqService) {}

  // ── Customer endpoints ──────────────────────────────────────

  @Post()
  @ApiOperation({ summary: 'Submit a new RFQ (customer)' })
  create(@Body() dto: CreateRfqDto, @CurrentUser() user: JwtPayload) {
    return this.rfqService.create(dto, user.sub);
  }

  @Get('my')
  @ApiOperation({ summary: 'List my RFQs (customer)' })
  listMine(
    @CurrentUser() user: JwtPayload,
    @Query() query: RfqQueryDto,
  ) {
    const before = query.before ? new Date(query.before) : undefined;
    return this.rfqService.listForUser(
      user.sub,
      query.status,
      Math.min(query.limit ?? 20, 100),
      before,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel an RFQ (customer-initiated)' })
  cancel(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.rfqService.cancel(id, user.sub);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get RFQ detail' })
  findOne(@Param('id') id: string) {
    return this.rfqService.findById(id);
  }

  // ── Trader endpoints ────────────────────────────────────────

  @Get('queue/pending')
  @ApiOperation({ summary: 'Get pending RFQ queue (trader/AI)' })
  getQueue(@CurrentUser() user: JwtPayload, @Query('limit') limit?: number) {
    const traderId = user.roles?.includes('TRADER') ? user.sub : undefined;
    return this.rfqService.listQueue(traderId, limit ?? 50);
  }

  @Post(':id/assign')
  @ApiOperation({ summary: 'Assign a trader or AI agent to an RFQ' })
  assign(@Param('id') id: string, @Body() dto: AssignTraderDto) {
    return this.rfqService.assign(id, dto);
  }
}
