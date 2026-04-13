import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ApiKeyService } from './api-key.service';
import { CreateApiKeyDto } from './dto/api-key.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/types/jwt-payload.type';

@ApiTags('api-keys')
@Controller('api-keys')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class ApiKeyController {
  constructor(private apiKeyService: ApiKeyService) {}

  @Post()
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({
    summary: 'Create a service API key (raw key returned only once)',
  })
  create(@Body() dto: CreateApiKeyDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.apiKeyService.create(dto, actor.sub);
  }

  @Get()
  @Roles('SYSTEM_ADMIN', 'IT_SECURITY', 'AUDITOR')
  @ApiQuery({ name: 'serviceName', required: false })
  @ApiOperation({ summary: 'List API keys (prefix only, not the raw key)' })
  list(@Query('serviceName') serviceName?: string) {
    return this.apiKeyService.list(serviceName);
  }

  @Delete(':id')
  @Roles('SYSTEM_ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke an API key' })
  async revoke(@Param('id') id: string, @CurrentUser() actor: AuthenticatedUser) {
    await this.apiKeyService.revoke(id, actor.sub);
  }
}
