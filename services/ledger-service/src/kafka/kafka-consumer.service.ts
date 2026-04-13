import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Inject,
  Logger,
} from '@nestjs/common';
import { Kafka, Consumer, EachMessagePayload } from 'kafkajs';
import { KafkaTopics } from '@casp/shared';
import { LedgerService } from '../ledger/ledger.service';
import { v4 as uuidv4 } from 'uuid';

/**
 * Ledger Kafka Consumer
 *
 * Listens to events from other services and applies ledger mutations.
 * ALL handlers are idempotent — safe to replay on failure/requeue.
 *
 * Consumed topics:
 *   - transfer.deposit.detected   → creditPendingDeposit
 *   - transfer.deposit.confirmed  → confirmDeposit
 *   - transfer.withdrawal.requested → debitForWithdrawal
 *   - transfer.withdrawal.completed → completeWithdrawal
 *   - transfer.withdrawal.failed    → revertWithdrawal
 *   - oms.order.settled           → settle (trade settlement)
 *   - oms.order.failed            → releaseFrozen (unfreeze on fail)
 */
@Injectable()
export class KafkaConsumerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer: Consumer;

  constructor(
    @Inject('KAFKA_CLIENT') private kafka: Kafka,
    private ledgerService: LedgerService,
  ) {}

  async onModuleInit() {
    this.consumer = this.kafka.consumer({
      groupId: 'ledger-service-consumer',
      sessionTimeout: 30_000,
      heartbeatInterval: 3_000,
    });

    await this.consumer.connect();

    await this.consumer.subscribe({
      topics: [
        KafkaTopics.DEPOSIT_DETECTED,
        KafkaTopics.DEPOSIT_CONFIRMED,
        KafkaTopics.WITHDRAWAL_REQUESTED,
        KafkaTopics.WITHDRAWAL_COMPLETED,
        KafkaTopics.WITHDRAWAL_FAILED,
        KafkaTopics.ORDER_SETTLED,
        KafkaTopics.ORDER_FAILED,
        KafkaTopics.ORDER_STATUS_CHANGED,
      ],
      fromBeginning: false,
    });

    await this.consumer.run({
      autoCommit: false,
      eachMessage: async (payload) => {
        await this.handleMessage(payload);
      },
    });

    this.logger.log('Ledger Kafka consumer started');
  }

  async onModuleDestroy() {
    await this.consumer.disconnect();
  }

  private async handleMessage({ topic, partition, message }: EachMessagePayload) {
    if (!message.value) return;

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(message.value.toString());
    } catch {
      this.logger.error(`Failed to parse Kafka message on ${topic}`);
      return;
    }

    try {
      switch (topic) {
        case KafkaTopics.DEPOSIT_DETECTED:
          await this.handleDepositDetected(data);
          break;

        case KafkaTopics.DEPOSIT_CONFIRMED:
          await this.handleDepositConfirmed(data);
          break;

        case KafkaTopics.WITHDRAWAL_REQUESTED:
          await this.handleWithdrawalRequested(data);
          break;

        case KafkaTopics.WITHDRAWAL_COMPLETED:
          await this.handleWithdrawalCompleted(data);
          break;

        case KafkaTopics.WITHDRAWAL_FAILED:
          await this.handleWithdrawalFailed(data);
          break;

        case KafkaTopics.ORDER_SETTLED:
          await this.handleOrderSettled(data);
          break;

        case KafkaTopics.ORDER_FAILED:
        case KafkaTopics.ORDER_STATUS_CHANGED:
          await this.handleOrderCancelled(data);
          break;

        default:
          this.logger.debug(`Unhandled topic: ${topic}`);
      }

      // Commit offset after successful processing
      await this.consumer.commitOffsets([
        { topic, partition, offset: (Number(message.offset) + 1).toString() },
      ]);
    } catch (err) {
      this.logger.error(`Failed to process message on topic ${topic}:`, err);
      // Do NOT commit offset — message will be retried
      // In production: implement dead-letter queue after N retries
    }
  }

  // ── Deposit detected (onchain tx seen, not confirmed) ─────────

  private async handleDepositDetected(data: Record<string, unknown>) {
    const { accountId, assetId, amount, transferId, correlationId } = data;

    if (!accountId || !assetId || !amount || !transferId) {
      this.logger.warn('DEPOSIT_DETECTED missing required fields', data);
      return;
    }

    await this.ledgerService.creditPendingDeposit({
      accountId: accountId as string,
      assetId: assetId as string,
      amount: amount as string,
      referenceType: 'DEPOSIT',
      referenceId: transferId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `deposit_detected:${transferId}`,
      createdBy: 'transferService',
      notes: `Onchain deposit detected`,
    });
  }

  // ── Deposit confirmed (required confirmations reached) ────────

  private async handleDepositConfirmed(data: Record<string, unknown>) {
    const { accountId, assetId, amount, transferId, correlationId } = data;

    if (!accountId || !assetId || !amount || !transferId) {
      this.logger.warn('DEPOSIT_CONFIRMED missing required fields', data);
      return;
    }

    await this.ledgerService.confirmDeposit({
      accountId: accountId as string,
      assetId: assetId as string,
      amount: amount as string,
      referenceType: 'DEPOSIT',
      referenceId: transferId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `deposit_confirmed:${transferId}`,
      createdBy: 'transferService',
      notes: `Onchain deposit confirmed`,
    });
  }

  // ── Withdrawal requested (before custody broadcast) ───────────

  private async handleWithdrawalRequested(data: Record<string, unknown>) {
    const { accountId, assetId, amount, transferId, correlationId } = data;

    if (!accountId || !assetId || !amount || !transferId) {
      this.logger.warn('WITHDRAWAL_REQUESTED missing required fields', data);
      return;
    }

    await this.ledgerService.debitForWithdrawal({
      accountId: accountId as string,
      assetId: assetId as string,
      amount: amount as string,
      referenceType: 'WITHDRAWAL',
      referenceId: transferId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `withdrawal_requested:${transferId}`,
      createdBy: 'transferService',
      notes: `Withdrawal requested`,
    });
  }

  // ── Withdrawal completed (onchain confirmed out) ──────────────

  private async handleWithdrawalCompleted(data: Record<string, unknown>) {
    const { accountId, assetId, amount, transferId, correlationId } = data;

    if (!accountId || !assetId || !amount || !transferId) {
      this.logger.warn('WITHDRAWAL_COMPLETED missing required fields', data);
      return;
    }

    await this.ledgerService.completeWithdrawal({
      accountId: accountId as string,
      assetId: assetId as string,
      amount: amount as string,
      referenceType: 'WITHDRAWAL',
      referenceId: transferId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `withdrawal_completed:${transferId}`,
      createdBy: 'transferService',
      notes: `Withdrawal completed — funds left platform`,
    });
  }

  // ── Withdrawal failed/rejected (return to available) ─────────

  private async handleWithdrawalFailed(data: Record<string, unknown>) {
    const { accountId, assetId, amount, transferId, correlationId } = data;

    if (!accountId || !assetId || !amount || !transferId) {
      this.logger.warn('WITHDRAWAL_FAILED missing required fields', data);
      return;
    }

    await this.ledgerService.revertWithdrawal({
      accountId: accountId as string,
      assetId: assetId as string,
      amount: amount as string,
      referenceType: 'WITHDRAWAL',
      referenceId: transferId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `withdrawal_failed:${transferId}`,
      createdBy: 'transferService',
      notes: `Withdrawal failed/rejected — funds returned`,
    });
  }

  // ── Order settled (trade execution complete) ──────────────────

  private async handleOrderSettled(data: Record<string, unknown>) {
    const {
      orderId, correlationId,
      sellAccountId, sellAssetId, sellAmount,
      buyAccountId, buyAssetId, buyAmount,
    } = data;

    if (!orderId || !sellAccountId || !sellAssetId || !sellAmount || !buyAccountId) {
      this.logger.warn('ORDER_SETTLED missing required fields', data);
      return;
    }

    await this.ledgerService.settle({
      orderId: orderId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `order_settled:${orderId}`,
      sellAccountId: sellAccountId as string,
      sellAssetId: sellAssetId as string,
      sellAmount: sellAmount as string,
      buyAccountId: buyAccountId as string,
      buyAssetId: buyAssetId as string,
      buyAmount: (buyAmount as string) ?? '0',
      createdBy: 'omsService',
    });
  }

  // ── Order failed/cancelled (release frozen funds) ─────────────

  private async handleOrderCancelled(data: Record<string, unknown>) {
    const { orderId, status, accountId, assetId, frozenAmount, correlationId } = data;

    // Only process cancellation/failure states
    const cancellableStatuses = ['CANCELLED', 'REJECTED', 'FAILED', 'EXPIRED'];
    if (!cancellableStatuses.includes((status as string) ?? '')) return;

    if (!orderId || !accountId || !assetId || !frozenAmount) {
      this.logger.debug('ORDER_CANCELLED — missing freeze fields, skipping ledger update', data);
      return;
    }

    await this.ledgerService.releaseFrozen({
      accountId: accountId as string,
      assetId: assetId as string,
      amount: frozenAmount as string,
      referenceType: 'TRADE',
      referenceId: orderId as string,
      correlationId: (correlationId as string) ?? uuidv4(),
      idempotencyKey: `order_cancelled:${orderId}:release`,
      createdBy: 'omsService',
      notes: `Order ${status} — releasing frozen funds`,
    });
  }
}
