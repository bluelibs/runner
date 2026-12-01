import { RemoteLaneTransportError } from "./protocol";

const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export function resolveMaxResponseBytes(configured?: number): number {
  const maxBytes =
    configured === undefined ? DEFAULT_MAX_RESPONSE_BYTES : configured;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RemoteLaneTransportError(
      "INVALID_RESPONSE_LIMIT",
      "maxResponseBytes must be a positive safe integer",
    );
  }
  return maxBytes;
}

export function createBufferedResponse(maxBytes: number) {
  let buffer = new Uint8Array(0);
  let length = 0;
  return {
    append(chunk: Uint8Array): void {
      const remainingBytes = maxBytes - length;
      if (chunk.byteLength > remainingBytes) {
        throw new RemoteLaneTransportError(
          "RESPONSE_TOO_LARGE",
          `Remote lane response exceeds ${maxBytes} bytes`,
          { maxResponseBytes: maxBytes },
        );
      }
      const nextLength = length + chunk.byteLength;
      if (nextLength > buffer.byteLength) {
        // Geometric growth avoids retaining an unbounded number of small chunks.
        const capacity = Math.min(
          maxBytes,
          Math.max(nextLength, buffer.byteLength * 2),
        );
        const expanded = new Uint8Array(capacity);
        expanded.set(buffer);
        buffer = expanded;
      }
      buffer.set(chunk, length);
      length = nextLength;
    },
    bytes: () => buffer.subarray(0, length),
  };
}

export async function readFetchResponseBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const body = response.body;
  if (body === null) return "";
  if (!body) {
    throw new RemoteLaneTransportError(
      "INVALID_RESPONSE",
      "Custom fetch must return a Response with a readable body",
    );
  }

  const buffered = createBufferedResponse(maxBytes);
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(buffered.bytes());
      buffered.append(value);
    }
  } catch (error) {
    // Cancellation must not delay rejection if the transport is still open.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
