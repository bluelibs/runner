import type { IDurableQueue, QueueMessage } from "./interfaces/queue";
import type {
  ExecutionDispatchResult,
  IDurableExecutionProcessor,
} from "./interfaces/service";
import { Logger } from "../../../models/Logger";
import { durableExecutionInvariantError } from "../../../errors";

/**
 * Durable queue consumer (worker process role).
 *
 * The worker listens to the durable queue and turns queue messages into
 * `processExecution(executionId)` calls on the service layer (`ExecutionManager`
 * behind `IDurableExecutionProcessor`). This is how "resume" work is distributed
 * horizontally: the store is the source of truth, the queue provides delivery.
 */
export class DurableWorker {
  private readonly logger: Logger;
  /**
   * Tracks deliveries that crossed the queue boundary so shutdown can wait for
   * their durable checkpoint plus ack/nack path to settle before adapters close.
   */
  private readonly inFlightMessages = new Set<Promise<void>>();
  private started = false;

  constructor(
    private readonly service: IDurableExecutionProcessor,
    private readonly queue: IDurableQueue,
    logger?: Logger,
  ) {
    const baseLogger =
      logger ??
      new Logger({
        printThreshold: "error",
        printStrategy: "pretty",
        bufferLogs: false,
      });
    this.logger = baseLogger.with({ source: "durable.worker" });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      // Built-in queues resolve consume() after registering the handler, not
      // when consumption ends. Keep the latch set so a later start() cannot
      // attach a second consumer that stop() would not cancel.
      await this.queue.consume(async (message) => {
        const handling = this.processMessage(message);
        this.trackInFlightMessage(handling);
        await handling;
      });
    } catch (error) {
      this.started = false;
      throw error;
    }
  }

  async cooldown(): Promise<void> {
    this.started = false;
    await this.queue.cancelConsumer?.();
  }

  async stop(): Promise<void> {
    let firstError: unknown = null;

    try {
      await this.cooldown();
    } catch (error) {
      firstError ??= error;
    }

    // Cancelling the consumer only blocks future deliveries. A message that was
    // already handed to the handler still owns store/queue/event-bus work.
    try {
      await this.waitForInFlightMessages();
    } catch (error) {
      firstError ??= error;
    }

    if (firstError) {
      throw firstError;
    }
  }

  private async processMessage(message: QueueMessage): Promise<void> {
    let outcome: ExecutionDispatchResult;
    try {
      outcome = await this.handleMessage(message);
      if (outcome !== "lease-unavailable") {
        await this.queue.ack(message.id);
      }
    } catch (error) {
      let shouldRequeue = message.attempts < message.maxAttempts;

      if (!shouldRequeue) {
        const executionId = this.extractExecutionId(message.payload);
        if (executionId) {
          try {
            await this.service.failExecutionDeliveryExhausted(executionId, {
              messageId: message.id,
              attempts: message.attempts,
              maxAttempts: message.maxAttempts,
              errorMessage: this.extractErrorMessage(error),
            });
          } catch (terminalizationError) {
            shouldRequeue = true;
            try {
              await this.logger.error(
                "Durable worker failed to mark exhausted delivery as terminal.",
                {
                  error: terminalizationError,
                  data: { messageId: message.id, executionId },
                },
              );
            } catch {
              // Logging must not affect message acknowledgement flow.
            }
          }
        }
      }

      try {
        await this.logger.error("Durable worker failed to process message.", {
          error,
          data: { messageId: message.id },
        });
      } catch {
        // Logging must not affect message acknowledgement flow.
      }
      await this.queue.nack(message.id, shouldRequeue);
      return;
    }

    if (outcome === "lease-unavailable") {
      // The attempt did not run. Keep the delivery available even at the failure limit.
      await this.queue.nack(message.id, true);
    }
  }

  private trackInFlightMessage(handling: Promise<void>): void {
    this.inFlightMessages.add(handling);
    const untrackMessage = () => {
      this.inFlightMessages.delete(handling);
    };
    void handling.then(untrackMessage, untrackMessage);
  }

  private async waitForInFlightMessages(): Promise<void> {
    let firstError: unknown = null;

    while (this.inFlightMessages.size > 0) {
      // Snapshot the current set so shutdown drains everything accepted so far,
      // including overlapping deliveries that finish their ack/nack work later.
      const results = await Promise.allSettled([...this.inFlightMessages]);
      for (const result of results) {
        if (result.status === "rejected") {
          firstError ??= result.reason;
        }
      }
    }

    if (firstError) {
      throw firstError;
    }
  }

  private async handleMessage(
    message: QueueMessage,
  ): Promise<ExecutionDispatchResult> {
    if (
      message.type !== "execute" &&
      message.type !== "resume" &&
      message.type !== "schedule"
    ) {
      durableExecutionInvariantError.throw({
        message: `Durable worker received unsupported message type '${String(message.type)}' for message '${message.id}'.`,
      });
    }

    const executionId = this.requireExecutionId(message);
    return this.service.processExecution(executionId, {
      waitForLease: message.reclaimed === true,
    });
  }

  private extractExecutionId(payload: unknown): string | null {
    if (payload && typeof payload === "object") {
      const value = (payload as { executionId?: unknown }).executionId;
      return typeof value === "string" ? value : null;
    }
    return null;
  }

  private requireExecutionId(message: QueueMessage): string {
    const executionId = this.extractExecutionId(message.payload);
    if (executionId) {
      return executionId;
    }

    return durableExecutionInvariantError.throw({
      message: `Durable worker received malformed ${message.type} message '${message.id}' without a string executionId.`,
    });
  }

  private extractErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
  }
}

export async function initDurableWorker(
  service: IDurableExecutionProcessor,
  queue: IDurableQueue,
  logger?: Logger,
): Promise<DurableWorker> {
  const worker = new DurableWorker(service, queue, logger);
  await worker.start();
  return worker;
}
