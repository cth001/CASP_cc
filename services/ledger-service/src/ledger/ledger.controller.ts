import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiSecurity, ApiQuery } from '@nestjs/swagger';
import { LedgerService } from './ledger.service';
import { OperationDto, SettlementDto, GetHistoryQueryDto } from './dto/ledger.dto';
import { InternalAuthGuard } from '../common/guards/internal-auth.guard';

/**
 * All endpoints require either X-Service-Key (inter-service) or Bearer JWT (user reads).
 * The Ledger Service is NOT exposed to the public internet.
 */
@ApiTags('ledger')
@Controller()
@UseGuards(InternalAuthGuard)
@ApiSecurity('service-key')
export class LedgerController {
  constructor(private ledgerService: LedgerService) {}

  // ── Balance Reads ────────────────────────────────────────────

  @Get('accounts/:accountId/balances')
  @ApiOperation({ summary: 'Get all balances for an account' })
  getAllBalances(@Param('accountId') accountId: string) {
    return this.ledgerService.getAllBalances(accountId);
  }

  @Get('accounts/:accountId/balances/:assetId')
  @ApiOperation({ summary: 'Get balance for a specific account + asset' })
  getBalance(
    @Param('accountId') accountId: string,
    @Param('assetId') assetId: string,
  ) {
    return this.ledgerService.getBalance(accountId, assetId);
  }

  @Get('accounts/:accountId/history/:assetId')
  @ApiOperation({ summary: 'Get ledger entry history (cursor-paginated)' })
  @ApiQuery({ name: 'before', required: false })
  @ApiQuery({ name: 'limit', required: false })
  getHistory(
    @Param('accountId') accountId: string,
    @Param('assetId') assetId: string,
    @Query() query: GetHistoryQueryDto,
  ) {
    const before = query.before ? new Date(query.before) : undefined;
    const limit = Math.min(query.limit ?? 50, 200);
    return this.ledgerService.getLedgerHistory(accountId, assetId, limit, before);
  }

  // ── User Account Lookup ──────────────────────────────────────

  @Get('users/:userId/accounts')
  @ApiOperation({ summary: 'Get all accounts for a user (with embedded balances)' })
  getUserAccounts(@Param('userId') userId: string) {
    return this.ledgerService.getUserAccounts(userId);
  }

  // ── Deposit Operations ───────────────────────────────────────

  @Post('ops/credit-pending-deposit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[Transfer Service] Onchain tx detected — credit pending_deposit' })
  creditPendingDeposit(@Body() dto: OperationDto) {
    return this.ledgerService.creditPendingDeposit(dto);
  }

  @Post('ops/confirm-deposit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[Transfer Service] Deposit confirmed — move pending_deposit → available' })
  confirmDeposit(@Body() dto: OperationDto) {
    return this.ledgerService.confirmDeposit(dto);
  }

  // ── Trade Operations ─────────────────────────────────────────

  @Post('ops/freeze')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[OMS] Freeze funds before trade execution (available → frozen)' })
  freeze(@Body() dto: OperationDto) {
    return this.ledgerService.freeze(dto);
  }

  @Post('ops/release-frozen')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[OMS] Release frozen funds on order cancel/reject (frozen → available)' })
  releaseFrozen(@Body() dto: OperationDto) {
    return this.ledgerService.releaseFrozen(dto);
  }

  @Post('ops/settle')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[OMS] Settle a completed trade (frozen → 0, available += bought asset)' })
  settle(@Body() dto: SettlementDto) {
    return this.ledgerService.settle(dto);
  }

  // ── Withdrawal Operations ────────────────────────────────────

  @Post('ops/debit-for-withdrawal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[Transfer Service] Withdrawal initiated — available → pending_withdrawal' })
  debitForWithdrawal(@Body() dto: OperationDto) {
    return this.ledgerService.debitForWithdrawal(dto);
  }

  @Post('ops/complete-withdrawal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[Transfer Service] Withdrawal completed — pending_withdrawal → 0' })
  completeWithdrawal(@Body() dto: OperationDto) {
    return this.ledgerService.completeWithdrawal(dto);
  }

  @Post('ops/revert-withdrawal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[Transfer Service] Withdrawal failed/rejected — pending_withdrawal → available' })
  revertWithdrawal(@Body() dto: OperationDto) {
    return this.ledgerService.revertWithdrawal(dto);
  }

  // ── Snapshots ────────────────────────────────────────────────

  @Post('accounts/:accountId/balances/:assetId/snapshot')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '[Reconciliation] Take a manual balance snapshot' })
  takeSnapshot(
    @Param('accountId') accountId: string,
    @Param('assetId') assetId: string,
  ) {
    return this.ledgerService.takeSnapshot(accountId, assetId, 'MANUAL');
  }
}
