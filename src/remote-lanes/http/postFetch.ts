import type { SerializerLike } from "../../serializer";
import { RemoteLaneTransportError, toRequestRejectionError } from "./protocol";
import { createRequestSignal, remoteLaneTimeoutError } from "./requestSignal";
import { parseRetryAfterMs } from "./retryAfter";
import { readFetchResponseBody } from "./responseBody";

/** Sends an encoded request with uniform timeout, cancellation, and HTTP failures. */
export async function postFetch<T = any>(options: {
  fetch: typeof fetch;
  url: string;
  body: () => BodyInit;
  headers: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes: number;
  serializer: SerializerLike;
  onRequest?: (requestContext: {
    url: string;
    headers: Record<string, string>;
  }) => void | Promise<void>;
}): Promise<T> {
  const {
    fetch: fetchFn,
    url,
    body,
    headers,
    signal,
    timeoutMs,
    maxResponseBytes,
    serializer,
    onRequest,
  } = options;
  const signalLink = createRequestSignal(signal, timeoutMs);
  try {
    if (onRequest) await onRequest({ url, headers });
    // Encoding failures are caller errors, not failed network attempts.
    const requestBody = body();
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers,
        body: requestBody,
        signal: signalLink.signal,
        // Security: prevent automatic redirects from forwarding auth headers.
        redirect: "error",
      });
    } catch (error) {
      if (signalLink.isTimedOut()) {
        throw remoteLaneTimeoutError(timeoutMs);
      }
      // Pre-response failures (DNS, refused, reset) become retryable
      // NETWORK_ERRORs; caller aborts pass through untouched.
      throw toRequestRejectionError(error, signalLink.signal?.aborted ?? false);
    }

    let text: string;
    try {
      text = await readFetchResponseBody(res, maxResponseBytes);
    } catch (error) {
      // Fetch aborts may be DOMExceptions from a different realm.
      const namedError = error as { name?: unknown } | null | undefined;
      if (signalLink.isTimedOut() && namedError?.name === "AbortError") {
        throw remoteLaneTimeoutError(timeoutMs);
      }
      throw error;
    }
    const status =
      typeof (res as { status?: unknown }).status === "number"
        ? (res as { status: number }).status
        : 200;
    const ok =
      typeof (res as { ok?: unknown }).ok === "boolean"
        ? (res as { ok: boolean }).ok
        : status >= 200 && status < 300;

    if (!text) {
      if (!ok) {
        throw toHttpResponseError(res, status);
      }
      // The endpoint returned an empty 2xx body — no payload to parse.
      // Callers that expect void/undefined return are safe; typed return T requires the cast.
      return undefined as T;
    }

    try {
      const json = serializer.parse<T>(text);
      return json;
    } catch (error) {
      if (!ok) {
        throw toHttpResponseError(res, status, text.slice(0, 512));
      }
      throw error;
    }
  } finally {
    signalLink.cleanup();
  }
}

function toHttpResponseError(
  res: Response,
  status: number,
  bodyPreview?: string,
): RemoteLaneTransportError {
  const statusText =
    typeof (res as { statusText?: unknown }).statusText === "string"
      ? (res as { statusText: string }).statusText
      : "";
  const contentType =
    typeof (res as { headers?: { get?: (name: string) => string | null } })
      .headers?.get === "function"
      ? ((
          res as { headers: { get: (name: string) => string | null } }
        ).headers.get("content-type") ?? undefined)
      : undefined;
  const retryAfterMs = parseRetryAfterMs(
    res.headers?.get?.("retry-after") ?? undefined,
  );
  return new RemoteLaneTransportError(
    "HTTP_ERROR",
    statusText
      ? `Remote lane HTTP ${status} ${statusText}`
      : `Remote lane HTTP ${status}`,
    bodyPreview === undefined
      ? { statusCode: status, statusText, contentType }
      : { statusCode: status, statusText, contentType, bodyPreview },
    { httpCode: status, retryAfterMs },
  );
}
