import type { Readable } from "stream";
import { createExposureFetch } from "../../http-fetch-remote-lane.resource";
import type { SerializerLike } from "../../serializer";
import { createHttpSmartClient } from "./http-smart-client.model";
import type { IAsyncContext } from "../../types/asyncContext";
import type { IErrorHelper } from "../../types/error";
import {
  httpBaseUrlRequiredError,
  httpEventWithResultUnavailableError,
} from "../../errors";
import { isReadable, hasNodeFile } from "./nodeFileDetection";
import {
  defineInternalRequestMetadata,
  readInternalRequestMetadata,
} from "../../remote-lanes/http/requestMetadata";

export interface MixedHttpClientAuthConfig {
  header?: string; // default: x-runner-token
  token: string;
}

export interface MixedHttpClientConfig {
  baseUrl: string; // ex: http://localhost:7070/__runner
  auth?: MixedHttpClientAuthConfig;
  timeoutMs?: number;
  /** Maximum buffered response bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number;
  // Only used by the JSON path
  fetchImpl?: typeof fetch;
  /**
   * Forces the Smart client path even for plain JSON inputs.
   *
   * Use this when a task may return a stream even when its input is not a stream
   * and does not include Node File sentinels (ex: download endpoints).
   *
   * - `true`: always use Smart for tasks
   * - predicate: use Smart for selected task ids/inputs
   */
  forceSmart?:
    | boolean
    | ((requestContext: {
        id: string;
        input: unknown;
      }) => boolean | Promise<boolean>);
  serializer: SerializerLike;
  // Propagated to both JSON and Smart client paths
  onRequest?: (requestContext: {
    url: string;
    headers: Record<string, string>;
  }) => void | Promise<void>;
  contexts?: Array<IAsyncContext<unknown>>;
  errorRegistry?: Map<string, IErrorHelper<any>>;
}

export interface MixedHttpClient {
  // If input is a Readable or contains Node/Web File sentinels, the return
  // can be a stream. Otherwise, it's JSON. In Node, the stream will be a Node Readable.
  task<I = unknown, O = unknown>(
    id: string,
    input?: I,
    options?: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<O | Readable | ReadableStream<Uint8Array>>;
  event<P = unknown>(
    id: string,
    payload?: P,
    options?: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<void>;
  eventWithResult?<P = unknown>(
    id: string,
    payload?: P,
    options?: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<P>;
}

/**
 * Unified Node client that mixes JSON fetch for standard calls and
 * Smart client for streaming/multipart. Keeps transport details out of app code.
 */
export function createHttpMixedClient(
  cfg: MixedHttpClientConfig,
): MixedHttpClient {
  const baseUrl = cfg.baseUrl?.replace(/\/$/, "");
  if (!baseUrl) {
    httpBaseUrlRequiredError.throw({ clientFactory: "createMixedHttpClient" });
  }

  // Lazy singletons for underlying clients
  const fetchClient = createExposureFetch({
    baseUrl,
    auth: cfg.auth,
    timeoutMs: cfg.timeoutMs,
    maxResponseBytes: cfg.maxResponseBytes,
    fetchImpl: cfg.fetchImpl,
    serializer: cfg.serializer,
    onRequest: cfg.onRequest,
    contexts: cfg.contexts,
    errorRegistry: cfg.errorRegistry,
  });
  const smartClient = createHttpSmartClient({
    baseUrl,
    auth: cfg.auth,
    timeoutMs: cfg.timeoutMs,
    maxResponseBytes: cfg.maxResponseBytes,
    serializer: cfg.serializer,
    onRequest: cfg.onRequest,
    contexts: cfg.contexts,
    errorRegistry: cfg.errorRegistry,
  });

  return {
    async task<I, O>(
      id: string,
      input?: I,
      options?: { headers?: Record<string, string>; signal?: AbortSignal },
    ): Promise<O | Readable | ReadableStream<Uint8Array>> {
      const readable = isReadable(input);
      if (readable) {
        return await smartClient.task<I, O>(id, input as I, options);
      }

      const metadata = readInternalRequestMetadata(options, "task", id, input);
      const hasFile = metadata?.hasNodeFile ?? hasNodeFile(input);
      const { forceSmart } = cfg;

      // Prefer Smart path only when needed (streams, Node file sentinels, or forceSmart)
      if (
        hasFile ||
        forceSmart === true ||
        (forceSmart && (await forceSmart({ id, input })))
      ) {
        let smartOptions = options;
        if (
          metadata?.hasNodeFile === undefined &&
          (hasFile || forceSmart === true)
        ) {
          smartOptions = { ...options };
          defineInternalRequestMetadata(smartOptions, {
            ...metadata,
            kind: "task",
            id,
            payload: input,
            hasNodeFile: hasFile,
          });
        }
        return await smartClient.task<I, O>(id, input as I, smartOptions);
      }
      // Otherwise, lean JSON path
      return await fetchClient.task<I, O>(id, input as I, options);
    },
    async event<P>(
      id: string,
      payload?: P,
      options?: { headers?: Record<string, string>; signal?: AbortSignal },
    ): Promise<void> {
      // Events are always plain JSON
      return await fetchClient.event<P>(id, payload, options);
    },
    async eventWithResult<P>(
      id: string,
      payload?: P,
      options?: { headers?: Record<string, string>; signal?: AbortSignal },
    ): Promise<P> {
      if (!fetchClient.eventWithResult) {
        httpEventWithResultUnavailableError.throw({
          clientFactory: "createHttpMixedClient",
        });
      }
      return await fetchClient.eventWithResult!<P>(id, payload, options);
    },
  };
}

export type { Readable };
