import type * as http from "http";
import { pipeline, type Readable } from "stream";
import type { SerializerLike } from "../../serializer";
import {
  RemoteLaneTransportError,
  toRequestRejectionError,
} from "../../remote-lanes/http/protocol";
import type { buildNodeManifest } from "../upload/manifest";
import { parseRetryAfterMs } from "../../remote-lanes/http/retryAfter";
import { createBufferedResponse } from "../../remote-lanes/http/responseBody";
import { encodeMultipart } from "./http-smart-client.multipart";
import type { HttpSmartClientConfig } from "./http-smart-client.model";
import {
  attachRequestAbort,
  attachRequestTimeout,
  createSettledCallbacks,
  prepareNodeRequest,
} from "./http-smart-client.request";

function toHttpStatusError(options: {
  statusCode: number;
  statusMessage?: string;
  contentType?: string;
  bodyPreview?: string;
  retryAfterMs?: number;
}): RemoteLaneTransportError {
  const { statusCode, statusMessage, contentType, bodyPreview } = options;
  const message = statusMessage
    ? `Remote lane HTTP ${statusCode} ${statusMessage}`
    : `Remote lane HTTP ${statusCode}`;
  return new RemoteLaneTransportError(
    "HTTP_ERROR",
    message,
    {
      statusCode,
      statusMessage,
      contentType,
      bodyPreview,
    },
    { httpCode: statusCode, retryAfterMs: options.retryAfterMs },
  );
}

function readJsonResponseBody<T>(params: {
  res: http.IncomingMessage;
  serializer: SerializerLike;
  contentType: string;
  maxResponseBytes: number;
  onResolve: (value: T) => void;
  onReject: (error: unknown) => void;
  onResponseError: (error: unknown) => void;
}): void {
  const { res, serializer, contentType, onResolve, onReject, onResponseError } =
    params;
  const buffered = createBufferedResponse(params.maxResponseBytes);
  const statusCode = res.statusCode ?? 0;

  const onData = (c: unknown) => {
    const chunk = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    try {
      buffered.append(chunk);
    } catch (error) {
      res.off("data", onData);
      res.off("end", onEnd);
      onReject(error);
      res.destroy();
    }
  };
  const onEnd = () => {
    const bytes = buffered.bytes();
    const text = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("utf8");
    if (!text) {
      if (statusCode >= 400) {
        onReject(
          toHttpStatusError({
            statusCode,
            retryAfterMs: parseRetryAfterMs(res.headers["retry-after"]),
            statusMessage: res.statusMessage,
            contentType,
          }),
        );
        return;
      }
      onResolve(undefined as T);
      return;
    }

    try {
      onResolve(serializer.parse(text) as T);
    } catch (error) {
      if (statusCode >= 400) {
        onReject(
          toHttpStatusError({
            statusCode,
            retryAfterMs: parseRetryAfterMs(res.headers["retry-after"]),
            statusMessage: res.statusMessage,
            contentType,
            bodyPreview: text.slice(0, 512),
          }),
        );
        return;
      }
      onReject(error);
    }
  };
  res.on("error", onResponseError);
  res.on("end", onEnd);
  res.on("data", onData);
}

export async function postJson<T = any>(
  cfg: HttpSmartClientConfig,
  maxResponseBytes: number,
  url: string,
  body: unknown,
  headersOverride?: Record<string, string>,
  signal?: AbortSignal,
  preSerializedBody?: string,
): Promise<T> {
  const serializer = cfg.serializer;
  const { lib, requestOptions } = prepareNodeRequest(
    cfg,
    url,
    "application/json; charset=utf-8",
    headersOverride,
  );
  if (cfg.onRequest) {
    await cfg.onRequest({ url, headers: requestOptions.headers });
  }
  const payload = Buffer.from(
    preSerializedBody ?? serializer.stringify(body),
    "utf8",
  );

  return await new Promise<T>((resolve, reject) => {
    const { cleanup, resolveOnce, rejectOnce } = createSettledCallbacks(
      resolve,
      reject,
    );
    const req = lib.request(requestOptions, (res) => {
      readJsonResponseBody({
        res,
        serializer,
        contentType: String(res.headers["content-type"] ?? ""),
        maxResponseBytes,
        onResolve: resolveOnce,
        onReject: rejectOnce,
        onResponseError: (error) =>
          rejectOnce(toRequestRejectionError(error, signal?.aborted ?? false)),
      });
    });

    req.on("error", (error) =>
      rejectOnce(toRequestRejectionError(error, signal?.aborted ?? false)),
    );
    attachRequestAbort(req, cleanup, signal);
    cleanup.push(attachRequestTimeout(req, url, cfg.timeoutMs));
    req.end(payload);
  });
}

