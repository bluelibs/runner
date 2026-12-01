import { cancellationError } from "../../../errors";

/**
 * Abort reason used when a live attempt is stopped for pause. Deliberately
 * distinct from the shutdown-interruption reason so pause aborts are never
 * mistaken for cooperative shutdown drains (and vice versa).
 */
export const EXECUTION_PAUSED_ABORT_REASON = "Execution paused";

// Runner errors may be reconstructed from remote responses. A pause is a
// local control-flow decision and needs provenance that cannot be serialized.
const pauseInterruptions = new WeakSet<Error>();

/** Creates the typed cancellation error for an observed local pause. */
export function createDurablePauseInterruptionError(): Error {
  const error = cancellationError.new({
    reason: EXECUTION_PAUSED_ABORT_REASON,
  });
  pauseInterruptions.add(error);
  return error;
}

/**
 * Stops the current attempt because its execution is paused. It is the same
 * cancellation error an aborted step raises from the pause signal, so the
 * attempt runner recognises both paths as one parked outcome.
 */
export function throwDurablePauseInterruption(): never {
  throw createDurablePauseInterruptionError();
}

/**
 * Whether an error is the pause interruption: the attempt was parked, not
 * failed, so it must neither consume a retry nor fail the execution.
 */
export function isDurablePauseInterruptionError(error: unknown): boolean {
  return error instanceof Error && pauseInterruptions.has(error);
}
