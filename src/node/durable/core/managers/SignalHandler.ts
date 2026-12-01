import type { IDurableStore } from "../interfaces/store";
import type { IDurableQueue } from "../interfaces/queue";
import type {
  ExecutionDispatchOptions,
  ExecutionDispatchResult,
} from "../interfaces/service";
import type { IEventDefinition } from "../../../../types/event";
import type { ITask } from "../../../../types/task";
import type { IValidationSchema } from "../../../../defs";
import type { AuditLogger } from "./AuditLogger";
import type { Logger } from "../../../../models/Logger";
import { DurableAuditEntryKind } from "../audit";
import {
  type DurableSignalRecord,
  TimerStatus,
  TimerType,
  isExecutionTerminal,
} from "../types";
import { isMatchError } from "../../../../tools/check";
import { createExecutionId } from "../utils";
import { withSignalLock } from "../signalWaiters";
import {
  durableExecutionInvariantError,
  durableSignalNotWaitingError,
  validationError,
} from "../../../../errors";
import {
  deliverSignalToHop,
  type SignalHopDeps,
} from "./SignalHandler.delivery";

export interface SignalHandlerCallbacks {
  processExecution: (
    executionId: string,
    options: ExecutionDispatchOptions,
  ) => Promise<ExecutionDispatchResult>;
  resolveTask: (
    workflowKey: string,
    version?: number,
  ) => ITask<any, Promise<any>, any, any, any, any> | undefined;
}

const isValidationSchema = <TPayload>(
  value: IEventDefinition<TPayload>["payloadSchema"],
): value is IValidationSchema<TPayload> =>
  typeof value === "object" &&
  value !== null &&
  "parse" in value &&
  typeof value.parse === "function";

/**
 * Delivers external signals to durable executions waiting in `DurableContext.waitForSignal()`.
 *
 * Signal delivery is store-centric:
 * - find the earliest waiting signal step for the given `signalId`
 * - persist a "completed" signal payload into the step result
 * - optionally clean up timeout timers
 * - trigger execution resumption (queue message or direct processing)
 */
export class SignalHandler {
  private readonly hopDeps: SignalHopDeps;

  constructor(
    private readonly store: IDurableStore,
    private readonly auditLogger: AuditLogger,
    logger: Pick<Logger, "warn">,
    private readonly queue: IDurableQueue | undefined,
    private readonly maxAttempts: number,
    private readonly callbacks: SignalHandlerCallbacks,
  ) {
    this.hopDeps = {
      store,
      logger,
      resolveTask: (workflowKey, version) =>
        callbacks.resolveTask(workflowKey, version),
    };
  }

  private async resumeExecutionWithFailsafe(
    executionId: string,
    stepId: string,
  ): Promise<void> {
    const timerId = `signal_resume:${executionId}:${stepId}`;
    await this.store.createTimer({
      id: timerId,
      executionId,
      type: TimerType.Retry,
      fireAt: new Date(),
      status: TimerStatus.Pending,
    });

    if (this.queue) {
      await this.queue.enqueue({
        type: "resume",
        payload: { executionId },
        maxAttempts: this.maxAttempts,
      });
    } else {
      const outcome = await this.callbacks.processExecution(executionId, {
        waitForLease: false,
        reportLeaseUnavailable: true,
      });
      if (outcome === "lease-unavailable") return;
    }

    try {
      await this.store.deleteTimer(timerId);
    } catch {
      // Best-effort timer cleanup; replay/locking keep duplicate resumes safe.
    }
  }

  async signal<TPayload>(
    executionId: string,
    signal: IEventDefinition<TPayload>,
    payload: TPayload,
  ): Promise<void> {
    const record: DurableSignalRecord<TPayload> = {
      id: createExecutionId(),
      payload: this.validateSignalPayload(signal, payload),
      receivedAt: new Date(),
    };
    await this.deliverAlongChain(executionId, signal.id, record);
  }

  /**
   * Follows the continuation chain so signals addressed to a continued run
   * land on the live tip: each hop reads and delivers under that hop's own
   * signal lock, so the follow decision and the delivery are atomic.
   */
  private async deliverAlongChain(
    executionId: string,
    signalId: string,
    record: DurableSignalRecord,
  ): Promise<void> {
    let hopExecutionId = executionId;
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(hopExecutionId)) {
        return durableExecutionInvariantError.throw({
          message: `Continuation chain for execution '${executionId}' is cyclic at '${hopExecutionId}'.`,
        });
      }
      visited.add(hopExecutionId);

      const outcome = await withSignalLock({
        store: this.store,
        executionId: hopExecutionId,
        signalId,
        fn: async () =>
          await deliverSignalToHop(this.hopDeps, {
            requestedExecutionId: executionId,
            hopExecutionId,
            signalId,
            record,
          }),
      });

      if (outcome.kind === "not-waiting") {
        return durableSignalNotWaitingError.throw({ executionId, signalId });
      }
      if (outcome.kind === "follow") {
        hopExecutionId = outcome.nextExecutionId;
        continue;
      }
      await this.auditAndResume(hopExecutionId, signalId, outcome.auditStepId);
      return;
    }
  }

  private async auditAndResume(
    executionId: string,
    signalId: string,
    stepId: string,
  ): Promise<void> {
    const execution = await this.store.getExecution(executionId);
    await this.auditLogger.log({
      kind: DurableAuditEntryKind.SignalDelivered,
      executionId,
      workflowKey: execution?.workflowKey,
      attempt: execution ? execution.attempt : 0,
      stepId,
      signalId,
    });

    if (!execution) return;
    if (isExecutionTerminal(execution.status)) return;

    await this.resumeExecutionWithFailsafe(executionId, stepId);
  }

  private validateSignalPayload<TPayload>(
    signal: IEventDefinition<TPayload>,
    payload: TPayload,
  ): TPayload {
    if (!isValidationSchema(signal.payloadSchema)) {
      return payload;
    }

    try {
      return signal.payloadSchema.parse(payload);
    } catch (error) {
      if (isMatchError(error)) {
        throw error;
      }

      return validationError.throw({
        subject: "Signal payload",
        id: signal.id,
        originalError:
          error instanceof Error ? error : new Error(String(error)),
      });
    }
  }
}
