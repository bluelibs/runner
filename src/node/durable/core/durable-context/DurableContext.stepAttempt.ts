import { createCancellationErrorFromSignal } from "../../../../tools/abortSignals";
import {
  acquireStepAdmission,
  type StepAdmission,
} from "../managers/StepAdmissionController";
import type { ExecutionLockState } from "../managers/ExecutionManager.locking";
import { ContinuationSignal, SuspensionSignal } from "../interfaces/context";
import type {
  DurableStepConcurrency,
  StepOptions,
} from "../interfaces/context";
import type { IDurableStore } from "../interfaces/store";
import {
  EXECUTION_PAUSED_ABORT_REASON,
  createDurablePauseInterruptionError,
} from "../pauseInterruption";
import { isTimeoutExceededError, withTimeout } from "../utils";
import { runAdmittedStepCallback } from "./DurableContext.stepCallback";
import {
  loadStepRetryState,
  saveStepRetryCount,
} from "./DurableContext.stepRetryState";
import { createStepProgress } from "./stepProgress";
import type { DurableStepContext } from "../interfaces/context.step";

const MAX_STEP_RETRY_BACKOFF_MS = 30_000;

function createSignalStopError(signal: AbortSignal, stepId: string): Error {
  if (signal.reason === EXECUTION_PAUSED_ABORT_REASON) {
    return createDurablePauseInterruptionError();
  }
  return createCancellationErrorFromSignal(
    signal,
    `Durable step '${stepId}' cancelled`,
  );
}

async function sleepStepBackoff(
  delayMs: number,
  signal: AbortSignal,
  lockState: ExecutionLockState,
  stepId: string,
): Promise<void> {
  if (lockState.lost) throw lockState.lossError;
  if (signal.aborted) throw createSignalStopError(signal, stepId);

  let timer!: ReturnType<typeof setTimeout>;
  let onAbort!: () => void;
  const wait = new Promise<void>((resolve, reject) => {
    onAbort = () => reject(createSignalStopError(signal, stepId));
    timer = setTimeout(resolve, delayMs);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([wait, lockState.waitForLoss]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** Runs bounded callback retries, retaining the successful lease through checkpointing. */
export async function runDurableStepAttempts<T>(params: {
  store: IDurableStore;
  executionId: string;
  workflowAttempt: number;
  identityExecutionId?: string;
  stepId: string;
  concurrency: DurableStepConcurrency | undefined;
  options: StepOptions;
  signal: AbortSignal;
  allowAbortedAttempt?: boolean;
  lockState: ExecutionLockState;
  upFn: (context: DurableStepContext) => Promise<T>;
  assertCanContinue: () => Promise<void>;
}): Promise<{ result: T; admission: StepAdmission | undefined }> {
  const maxRetries = params.options.retries ?? 0;
  const persistRetries = maxRetries > 0;
  const retry = persistRetries
    ? await loadStepRetryState(params)
    : { count: 0 };
  let attempts = retry.count;
  if (
    retry.nextAttemptAtMs !== undefined &&
    retry.nextAttemptAtMs > Date.now()
  ) {
    await sleepStepBackoff(
      retry.nextAttemptAtMs - Date.now(),
      params.signal,
      params.lockState,
      params.stepId,
    );
    await params.assertCanContinue();
  }
  let admission: StepAdmission | undefined;

  const assertCanStartCallback = () => {
    // Pause must win even when quick resume already restored the running record.
    if (
      params.signal.aborted &&
      (!params.allowAbortedAttempt ||
        params.signal.reason === EXECUTION_PAUSED_ABORT_REASON)
    ) {
      throw createSignalStopError(params.signal, params.stepId);
    }
  };
  const runCallback = (step: DurableStepContext) => {
    assertCanStartCallback();
    return params.upFn(step);
  };

  while (true) {
    assertCanStartCallback();
    if (params.concurrency !== undefined) {
      admission = await acquireStepAdmission({
        ...params,
        policy: params.concurrency,
      });
    }

    let progress: Awaited<ReturnType<typeof createStepProgress>>;
    try {
      progress = await createStepProgress({
        ...params,
        attempt: attempts + 1,
        heartbeatTimeoutMs: params.options.heartbeatTimeoutMs,
      });
    } catch (error) {
      await admission?.release();
      throw error;
    }
    const signal = AbortSignal.any([params.signal, progress.signal]);
    try {
      const acquired = admission;
      const result =
        acquired || params.options.heartbeatTimeoutMs !== undefined
          ? await runAdmittedStepCallback({
              ...params,
              signal,
              upFn: (context) =>
                progress.run(context.signal, (step) =>
                  acquired
                    ? acquired.run(() => runCallback(step))
                    : runCallback(step),
                ),
              deferRelease: () => {
                admission = undefined;
              },
              release: acquired?.release ?? (async () => {}),
              stopRenewal: acquired?.stopRenewal,
            })
          : params.options.timeout
            ? await withTimeout(
                progress.run(params.signal, runCallback),
                params.options.timeout,
                `Step ${params.stepId} timed out`,
              )
            : await progress.run(params.signal, runCallback);
      return { result, admission };
    } catch (error) {
      progress.close();
      await admission?.release();
      admission = undefined;
      if (
        params.lockState.lost ||
        error instanceof SuspensionSignal ||
        error instanceof ContinuationSignal
      )
        throw error;
      if (params.signal.aborted) {
        throw createSignalStopError(params.signal, params.stepId);
      }
      if (isTimeoutExceededError(error) || attempts >= maxRetries) throw error;
      attempts += 1;
      await params.assertCanContinue();
      const backoffMs = Math.min(
        MAX_STEP_RETRY_BACKOFF_MS,
        Math.pow(2, attempts) * 100,
      );
      const nextAttemptAtMs = Date.now() + backoffMs;
      await saveStepRetryCount({ ...params, count: attempts, nextAttemptAtMs });
      await sleepStepBackoff(
        Math.max(1, nextAttemptAtMs - Date.now()),
        params.signal,
        params.lockState,
        params.stepId,
      );
      await params.assertCanContinue();
    } finally {
      progress.close();
    }
  }
}
