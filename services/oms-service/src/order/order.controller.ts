import {
  Controller, Get, Delete, Param, Query,
  HttpCode, HttpStatus, ParseUUIDPipe, Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse, ApiParam } from '@nestjs/swagger';
import { OrderService } from './order.service';
import { ListOrdersDto, OrderRow } from './dto/order.dto';

interface RequestWithUser {
  user: { sub?: string; userId?: string };
}

function extractUserId(req: RequestWithUser): string {
  return (req.user.sub ?? req.user.userId)!;
}

@ApiTags('Orders')
@ApiBearerAuth()
@Controller('orders')
export class OrderController {
  constructor(private readonly orderService: OrderService) {}

  // ── GET /orders ───────────────────────────────────────────────
  @Get()
  @ApiOperation({ summary: 'List my orders (paginated, filterable by status)' })
  @ApiResponse({ status: 200, description: 'Order list' })
  listOrders(@Query() filters: ListOrdersDto, @Req() req: RequestWithUser): Promise<OrderRow[]> {
    return this.orderService.listOrders(extractUserId(req), filters);
  }

  // ── GET /orders/:id ───────────────────────────────────────────
  @Get(':id')
  @ApiOperation({ summary: 'Get order by ID' })
  @ApiParam({ name: 'id', description: 'Order UUID' })
  @ApiResponse({ status: 200, description: 'Order found' })
  @ApiResponse({ status: 403, description: 'Not your order' })
  @ApiResponse({ status: 404, description: 'Not found' })
  getOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: RequestWithUser,
  ): Promise<OrderRow> {
    return this.orderService.getOrder(id, extractUserId(req));
  }

  // ── GET /orders/:id/events ────────────────────────────────────
  @Get(':id/events')
  @ApiOperation({ summary: 'Get audit event log for an order' })
  @ApiParam({ name: 'id', description: 'Order UUID' })
  @ApiResponse({ status: 200, description: 'Ordered list of state transitions' })
  getOrderEvents(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: RequestWithUser,
  ): Promise<unknown[]> {
    return this.orderService.getOrderEvents(id, extractUserId(req));
  }

  // ── DELETE /orders/:id ────────────────────────────────────────
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel an order',
    description: 'Only AUTHORIZED or FROZEN orders can be cancelled. '
      + 'Frozen funds are released back to available.',
  })
  @ApiParam({ name: 'id', description: 'Order UUID' })
  @ApiResponse({ status: 200, description: 'Order cancelled' })
  @ApiResponse({ status: 409, description: 'Order not cancellable in current state' })
  cancelOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: RequestWithUser,
  ): Promise<OrderRow> {
    return this.orderService.cancelOrder(id, extractUserId(req));
  }
}
