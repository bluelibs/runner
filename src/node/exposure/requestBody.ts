import { isUtf8 } from "node:buffer";
import type { IncomingMessage } from "http";

import type { SerializerLike } from "../../serializer";
import { jsonErrorResponse } from "./httpResponse";
import type { JsonResponse } from "./types";
import { cancellationError } from "../../errors";
import { normalizeError } from "../../tools/normalizeError";

export async function readRequestBody(
  req: IncomingMessage,
  signal?: AbortSignal,
  maxSize = 2 * 1024 * 1024, // 2MB default
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let aborted = false;

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      cleanup();
      const err = (() => {
        try {
          cancellationError.throw({ reason: "Request aborted" });
        } catch (e) {
          return normalizeError(e);
        }
      })();
      reject(err);
    };
    const onClose = () => {
      const complete = Boolean((req as { complete?: unknown }).complete);
      if (complete) return;
      onAbort();
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(normalizeError(err));
    };
    const onEnd = () => {
      if (aborted) return;
      cleanup();
      resolve(
        chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, received),
      );
    };
    const onData = (chunk: unknown) => {
      if (aborted) return;
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk));
      received += buffer.length;
      if (received > maxSize) {
        aborted = true;
        cleanup();
        reject(new Error("PAYLOAD_TOO_LARGE"));
        return;
      }
      chunks.push(buffer);
    };

    const cleanup = () => {
      const emitter = req as {
        removeListener?: (
          event: string,
          handler: (...args: any[]) => void,
        ) => void;
        off?: (event: string, handler: (...args: any[]) => void) => void;
      };

      const remove = (event: string, handler: (...args: any[]) => void) => {
        if (typeof emitter.removeListener === "function") {
          emitter.removeListener(event, handler);
          return;
        }
        if (typeof emitter.off === "function") {
          emitter.off(event, handler);
        }
      };

      remove("data", onData);
      remove("end", onEnd);
      remove("error", onError);
      remove("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, {
        once: true,
      });
    }
  });
}

export async function readJsonBody<T>(
  req: IncomingMessage,
  signal: AbortSignal | undefined,
  serializer: SerializerLike,
  maxSize: number | undefined,
  authorize: (
    bodyText: string,
  ) => Promise<JsonResponse | null> | JsonResponse | null,
): Promise<
  { ok: true; value: T | undefined } | { ok: false; response: JsonResponse }
> {
  let body: Buffer;
  try {
    body = await readRequestBody(req, signal, maxSize);
  } catch (err: unknown) {
    if (normalizeError(err).message === "PAYLOAD_TOO_LARGE") {
      return {
        ok: false,
        response: jsonErrorResponse(
          413,
          "Payload too large",
          "PAYLOAD_TOO_LARGE",
        ),
      };
    }
    throw err;
  }

  const invalidJson = () => ({
    ok: false as const,
    response: jsonErrorResponse(400, "Invalid JSON body", "INVALID_JSON"),
  });
  // Invalid UTF-8 would collapse different wire bytes into the same signed text.
  if (!isUtf8(body)) return invalidJson();

  const rawText = body.toString("utf8");
  const authError = await authorize(rawText);
  if (authError) return { ok: false, response: authError };
  if (body.length === 0) return { ok: true, value: undefined };

  try {
    return { ok: true, value: serializer.parse<T>(rawText) };
  } catch {
    return invalidJson();
  }
}
