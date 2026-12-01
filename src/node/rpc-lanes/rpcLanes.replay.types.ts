/** Authenticated identity and bounded acceptance window for one incoming RPC call. */
export interface RpcLaneRequestReceipt {
  /** Exact RPC lane ID. */
  laneId: string;
  /** Stable signed ID for the call, including its creation time. */
  requestId: string;
  /** RPC task or synchronous RPC event. */
  targetKind: "rpc-task" | "rpc-event";
  /** Canonical runtime ID of the receiving task or event. */
  targetId: string;
  /** Digest of the authenticated body, forwarded context, and request ID. */
  fingerprint: string;
  /** First supported receipt-clock time, inclusive, in milliseconds since epoch. */
  validFromMs: number;
  /** Last boundary for admitting this request, exclusive, in milliseconds since epoch. */
  validUntilMs: number;
}

/** Outcome of an atomic receipt admission attempt. */
export type RpcLaneRequestReceiptOutcome =
  | "claimed"
  | "duplicate"
  | "conflict"
  | "outside_window";

/**
 * Atomic, durable admission authority for one RPC deployment. All receiving
 * workers for that deployment must share its namespace and persistence.
 */
export interface RpcLaneRequestReceiptStore {
  /**
   * Use the store's authoritative clock to reject calls outside
   * [validFromMs, validUntilMs). Within the window, atomically insert a receipt
   * keyed by (laneId, requestId) or check the existing receipt. Return "claimed"
   * only after a new insert is durably committed, "duplicate" for the same
   * target and fingerprint, and "conflict" for a different one. Keep the
   * receipt through the entire window, including after failure or worker loss.
   * Throw on uncertain writes, store failures, or unavailable time.
   */
  claim(receipt: RpcLaneRequestReceipt): Promise<RpcLaneRequestReceiptOutcome>;
}
