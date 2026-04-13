import { Injectable, Logger, Inject } from '@nestjs/common';
import { Producer } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { OrderRow } from '../order/dto/order.dto';

@Injectable()
export class KafkaProducerService {
  private readonly logger = new Logger(KafkaProducerService.name);

  constructor(@Inject('KAFKA_PRODUCER') private readonly producer: Producer) {}

  async publishOrderCreated(order: OrderRow): Promise<void> {
    await this.send(KafkaTopics.ORDER_CREATED, order.id, {
      orderId: order.id, quoteId: order.quote_id, authorizationId: order.authorization_id,
      userId: order.user_id, institutionId: order.institution_id,
      side: order.side,
      baseAssetSymbol: order.base_asset_symbol, quoteAssetSymbol: order.quote_asset_symbol,
      baseAmount: order.base_amount, quoteAmount: order.quote_amount,
      feeAmount: order.fee_amount, netAmount: order.net_amount,
      status: order.status,
      timestamp: new Date().toISOString(),
    });
  }

  async publishOrderStatusChanged(order: OrderRow): Promise<void> {
    await this.send(KafkaTopics.ORDER_STATUS_CHANGED, order.id, {
      orderId: order.id, status: order.status,
      userId: order.user_id, institutionId: order.institution_id,
      timestamp: new Date().toISOString(),
    });
  }

  async publishOrderFilled(order: OrderRow): Promise<void> {
    await this.send(KafkaTopics.ORDER_FILLED, order.id, {
      orderId: order.id, quoteId: order.quote_id,
      userId: order.user_id, institutionId: order.institution_id,
      side: order.side,
      baseAssetSymbol: order.base_asset_symbol, quoteAssetSymbol: order.quote_asset_symbol,
      filledBaseAmount: order.filled_base_amount, filledQuoteAmount: order.filled_quote_amount,
      lpOrderId: order.lp_order_id, lpName: order.lp_name,
      filledAt: order.filled_at,
      timestamp: new Date().toISOString(),
    });
  }

  async publishOrderSettled(order: OrderRow): Promise<void> {
    await this.send(KafkaTopics.ORDER_SETTLED, order.id, {
      orderId: order.id, quoteId: order.quote_id,
      userId: order.user_id, institutionId: order.institution_id,
      side: order.side,
      baseAssetSymbol: order.base_asset_symbol, quoteAssetSymbol: order.quote_asset_symbol,
      filledBaseAmount: order.filled_base_amount, filledQuoteAmount: order.filled_quote_amount,
      settledAt: order.settled_at,
      timestamp: new Date().toISOString(),
    });
  }

  async publishOrderFailed(orderId: string, reason: string): Promise<void> {
    await this.send(KafkaTopics.ORDER_FAILED, orderId, {
      orderId, reason, timestamp: new Date().toISOString(),
    });
  }

  /**
   * EXECUTION_SUBMITTED: tells M15 LP Adapter a new order is ready for execution.
   * Payload carries all trade details M15 needs to route to the correct LP.
   */
  async publishExecutionSubmitted(order: OrderRow): Promise<void> {
    await this.send(KafkaTopics.EXECUTION_SUBMITTED, order.id, {
      orderId: order.id,
      userId: order.user_id, institutionId: order.institution_id,
      side: order.side,
      baseAssetSymbol: order.base_asset_symbol, quoteAssetSymbol: order.quote_asset_symbol,
      baseAmount: order.base_amount, quoteAmount: order.quote_amount,
      timestamp: new Date().toISOString(),
    });
  }

  private async send(topic: string, key: string, payload: unknown): Promise<void> {
    try {
      await this.producer.send({
        topic,
        messages: [{
          key,
          value: JSON.stringify(payload),
          headers: { source: 'oms-service', version: '1' },
        }],
      });
      this.logger.debug(`Published ${topic} key=${key}`);
    } catch (err) {
      this.logger.error(`Failed to publish ${topic}: ${(err as Error).message}`);
    }
  }
}
