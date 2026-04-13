import { Controller, Get, Post, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { IpAllowlistService } from './ip-allowlist.service';
import { CreateIpAllowlistDto } from './dto/ip-allowlist.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/types/jwt-payload.type';

@ApiTags('ip-allowlist')
@Controller('ip-allowlist')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class IpAllowlistController {
  constructor(private service: IpAllowlistService) {}

  @Post()
  @Roles('SYSTEM_ADMIN', 'IT_SECURITY')
  @ApiOperation({ summary: 'Add an IP/CIDR to the allowlist' })
  create(@Body() dto: CreateIpAllowlistDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.service.create(dto, actor.sub);
  }

  @Get()
  @Roles('SYSTEM_ADMIN', 'IT_SECURITY', 'AUDITOR')
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({ name: 'roleName', required: false })
  @ApiOperation({ summary: 'List IP allowlist entries' })
  list(@Query('userId') userId?: string, @Query('roleName') roleName?: string) {
    return this.service.list(userId, roleName);
  }

  @Delete(':id')
  @Roles('SYSTEM_ADMIN', 'IT_SECURITY')
  @ApiOperation({ summary: 'Revoke an IP allowlist entry' })
  revoke(@Param('id') id: string, @CurrentUser() actor: AuthenticatedUser) {
    return this.service.revoke(id, actor.sub);
  }
}
