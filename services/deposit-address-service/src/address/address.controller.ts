import {
  Controller, Get, Post, Body, Query, Req, UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AddressService } from './address.service';
import { GetOrCreateAddressDto, ListAddressesDto } from './dto/address.dto';

/**
 * AddressController — M7
 *
 * POST /deposit-addresses         → get-or-create address for caller's user
 * GET  /deposit-addresses         → list all active addresses for caller
 * GET  /internal/address-lookup   → resolve address→owner (called by M8)
 */
@ApiTags('Deposit Addresses')
@Controller()
export class AddressController {
  constructor(private readonly addressService: AddressService) {}

  @Post('deposit-addresses')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get or create deposit address (idempotent)' })
  @HttpCode(HttpStatus.OK)
  async getOrCreate(
    @Body() dto: GetOrCreateAddressDto,
    @Req() req: any,
  ) {
    const userId: string = req.user?.sub ?? req.headers['x-user-id'];
    const institutionId: string | null = req.user?.institutionId ?? null;
    return this.addressService.getOrCreateAddress(dto, userId, institutionId);
  }

  @Get('deposit-addresses')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List active deposit addresses for the caller' })
  async listAddresses(
    @Query() dto: ListAddressesDto,
    @Req() req: any,
  ) {
    const userId: string = req.user?.sub ?? req.headers['x-user-id'];
    return this.addressService.listAddresses(userId, dto);
  }

  /** Internal endpoint — called by M8 with X-Service-Key header */
  @Get('internal/address-lookup')
  @ApiOperation({ summary: '[Internal] Resolve on-chain address to CASP owner' })
  async resolveLookup(
    @Query('address') address: string,
    @Query('chain') chain: string,
  ) {
    return this.addressService.resolveAddressOwnership(address, chain);
  }
}
