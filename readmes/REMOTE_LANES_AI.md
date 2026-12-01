# BlueLibs Runner: Remote Lanes AI Field Guide

## Event Lanes (Node)

Event Lanes route lane-assigned events to queues using explicit lane references.

- Runtime boundary: `eventLanesResource` attaches interception at runtime for lane-assigned emissions only; non-lane events keep normal local behavior.
- Define lanes with `r.eventLane("email-lane").build()` (or `eventLane(...)`).
- Lane async-context policy is lane-level: `r.eventLane("...").asyncContexts([...])` (default is `[]`, so none are forwarded unless explicitly allowlisted).
- Assign events to lanes with `r.eventLane("...").applyTo([eventOrId])`.
- Define topology with `r.eventLane.topology({ profiles, bindings })`.
- `profiles[profile].consume` is object-based: `[{ lane, hooks?: { only?: [hookA, hookB] } }]`.
- Boundary reminder: Event Lanes are async fire-and-forget queue routing; use RPC Lanes for synchronous task/event RPC (`readmes/REMOTE_LANES.md`).
- Register `eventLanesResource` (from `@bluelibs/runner/node`) with:
  - `profile` + `topology` + optional `mode` (`"network"` | `"transparent"` | `"local-simulated"`)
  - `bindings: [{ lane, queue, auth?, prefetch?, maxAttempts?, retryDelayMs? }]` where `queue` can be a queue instance or a queue resource
- Use profile constants when desired:
  - `const Profiles = { API: "api", WORKER: "worker" } as const`
  - `profile: Profiles.API`
- `mode: "network"` (default):
  - Lane-assigned event emissions (`applyTo`) are intercepted and enqueued to bound queues.
  - Active profile `consume` lanes start dequeue workers on `r.system.events.ready`.
  - Payload is deserialized with `serializer.parse(...)`, then re-emitted in-process.
  - If `consume[].hooks.only` is configured for that lane, only those hooks run for the relay re-emit.
  - Allowlisted async contexts are serialized on the producer side and rehydrated on the consumer side.
  - Auth readiness is role-based: consumed lanes require verifier material; produced lanes require signer material.
- `mode: "transparent"`:
  - Lane transport is bypassed.
  - Lane-assigned events execute locally through the normal event pipeline.
- `mode: "local-simulated"`:
  - Lane-assigned events use an in-memory simulated relay path.
  - Payload crosses a serializer boundary (`stringify -> parse`) before local re-emit.
  - Lane `asyncContexts` allowlist still applies in `local-simulated` (default `[]`, so no implicit forwarding).
  - If `binding.auth` is configured, the simulated path also signs+verifies the same target-bound JWT lane tokens used in network mode.
  - In `jwt_asymmetric`, local-simulated must have both signer and verifier key material available.
- Local emulation options without extra services:
  - `transparent` for fastest feedback loops.
  - `local-simulated` for serializer-boundary simulation.
- Runtime guard rails:
  - lane ids must be non-empty strings (`defineEventLane`, `defineRpcLane`)
  - Reusing the same lane id with different lane instances across `profiles` / `bindings` fails fast; reuse the same lane object.
  - `applyTo` string ids are validated against container definitions and type (event only).
  - Event cannot be on two different `eventLane`s.
  - Event cannot be on both `eventLane` and `rpcLane` via lane assignment.
  - Deprecated `tags.eventLane` and `tags.eventLaneHook` fail fast at startup.
  - Missing signer material fails fast (`remoteLanes-auth-signerMissing`) for producer roles.
  - Missing verifier material fails fast (`remoteLanes-auth-verifierMissing`) for consumer roles.
  - Invalid auth, wrong-lane event messages, unknown events, and payload deserialization failures are permanent poison (`nack(false)`).
- In `transparent` and `local-simulated`, profile `consume` does not start network consumers, but it can still declare lane presence and relay hook policy (`hooks.only`).
- Queued JWT lifetime: `auth.messageTtlMs` → explicit `auth.tokenTtlMs` → 24 hours. RPC tokens still default to 60 seconds. Expiry/signature/payload binding remain enforced; retain verification keys across the backlog window and account for replay while valid.
- RabbitMQ event envelopes are limited to 16 MiB of UTF-8, including payload, context, and metadata.
- RabbitMQ retries preserve logical message ids but track broker deliveries independently. Settle within the consumer handler; an external settlement of an overlapping id fails as ambiguous. Delivery remains at least once. Publishers honor channel drain as well as configured confirms.
- Relay re-emits bypass lane interception to prevent loops.
- Hooks run based on event subscriptions after relay re-emit.
- When debug event emission logging is enabled (`logEventEmissionOnRun`), Event Lanes emits routing diagnostics: `event-lanes.enqueue`, `event-lanes.relay-emit`, and `event-lanes.skip-inactive-lane`.
- Consumer queue prefetch is resolved from lane binding `prefetch`.
- Event Lanes supports binding-level retry policy:
  - `maxAttempts` (default `1`) controls retry budget before final fail path.
  - `retryDelayMs` adds a delay before requeue retries.
