import {
  Controller, Get, Post, Put, Body, Param, Query,
  HttpCode, HttpStatus, UseGuards, Request,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ConfigService } from './config.service';
import { CreateConfigDto, UpdateConfigDto } from './dto/create-config.dto';
import { InternalAuthGuard } from '../common/guards/internal-auth.guard';
import { SystemModeGuard } from '../common/guards/system-mode.guard';

@ApiTags('Config')
@ApiBearerAuth()
@UseGuards(InternalAuthGuard)
@Controller('configs')
export class ConfigController {
  constructor(private readonly configService: ConfigService) {}

  // ── List all configs ──────────────────────────────────────
  @Get()
  @ApiOperation({ summary: 'List all active config entries' })
  @ApiQuery({ name: 'group', required: false })
  async list(@Query('group') group?: string) {
    const data = group
      ? await this.configService.findByGroup(group)
      : await this.configService.listAll();
    return { success: true, data };
  }

  // ── Get single by key ─────────────────────────────────────
  @Get(':key')
  @ApiOperation({ summary: 'Get config entry by key' })
  async getByKey(@Param('key') key: string) {
    const data = await this.configService.findByKey(key);
    return { success: true, data };
  }

  // ── Get resolved value (used by other services) ───────────
  @Get(':key/value')
  @ApiOperation({ summary: 'Get resolved config value (cached)' })
  getResolvedValue(@Param('key') key: string) {
    const value = this.configService.getOrThrow(key);
    return { success: true, data: { key, value } };
  }

  // ── Create ────────────────────────────────────────────────
  @Post()
  @ApiOperation({ summary: 'Create new config entry' })
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() dto: CreateConfigDto, @Request() req: any) {
    const data = await this.configService.create(dto, req.user.sub);
    return { success: true, data };
  }

  // ── Update ────────────────────────────────────────────────
  @Put(':key')
  @ApiOperation({ summary: 'Update config value (creates version history)' })
  async update(
    @Param('key') key: string,
    @Body() dto: UpdateConfigDto,
    @Request() req: any,
  ) {
    const data = await this.configService.update(key, dto, req.user.sub);
    return { success: true, data };
  }

  // ── Rollback ──────────────────────────────────────────────
  @Put(':key/rollback/:version')
  @ApiOperation({ summary: 'Rollback config to a previous version' })
  async rollback(
    @Param('key') key: string,
    @Param('version') version: string,
    @Request() req: any,
  ) {
    const data = await this.configService.rollback(key, parseInt(version, 10), req.user.sub);
    return { success: true, data };
  }

  // ── Force cache refresh ───────────────────────────────────
  @Post('_refresh-cache')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Force reload all configs from DB into cache' })
  async refreshCache() {
    await this.configService.refreshCache();
    return { success: true, message: 'Cache refreshed' };
  }
}
