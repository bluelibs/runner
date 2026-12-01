import { Match } from "../../../tools/check";

const MAX_RETRY_DELAY_MS = 1_000;
const MAX_BACKOFF_LEVEL = 4;
const backoffLevelPattern = Match.compile(
  Match.Range({ min: 1, max: MAX_BACKOFF_LEVEL, integer: true }),
);

/** The cursor in a retry delivery is only a bounded timing hint. */
export function parseWorkflowAdmissionRetry(
  value: unknown,
): number | undefined {
  return backoffLevelPattern.test(value) ? value : undefined;
}

/** Keep the first retry prompt and spread later retries within a short ceiling. */
export function nextWorkflowAdmissionRetry(
  initialDelayMs: number,
  previousRetry: number | undefined,
): { retryAfterMs: number; workflowAdmissionRetry: number } {
  const level = parseWorkflowAdmissionRetry(previousRetry) ?? 0;
  const ceiling = Math.min(MAX_RETRY_DELAY_MS, initialDelayMs * 2 ** level);
  return {
    retryAfterMs:
      level === 0
        ? initialDelayMs
        : Math.round(ceiling * (0.75 + Math.random() / 4)),
    workflowAdmissionRetry: Math.min(MAX_BACKOFF_LEVEL, level + 1),
  };
}