- Final failure settles with `nack(false)`: dead-letter behavior is broker/queue-policy owned (Runner does not manually publish to DLQ).
- Multiple lanes can share one queue, but each lane can only have one binding.
- If the active profile consumes from a shared queue, it must consume every lane bound to that queue; partial shared-queue consumption fails fast at startup because queue delivery is nondeterministic across competing consumers.

Built-in queue adapters:

- `MemoryEventLaneQueue`
- `RabbitMQEventLaneQueue`

`RabbitMQEventLaneQueue` supports queue wiring options for common broker setups:

- All options are optional except `queue.name`.
- `queue.durable` (default `true`)
- `queue.assert` (`"active" | "passive"`, default `"active"`)
- `queue.arguments` (extra `assertQueue` arguments)
- `queue.deadLetter` (plain string shorthand like `"my.dlq"`, or `{ queue, exchange, routingKey }`)
- `publishOptions` (defaults to `{ persistent: true }`; message publish properties, intentionally separate from queue declaration settings)
- `publishConfirm` (default `true`; waits for broker confirms when available)
- `reconnect` (`{ enabled?, maxAttempts?, initialDelayMs?, maxDelayMs? }`; retry/recovery policy for connection/channel drops)

Custom backends implement `IEventLaneQueue` (`enqueue`, `consume`, `ack`, `nack`, optional `cooldown`, `setPrefetch`, `init`, `dispose`).

```ts
import { randomUUID } from "node:crypto";
import type {
  EventLaneMessage,
  EventLaneMessageHandler,
  IEventLaneQueue,
} from "@bluelibs/runner/node";

class CustomEventLaneQueue implements IEventLaneQueue {
  async enqueue(
    _message: Omit<EventLaneMessage, "id" | "createdAt" | "attempts">,
  ): Promise<string> {
    return randomUUID();
  }

  async consume(_handler: EventLaneMessageHandler): Promise<void> {}
  async ack(_messageId: string): Promise<void> {}
  async nack(_messageId: string, _requeue: boolean = true): Promise<void> {}
  async setPrefetch(_count: number): Promise<void> {}
}
```

## RPC Lanes (Node)

RPC Lanes route lane-assigned tasks/events across runners using profile/topology bindings.

- Runtime boundary: `rpcLanesResource` routes lane-assigned events via interception and lane-assigned tasks via runtime task decoration; non-lane flows remain unchanged.
- Define lanes with `r.rpcLane("billing-lane").build()`.
- Lane async-context policy is lane-level: `r.rpcLane("...").asyncContexts([...])` (default is `[]`, so none are forwarded unless explicitly allowlisted).
- Optional lane-side assignment: `r.rpcLane("...").applyTo([taskOrEventOrId])`.
- Tag tasks/events with `tags.rpcLane.with({ lane })`.
- Define topology with `r.rpcLane.topology({ profiles, bindings })`:
  - `profiles[profile].serve` selects lanes this runtime serves locally.
  - `bindings[]` maps `lane -> communicator resource` plus async-context policy and optional lane JWT material (`auth`).
  - `bindings[].retry` is an optional `{ maxAttempts?, delayMs?, retryIf?, totalTimeoutMs? }` transport retry policy (one attempt by default). Opt in with `maxAttempts > 1` only for repeatable operations.
- Register `rpcLanesResource` (from `@bluelibs/runner/node`) with:
  - `profile` + `topology` + optional `serializer` resource + optional `mode` (`"network"` | `"transparent"` | `"local-simulated"`) + optional `exposure.http`.
  - `serializer` defaults to `resources.serializer`; override it when RPC lanes need different serializer registrations or stricter transport-specific policy.
