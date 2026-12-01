import type { IDurableQueue, QueueMessage } from "./interfaces/queue";
import type {
  ExecutionDispatchResult,
  IDurableExecutionProcessor,
} from "./interfaces/service";
import { Logger } from "../../../models/Logger";
import { parseWorkflowAdmissionRetry } from "./workflowAdmissionBackoff";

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
    const execution = this.getExecutionDispatch(message);
    if (!execution) {
      await this.queue.nack(message.id, false);
      return;
    }

    const { executionId, workflowAdmissionRetry } = execution;
    let outcome: ExecutionDispatchResult;
    try {
      outcome = await this.service.processExecution(executionId, {
        waitForLease: message.reclaimed === true || message.type === "resume",
        ...(workflowAdmissionRetry === undefined
          ? {}
          : { workflowAdmissionRetry }),
        ...(this.queue.isAdvisoryDispatch === true
          ? { respectRetryBackoff: true }
          : {}),
      });
    } catch (error) {
      await this.handleProcessingError(message, executionId, error);
      return;
    }

    if (outcome === "lease-unavailable") {
      // The attempt did not run. Keep the delivery available even at the failure limit.
      await this.queue.nack(message.id, true);
    } else {
      await this.queue.ack(message.id);
    }
  }

  private async handleProcessingError(
    message: QueueMessage,
    executionId: string,
    error: unknown,
  ): Promise<void> {
    let shouldRequeue = message.attempts < message.maxAttempts;
    if (!shouldRequeue && this.queue.canFailExecutionOnExhaustion === true) {
      try {
        await this.service.failExecutionDeliveryExhausted(executionId, {
          messageId: message.id,
          attempts: message.attempts,
          maxAttempts: message.maxAttempts,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      } catch (terminalizationError) {
        shouldRequeue = true;
        await this.logDeliveryError(
          "Durable worker failed to mark exhausted delivery as terminal.",
          message.id,
          terminalizationError,
          executionId,
        );
      }
    }

    await this.logDeliveryError(
      "Durable worker failed to process message.",
      message.id,
      error,
    );
    await this.queue.nack(message.id, shouldRequeue);
  }

  private async logDeliveryError(
    message: string,
    messageId: string,
    error: unknown,
    executionId?: string,
  ): Promise<void> {
    try {
      await this.logger.error(message, {
        error,
        data: { messageId, ...(executionId ? { executionId } : {}) },
      });
    } catch {
      // Logging must not affect message acknowledgement flow.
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

  private getExecutionDispatch(
    message: QueueMessage,
  ): { executionId: string; workflowAdmissionRetry?: number } | null {
    if (
      message.type !== "execute" &&
      message.type !== "resume" &&
      message.type !== "schedule"
    ) {
      return null;
    }

    const payload = message.payload;
    if (payload && typeof payload === "object" && "executionId" in payload) {
      const { executionId } = payload;
      if (typeof executionId === "string" && executionId.length > 0) {
        const workflowAdmissionRetry =
          message.type === "resume" && "workflowAdmissionRetry" in payload
            ? parseWorkflowAdmissionRetry(payload.workflowAdmissionRetry)
            : undefined;
        return { executionId, workflowAdmissionRetry };
      }
    }
    return null;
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
