import {
  Controller, Get, Post, Put, Body, Param, Query,
  HttpCode, HttpStatus, UseGuards, Request,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsBoolean, IsOptional, IsIn, IsNumber, Min, Max } from 'class-validator';
import { FeatureFlagService, FlagOverride } from './feature-flag.service';
import { InternalAuthGuard } from '../common/guards/internal-auth.guard';

class SetOverrideDto {
  @IsIn(['USER', 'ACCOUNT', 'ASSET', 'INSTITUTION', 'GLOBAL'])
  scopeType: FlagOverride['scopeType'];

  @IsString() @IsOptional()
  scopeId?: string;

  @IsBoolean()
  enabled: boolean;
}

@ApiTags('Feature Flags')
@ApiBearerAuth()
@UseGuards(InternalAuthGuard)
@Controller('feature-flags')
export class FeatureFlagController {
  constructor(private readonly flagService: FeatureFlagService) {}

  @Get()
  @ApiOperation({ summary: 'List all feature flags' })
  async listAll() {
    const data = await this.flagService.listAll();
    return { success: true, data };
  }

  @Get(':key')
  @ApiOperation({ summary: 'Get feature flag definition' })
  async getByKey(@Param('key') key: string) {
    const data = await this.flagService.findByKey(key);
    return { success: true, data };
  }

  @Get(':key/evaluate')
  @ApiOperation({ summary: 'Evaluate flag for a given context' })
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({ name: 'accountId', required: false })
  @ApiQuery({ name: 'institutionId', required: false })
  evaluate(
    @Param('key') key: string,
    @Query('userId') userId?: string,
    @Query('accountId') accountId?: string,
    @Query('institutionId') institutionId?: string,
  ) {
    const enabled = this.flagService.isEnabled(key, { userId, accountId, institutionId });
    return { success: true, data: { flagKey: key, enabled } };
  }

  @Put(':key/overrides')
  @ApiOperation({ summary: 'Set a scoped override on a feature flag' })
  async setOverride(
    @Param('key') key: string,
    @Body() dto: SetOverrideDto,
    @Request() req: any,
  ) {
    await this.flagService.setOverride(key, dto, req.user.sub);
    return { success: true, message: `Override set for ${key}` };
  }

  @Post('_refresh-cache')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reload all flags from DB into cache' })
  async refreshCache() {
    await this.flagService.refreshCache();
    return { success: true, message: 'Flag cache refreshed' };
  }
}
