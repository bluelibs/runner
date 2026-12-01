import { createHmac, timingSafeEqual } from "node:crypto";
import type { QueueMessage } from "../core/interfaces/queue";

type SignedDispatchIdentity = Pick<
  QueueMessage<{ executionId: string }>,
  "id" | "type" | "payload" | "maxAttempts" | "createdAt"
>;

/** Signs the stable dispatch identity and its broker retry policy. */
export function signDispatch(
  key: string,
  queueName: string,
  delivery: SignedDispatchIdentity,
): Buffer {
  // The bounded admission retry hint carries no authority and can be ignored
  // by older workers. Keep the signed dispatch identity stable across versions.
  const descriptor = JSON.stringify([
    "durable-dispatch-v1",
    queueName,
    delivery.id,
    delivery.type,
    delivery.payload.executionId,
    delivery.maxAttempts,
    delivery.createdAt.toISOString(),
  ]);
  return createHmac("sha256", key).update(descriptor).digest();
}

/** Verifies the canonical string-format signature checked by the wire decoder. */
export function verifyDispatchSignature(
  signature: string | undefined,
  key: string,
  queueName: string,
  delivery: SignedDispatchIdentity,
): boolean {
  return (
    signature !== undefined &&
    timingSafeEqual(
      Buffer.from(signature, "hex"),
      signDispatch(key, queueName, delivery),
    )
  );
}
