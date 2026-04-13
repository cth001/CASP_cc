import { Kafka, Producer, Consumer, EachMessagePayload, logLevel } from 'kafkajs';

const TEST_KAFKA_BROKERS = (process.env.TEST_KAFKA_BROKERS ?? 'localhost:9093').split(',');

/**
 * TestKafka — thin wrapper around kafkajs for integration tests.
 *
 * Provides:
 *  - A connected producer for publishing test events
 *  - A consume() helper that resolves when N messages arrive on a topic
 *
 * Usage:
 *   const tk = new TestKafka('my-test-suite');
 *   await tk.connect();
 *   await tk.publish('MY_TOPIC', 'key', { data: 123 });
 *   const msgs = await tk.consumeN('RESULT_TOPIC', 1, 5000);
 *   await tk.disconnect();
 */
export class TestKafka {
  private kafka: Kafka;
  private producer: Producer;
  private consumers: Consumer[] = [];

  constructor(private readonly clientIdPrefix: string) {
    this.kafka = new Kafka({
      clientId: `${clientIdPrefix}-test`,
      brokers: TEST_KAFKA_BROKERS,
      logLevel: logLevel.ERROR,     // suppress noise in test output
      retry: { retries: 3 },
    });
    this.producer = this.kafka.producer();
  }

  async connect(): Promise<void> {
    await this.producer.connect();
  }

  async publish(topic: string, key: string, payload: unknown): Promise<void> {
    await this.producer.send({
      topic,
      messages: [{ key, value: JSON.stringify(payload) }],
    });
  }

  /**
   * Consume exactly `count` messages from `topic`, or throw after `timeoutMs`.
   * Creates a temporary consumer group — each call gets a unique group ID.
   */
  async consumeN(
    topic: string,
    count: number,
    timeoutMs = 10_000,
  ): Promise<any[]> {
    const groupId = `test-${this.clientIdPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const consumer = this.kafka.consumer({ groupId });
    this.consumers.push(consumer);

    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: true });

    const messages: any[] = [];

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`consumeN timeout: expected ${count} msgs from ${topic}, got ${messages.length}`));
      }, timeoutMs);

      consumer.run({
        autoCommit: true,
        eachMessage: async ({ message }: EachMessagePayload) => {
          if (!message.value) return;
          messages.push(JSON.parse(message.value.toString()));
          if (messages.length >= count) {
            clearTimeout(timer);
            resolve(messages);
          }
        },
      }).catch(reject);
    });
  }

  async disconnect(): Promise<void> {
    await this.producer.disconnect();
    for (const c of this.consumers) {
      await c.disconnect().catch(() => {});
    }
  }
}