- Exposure `http.auth` and lane JWT auth are separate:
  - `exposure.http.auth` gates HTTP endpoint access.
  - `binding.auth` gates lane authorization for task/event execution.
  - Upgrading from 6.10 requires a coordinated rollout of JWT-signed network peers because 6.11 changes the body/context signature format. Set `retry: { maxAttempts: 3 }` on idempotent or deduplicated bindings that relied on the 6.10 retry default. See [the upgrade guide](REMOTE_LANES.md#upgrading-from-610).
  - Set `bindings[].replayProtection: true` on signed network RPC producer and receiver bindings. On every serving profile, use `exposure.requestReceiptStore` with a shared durable `RpcLaneRequestReceiptStore` resource.
  - Retries reuse one signed request ID. The store atomically admits the first request within the signed time window. A duplicate returns `409 RPC_REQUEST_DUPLICATE`, a different request under the same ID returns `409 RPC_REQUEST_ID_CONFLICT`, and an uncertain store write fails closed. A lost task result requires application reconciliation.
- Communicator resources are container-aware and can use:
  - `init(r.rpcLane.httpClient({ client: "fetch" | "mixed" | "smart", ... }))`
  - `fetch` is universal (`createHttpClient`)
  - `mixed` / `smart` are Node presets. All built-in presets accept `maxResponseBytes` (16 MiB default) for buffered responses. A directly returned Node stream is consumed by the caller.
  - If you override the server-side RPC lanes serializer, inject a matching serializer into the communicator resource too so both ends agree on the wire format.
- Routing behavior in `mode: "network"`:
  - Lane in `serve` -> task/event executes locally.
  - Lane not in `serve` -> task/event routes remotely via communicator.
  - Every assigned or served lane must have a communicator binding.
  - Remote calls retry per binding `retry` policy; the default classifier permits connection failures, timeouts, and transport-level `HTTP_ERROR` with status 408/429/502/503/504 when retries are enabled. The structured receipt failures `RPC_RECEIPT_UNAVAILABLE`, `RPC_REQUEST_DUPLICATE`, and `RPC_REQUEST_ID_CONFLICT` are terminal under that classifier.
- `retry.totalTimeoutMs` bounds attempts plus delays, including the single upload attempt; buffered HTTP `timeoutMs` remains per attempt. Call completion does not bound later response-stream consumption. `Retry-After` on HTTP transport errors sets a minimum retry delay.
- Lane-routed raw stream and multipart Node-file uploads make one attempt; their sources may already be consumed. Use `maxAttempts: 1` for non-replayable inputs with the standalone retry wrapper.
- RPC-routed task middleware behavior:
  - Caller-side task middleware is skipped by default unless lane policy explicitly allowlists it.
  - `identityChecker` is always retained because it is an authorization boundary, not optional caller-side behavior.
  - `subtree.tasks.identity` uses the same enforcement path because Runner synthesizes those gates as `identityChecker` middleware entries.
- Mode overrides:
  - `transparent`: lane-assigned tasks/events execute locally (no lane transport).
  - `local-simulated`: lane-assigned tasks/events go through a local serializer roundtrip simulation and still enforce lane JWT when `binding.auth` is enabled.
  - In `jwt_asymmetric`, `local-simulated` requires both signer and verifier key material (same runtime signs and verifies).
- Local emulation options:
  - `transparent` for pure local smoke tests.
  - `local-simulated` for local transport-shape simulation.
- In `transparent` and `local-simulated`, profile `serve` is ignored for routing decisions.
- Exposure behavior:
  - HTTP exposure starts only when the active profile resolves at least one served task/event endpoint.
  - If `exposure.http` is configured but nothing is served, startup skips exposure and logs `rpc-lanes.exposure.skipped`.
  - `serve` lanes derive server allow-list automatically for lane-assigned tasks/events.
  - Auth remains fail-closed unless explicitly configured otherwise.
  - `auth.allowAnonymous` is auth-only; it does not widen the exposure allow-list.
  - Lane JWT authorization is validated per served lane before task/event execution, and bound to target id plus serialized payload hash.
  - Signed RPC body authorization precedes JSON deserialization and binds the original body and async-context header separately. Upgrade signed peers together. Raw and multipart task uploads require a lane without binding-level JWT auth. Use exposure-level HTTP auth for that lane.
  - Lane JWTs are short-lived signed bearer tokens; Runner validates signature and claims on receipt and does not keep a replay cache.
- Runtime guard rails:
  - Reusing the same lane id with different lane instances across `profiles` / `bindings` fails fast; reuse the same lane object.
  - `applyTo` string ids are validated against container definitions and type (task/event).
  - Task/event cannot be on two different `rpcLane`s.
  - Missing signer material fails fast (`remoteLanes-auth-signerMissing`).
  - Missing verifier material fails fast (`remoteLanes-auth-verifierMissing`).

## HTTP RPC Transport

HTTP RPC transport is used by RPC Lane communicators (`fetch`, `mixed`, `smart`) and keeps RPC capabilities intact:

- JSON payloads
- multipart uploads
- octet-stream/duplex paths (Node smart/mixed)
- typed error rethrow via `errorRegistry`
- async-context header propagation (policy-controlled per rpc lane binding)
- request-id/correlation headers and discovery endpoints
- event return payload support (`eventWithResult`)