export async function postMultipart(
  cfg: HttpSmartClientConfig,
  url: string,
  manifestText: string,
  files: ReturnType<typeof buildNodeManifest>["files"],
  headersOverride?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ stream: Readable; res: http.IncomingMessage }> {
  const boundary = `runner-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2)}`;
  const upload = encodeMultipart(manifestText, files, boundary);
  const { body } = upload;
  const { lib, requestOptions } = prepareNodeRequest(
    cfg,
    url,
    `multipart/form-data; boundary=${boundary}`,
    headersOverride,
  );
  if (cfg.onRequest) {
    await cfg.onRequest({ url, headers: requestOptions.headers });
  }

  const { res, endUploadRequest } = await new Promise<{
    res: http.IncomingMessage;
    endUploadRequest: () => void;
  }>((resolve, reject) => {
    const { cleanup, resolveOnce, rejectOnce } = createSettledCallbacks(
      resolve,
      reject,
    );
    const req = lib.request(requestOptions, (res) => {
      resolveOnce({
        res,
        endUploadRequest() {
          if (!stopUpload()) return;
          body.unpipe(req);
          if (!req.destroyed) req.end();
        },
      });
    });
    const destroyRequest = () => req.destroy();
    const stopUpload = () => {
      // A cancellation from us must leave an obtained response available.
      body.off("error", destroyRequest);
      return upload.stop();
    };
    req.on("error", (error) =>
      rejectOnce(toRequestRejectionError(error, signal?.aborted ?? false)),
    );
    // Resolving with headers hands the response body to the caller.
    const detachTimeout = attachRequestTimeout(req, url, cfg.timeoutMs);
    req.once("close", () => {
      detachTimeout();
      stopUpload();
    });
    attachRequestAbort(req, cleanup, signal);
    // Upload-body failures are not network failures: reject them raw instead
    // of routing through the request normalizer, and destroy bare so no
    // 'error' event double-reports them.
    body.on("error", destroyRequest);
    body.on("error", rejectOnce);
    body.pipe(req);
  });
  // An HTTP rejection can arrive while a producer is still supplying bytes.
  // End the upload without destroying the response that carries the failure.
  if ((res.statusCode ?? 0) >= 400) endUploadRequest();
  return { stream: res, res };
}

export async function postOctetStream(
  cfg: HttpSmartClientConfig,
  url: string,
  stream: Readable,
  headersOverride?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ stream: Readable; res: http.IncomingMessage }> {
  const { lib, requestOptions } = prepareNodeRequest(
    cfg,
    url,
    "application/octet-stream",
    headersOverride,
  );

  let sourceFailure: { error: unknown } | undefined;
  const onSourceError = (error: unknown) => {
    sourceFailure = { error };
  };
  // The source may fail while an asynchronous request hook is running.
  stream.once("error", onSourceError);
  try {
    if (cfg.onRequest) {
      await cfg.onRequest({ url, headers: requestOptions.headers });
    }
    if (sourceFailure) throw sourceFailure.error;

    return await new Promise<{ stream: Readable; res: http.IncomingMessage }>(
      (resolve, reject) => {
        const { cleanup, resolveOnce, rejectOnce } = createSettledCallbacks(
          resolve,
          reject,
        );

        const req = lib.request(requestOptions, (res) => {
          // Defer resolution to the next check/timer turn to allow
          // any immediate source errors (propagated via req.destroy)
          // to reject the promise first.
          setImmediate(() => resolveOnce({ stream: res, res }));
        });

        const onReqError = (error: unknown) =>
          rejectOnce(
            sourceFailure
              ? sourceFailure.error
              : toRequestRejectionError(error, signal?.aborted ?? false),
          );
        req.on("error", onReqError);
        cleanup.push(() => req.removeListener("error", onReqError));
        attachRequestAbort(req, cleanup, signal);
        cleanup.push(attachRequestTimeout(req, url, cfg.timeoutMs));

        // Use pipeline to safely wire errors between source and request,
        // preventing unhandled 'error' on the source stream.
        const onPipelineDone = (err?: NodeJS.ErrnoException | null) => {
          if (err) rejectOnce(sourceFailure ? sourceFailure.error : err);
        };
        pipeline(stream, req, onPipelineDone);
      },
    );
  } finally {
    stream.removeListener("error", onSourceError);
  }
}

export function parseMaybeJsonResponse<T = any>(
  res: http.IncomingMessage,
  serializer: SerializerLike,
  maxResponseBytes: number,
): Promise<T | Readable> {
  const contentType = String(res.headers["content-type"]);
  const statusCode = res.statusCode ?? 0;
  if (/^application\/json/i.test(contentType)) {
    return new Promise<T>((resolve, reject) => {
      readJsonResponseBody({
        res,
        serializer,
        contentType,
        maxResponseBytes,
        onResolve: resolve,
        onReject: reject,
        onResponseError: reject,
      });
    });
  }
  if (statusCode >= 400) {
    const error = toHttpStatusError({
      statusCode,
      retryAfterMs: parseRetryAfterMs(res.headers["retry-after"]),
      statusMessage: res.statusMessage,
      contentType,
    });
    // A rejected stream has no caller to stop an open-ended error body.
    res.destroy();
    return Promise.reject(error);
  }
  return Promise.resolve(res as Readable);
}
