import {
  Controller, Get, Post, Body, UseGuards, Request, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsIn, IsOptional } from 'class-validator';
import { SystemModeService } from './system-mode.service';
import { SystemMode } from '@casp/shared';
import { InternalAuthGuard } from '../common/guards/internal-auth.guard';

class SwitchModeDto {
  @IsIn(Object.values(SystemMode))
  toMode: SystemMode;

  @IsString() @IsNotEmpty()
  reason: string;

  @IsIn(['MANUAL', 'SCHEDULED'])
  triggeredBy: 'MANUAL' | 'SCHEDULED';

  @IsString() @IsOptional()
  incidentId?: string;
}

@ApiTags('System Mode')
@ApiBearerAuth()
@UseGuards(InternalAuthGuard)
@Controller('system-mode')
export class SystemModeController {
  constructor(private readonly systemModeService: SystemModeService) {}

  @Get()
  @ApiOperation({ summary: 'Get current system mode' })
  getCurrentMode() {
    return {
      success: true,
      data: { mode: this.systemModeService.getCurrentMode() },
    };
  }

  @Get('check/:operation')
  @ApiOperation({ summary: 'Check if an operation is allowed in current mode' })
  checkOperation(@Body('operation') operation: 'RFQ' | 'WITHDRAWAL' | 'DEPOSIT' | 'READ') {
    const allowed = this.systemModeService.isOperationAllowed(operation);
    return {
      success: true,
      data: { operation, allowed, currentMode: this.systemModeService.getCurrentMode() },
    };
  }

  @Post('switch')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Switch system mode (SYSTEM_ADMIN only)' })
  async switchMode(@Body() dto: SwitchModeDto, @Request() req: any) {
    await this.systemModeService.switchMode(
      dto.toMode,
      dto.reason,
      dto.triggeredBy,
      req.user.sub,
      dto.incidentId,
    );
    return {
      success: true,
      data: { newMode: dto.toMode },
      message: `System mode switched to ${dto.toMode}`,
    };
  }
}
