# Runner Remote Lanes

← [Back to main README](../README.md) | [Full guide](./FULL_GUIDE.md)

---

When your Runner system grows beyond a single process — separate workers for email, a billing service on its own box, event propagation across microservices — you need a routing layer that doesn't rewrite your domain model. Remote Lanes are that layer.

- **Event Lanes**: async, queue-backed event delivery
- **RPC Lanes**: sync RPC calls for lane-assigned tasks/events

Both are **topology-driven** and implemented as Node runtime resources. Topology means you declare which runtime profiles consume or serve which lanes, and which infrastructure (queues or communicators) backs each lane.

## Start Here: Event Lane or RPC Lane?

Use this table when you're choosing a lane system for a new flow.

| Concern           | Event Lanes                       | RPC Lanes                             |
| ----------------- | --------------------------------- | ------------------------------------- |
| Latency model     | asynchronous                      | synchronous                           |
| Delivery model    | queue-driven delivery and retries | request/response call path            |
| Caller experience | emit and continue                 | await remote result                   |
| Coupling          | lower temporal coupling           | tighter temporal coupling             |
| Failure surface   | enqueue/consume and retry policy  | remote call and communicator contract |

**TL;DR:** Use **RPC Lanes for request/response**, and **Event Lanes for async propagation**.

A common architecture combines both: issue a command via RPC Lane, then propagate the domain result via Event Lane. For example, the API calls `billing.tasks.chargeCard` over RPC, and the billing service emits `billing.events.cardCharged` over an Event Lane for downstream projections.

## How Lanes Plug Into Runner Core

Remote Lanes work through runtime interception and decoration — they never touch your core domain definitions.

- Event Lanes register an event emission interceptor. Only lane-assigned events are intercepted; everything else passes through unchanged.
- RPC Lanes decorate lane-assigned task execution at runtime and route lane-assigned events through an event interceptor.
- Non-lane-assigned tasks and events continue through normal Runner behavior.

Your task and event definitions stay exactly the same. Lane routing is attached purely by resource configuration.

### Design Boundary: Lanes Route Work, Hooks Decide Side Effects

Remote lanes (`lane` / `profile` / `binding`) are infrastructure controls: routing, delivery mode, reliability, and scale.

- Use lanes/profiles to decide **where and how** work runs.
- Use hook/task logic (feature flags, business rules, tenant/region policy) to decide **what should happen**.

Runner intentionally does **not** provide lane/profile-level hook allow/deny gating. We want to avoid coupling transport topology to domain behavior, because that creates hidden behavior and a larger config/test matrix.

In practice:

- If you need throughput/locality/fault-isolation changes, adjust lane topology.
- If you need to enable/disable a side effect, do it in hook business logic.
- If semantics truly differ, split events instead of transport-filtering hooks.

Related transactional boundary: transactional events are in-process rollback semantics, so `transactional + eventLane` is invalid by design.

### Event Lane Data Flow

```mermaid
graph LR
    E[emit event] --> I{Lane-assigned?}
    I -->|Yes| Q[Serialize and enqueue]
    I -->|No| L[Normal local pipeline]
    Q --> C[Consumer dequeues]
    C --> D[Deserialize and relay-emit]
    D --> H[Hooks run locally]

    style E fill:#FF9800,color:#fff
    style Q fill:#2196F3,color:#fff
    style C fill:#2196F3,color:#fff
    style D fill:#2196F3,color:#fff
    style H fill:#4CAF50,color:#fff
    style L fill:#4CAF50,color:#fff
```

### RPC Lane Routing

```mermaid
graph LR
    T[runTask] --> R{Lane-assigned?}
    R -->|Yes| S{In profile serve?}
    S -->|Yes| LE[Execute locally]
    S -->|No| RE[Route via communicator]
    R -->|No| LE

    style T fill:#4CAF50,color:#fff
    style LE fill:#4CAF50,color:#fff
    style RE fill:#2196F3,color:#fff
```

## Local Development Without Extra Microservices

You don't need RabbitMQ or a separate RPC service running locally to develop with lanes. Here are three paths, ordered from fastest feedback to most realistic.

### Path 1: `transparent` Mode (Fast Smoke Test)

Use when you want lane assignments present but transport bypassed entirely.

- **Pros**: fastest local loop, zero queue/communicator setup
- **Cons**: does not exercise transport boundaries

```typescript
import { r, tags } from "@bluelibs/runner";
import { eventLanesResource, rpcLanesResource } from "@bluelibs/runner/node";

const lane = r.eventLane("notifications-lane").build();
const rpc = r.rpcLane("billing-lane").build();

const topologyEvents = r.eventLane.topology({
  profiles: { local: { consume: [] } },
  bindings: [],
});

const topologyRpc = r.rpcLane.topology({
  profiles: { local: { serve: [] } },
  bindings: [],
});

const app = r
  .resource("app")
  .register([
    eventLanesResource.with({
      profile: "local",
      topology: topologyEvents,
      mode: "transparent",
    }),
    rpcLanesResource.with({
      profile: "local",
      topology: topologyRpc,
      mode: "transparent",
    }),
  ])
  .build();
```

### Path 2: `local-simulated` Mode (Serializer Boundary Test)

Use when you want local execution with transport-like serialization behavior.

- **Pros**: catches serializer boundary issues early
- **Cons**: still not a true broker/network failure surface

```typescript
import { r } from "@bluelibs/runner";
import { eventLanesResource, rpcLanesResource } from "@bluelibs/runner/node";

const eventLane = r.eventLane("audit-lane").build();
const rpcLane = r.rpcLane("users-lane").build();

const app = r
  .resource("app")
  .register([
    eventLanesResource.with({
      profile: "local",
      mode: "local-simulated",
      topology: r.eventLane.topology({
        profiles: { local: { consume: [] } },
        bindings: [],
      }),
    }),
    rpcLanesResource.with({
      profile: "local",
      mode: "local-simulated",
      topology: r.rpcLane.topology({
        profiles: { local: { serve: [] } },
        bindings: [],
      }),
    }),
  ])
  .build();
```

### Path 3: Two Local Runtimes in One Process (Profile Topology Test)

Use when you want to emulate producer/consumer separation without deploying extra services.

- **Pros**: validates profile routing and worker startup behavior
- **Cons**: still single-process reliability characteristics

```typescript
import { r, run } from "@bluelibs/runner";
import {
  eventLanesResource,
  MemoryEventLaneQueue,
} from "@bluelibs/runner/node";

const lane = r.eventLane("notifications-lane").build();
const queue = new MemoryEventLaneQueue();

const topology = r.eventLane.topology({
  profiles: {
    api: { consume: [] },
    worker: { consume: [{ lane: lane }] },
  },
  bindings: [{ lane, queue }],
});

const apiApp = r
  .resource("app.api")
  .register([
    eventLanesResource.with({ profile: "api", topology, mode: "network" }),
  ])
  .build();

const workerApp = r
  .resource("app.worker")
  .register([
    eventLanesResource.with({ profile: "worker", topology, mode: "network" }),
  ])
  .build();

const apiRuntime = await run(apiApp);
const workerRuntime = await run(workerApp);
```

> **runtime:** "Three modes of local development. Because 'it works on my machine' is not a deployment strategy."

## Event Lanes in Network Mode

Use Event Lanes for fire-and-forget queue semantics and decoupled worker consumption. The producer emits and moves on; a consumer dequeues, deserializes, and re-emits locally so hooks run on the worker side.

### Quick Start

```typescript
import { r } from "@bluelibs/runner";
import {
  eventLanesResource,
  MemoryEventLaneQueue,
} from "@bluelibs/runner/node";

// 1. Define a lane — a logical routing channel
const notificationRequested = r
  .event<{ userId: string; channel: "email" | "sms" }>(
    "app.events.notificationRequested",
  )
  .build();

// 2. Assign the event to a lane
const notificationsLane = r
  .eventLane("notifications-lane")
  .applyTo([notificationRequested])
  .build();

// 3. Hook runs on the consumer side after relay
// Assuming: deliverNotification is defined elsewhere
const sendNotification = r
  .hook("app.hooks.sendNotification")
  .on(notificationRequested)
  .run(async (event) => {
    await deliverNotification(event.data);
  })
  .build();

// 4. Wire topology: who consumes what, and which queue backs each lane
const topology = r.eventLane.topology({
  profiles: {
    api: { consume: [] },
    worker: { consume: [{ lane: notificationsLane }] },
  },
  bindings: [
    {
      lane: notificationsLane,
      queue: new MemoryEventLaneQueue(),
      prefetch: 8,
      maxAttempts: 3,
      retryDelayMs: 250,
    },
  ],
});

// 5. Register and run
const app = r
  .resource("app")
  .register([
    notificationRequested,
    sendNotification,
    eventLanesResource.with({
      profile: process.env.RUNNER_PROFILE || "worker",
      topology,
      mode: "network",
    }),
  ])
  .build();
```

**What you just learned**: Lane definition, lane-side event assignment, topology wiring, and profile-based consumer routing — the full Event Lane pattern.

### Consumer Hook Policy

When a consumer runtime can handle multiple event lanes, topology can narrow which hooks run for one lane's relay deliveries:

```typescript
const auditNotification = r
  .hook("app.hooks.auditNotification")
  .on(notificationRequested)
  .run(async (event) => {
    await auditLog(event.data);
  })
  .build();

const topology = r.eventLane.topology({
  profiles: {
    worker: {
      consume: [
        {
          lane: notificationsLane,
          hooks: { only: [sendNotification] },
        },
      ],
    },
  },
  bindings: [{ lane: notificationsLane, queue: new MemoryEventLaneQueue() }],
});
```

Behavior:

- `sendNotification` runs for relay deliveries consumed from `notificationsLane`.
- `auditNotification` is skipped on that relay path because it is not in `hooks.only`.
- Local in-process emissions are unaffected by `hooks.only`; the allowlist matters only on relay re-emits.

Why: a single consumer runtime can process more than one lane, so topology-owned hook policy keeps relay behavior explicit in the same place that declares lane consumption.

### Event Lane Network Lifecycle (Auth + Serialization)

```mermaid
sequenceDiagram
    participant P as Producer Runtime
    participant EI as EventLane Interceptor
    participant Q as Queue (Binding)
    participant C as Consumer Runtime
    participant EM as EventManager/Hooks

    P->>EI: emit(event, payload)
    EI->>EI: resolve lane + binding
    EI->>EI: issue lane JWT (binding.auth signer)
    EI->>EI: serialize payload
    EI->>Q: enqueue { laneId, eventId, payload, authToken, attempts }

    Q->>C: consume(message)
    C->>C: verify lane JWT (lane + eventId + payload hash + time window)
    C->>C: deserialize payload
    C->>EM: relay emit(event, payload, relay source)
    EM-->>C: hooks execute locally
    C->>Q: ack(message)
```

### Event Lane Message Envelope (What Actually Travels)

When an event is routed through an Event Lane in `mode: "network"`, Runner wraps it in an internal transport envelope.

Wire payload (simplified):

```json
{
  "id": "uuid",
  "laneId": "app.lanes.notifications",
  "eventId": "app.events.notificationRequested",
  "payload": "{\"userId\":\"u1\",\"channel\":\"email\"}",
  "source": { "kind": "runtime", "id": "app" },
  "createdAt": "2026-02-28T12:00:00.000Z",
  "attempts": 0
}
```

Field intent:

- `payload`: serialized event data string (not raw object)
- `attempts`: transport-managed retry counter
- `laneId` + `eventId`: routing and relay target
- `source`: provenance for diagnostics/behavior

Delivery lifecycle:

1. Producer emits event -> Runner intercepts and enqueues envelope with `attempts: 0`.
2. Consumer dequeues -> queue adapter increments to current delivery attempt (`attempts + 1`) before handler path.
3. On failure with retries left according to the lane binding `maxAttempts` -> message is requeued with updated `attempts`.
4. On final failure (`attempts >= binding.maxAttempts`) -> `nack(false)` and broker policy (for example DLQ) decides final settlement.

Important boundary:

- `attempts` is transport metadata, not business payload. Application code should not set or depend on it directly.
- `id` is a stable message correlation id, preserved across RabbitMQ retries. Each broker delivery has independent settlement ownership. Call `ack(id)` / `nack(id)` inside the consumer handler so overlapping deliveries with the same id settle on their originating channel. Outside that handler, settlement is allowed only when the id identifies a single pending delivery; ambiguous ids fail immediately. Stale handlers cannot settle a redelivery after recovery.
- Delivery remains at least once: publishing a retry and acknowledging its original are separate broker operations. Make consumer effects idempotent or deduplicate them in the application.

### RabbitMQ Notes and Operational Knobs

For production, swap `MemoryEventLaneQueue` for `RabbitMQEventLaneQueue`. It supports practical operational controls:

- `prefetch`: consumer back-pressure per worker
- `maxAttempts` + `retryDelayMs`: retry policy at lane binding level
- `publishConfirm`: wait for broker publish confirmations (recommended for durability); publishers also pause new sends while the AMQP channel buffer is waiting to drain
- `reconnect`: connection/channel recovery policy for broker drops
- `queue.deadLetter`: dead-letter policy wiring on queue declaration

RabbitMQ event envelopes are limited to 16 MiB of UTF-8, including payload,
context, and envelope metadata. Enqueue reserves a small amount of space for
the retry counter. A retry that cannot fit is settled without requeueing.

```typescript
import { RabbitMQEventLaneQueue } from "@bluelibs/runner/node";

new RabbitMQEventLaneQueue({
  url: process.env.RABBITMQ_URL,
  queue: {
    name: "runner.notifications",
    durable: true,
    deadLetter: {
      queue: "runner.notifications.dlq",
      exchange: "",
      routingKey: "runner.notifications.dlq",
    },
  },
  publishConfirm: true,
  reconnect: {
    enabled: true,
    maxAttempts: 10,
    initialDelayMs: 200,
    maxDelayMs: 2000,
  },
});
```

> **runtime:** "publishConfirm: true. Because 'the broker probably got it' is not a delivery guarantee."

## RPC Lanes in Network Mode

Use RPC Lanes when one Runner needs to call another Runner and wait for the result. The caller awaits a response; the routing decision (local vs. remote) is made by the active profile's `serve` list.

HTTP client transport options:

- `client: "fetch"` uses the universal `createHttpClient` path and works in any `fetch` runtime.
- `client: "mixed"` and `client: "smart"` are Node-only presets from `@bluelibs/runner/node`, intended for streaming and multipart flows.
- Runner no longer exposes a global `resources.httpClientFactory`; create clients explicitly or use `r.rpcLane.httpClient(...)` for communicator resources.

### Quick Start

```typescript
import { r, tags } from "@bluelibs/runner";
import { rpcLanesResource } from "@bluelibs/runner/node";

// 1. Define a lane
const billingLane = r.rpcLane("billing-lane").build();

// 2. Tag the task for lane routing
const chargeCard = r
  .task("billing.tasks.chargeCard")
  .tags([tags.rpcLane.with({ lane: billingLane })])
  .run(async (input: { amount: number }) => ({
    ok: true,
    amount: input.amount,
  }))
  .build();

// 3. Create a communicator for the remote side
const billingCommunicator = r
  .resource("app.resources.billingCommunicator")
  .init(
    r.rpcLane.httpClient({
      client: "mixed",
      baseUrl: process.env.BILLING_RPC_URL as string,
      auth: { token: process.env.RUNNER_RPC_TOKEN as string }, // exposure HTTP auth
    }),
  )
  .build();

// 4. Wire topology: who serves what, and which communicator reaches each lane
const topology = r.rpcLane.topology({
  profiles: {
    api: { serve: [] },
    billing: { serve: [billingLane] },
  },
  bindings: [{ lane: billingLane, communicator: billingCommunicator }],
});

// 5. Register and run
const app = r
  .resource("app")
  .register([
    chargeCard,
    billingCommunicator,
    rpcLanesResource.with({
      profile: "api",
      topology,
      mode: "network",
    }),
  ])
  .build();
```

**What you just learned**: RPC lane definition, task tagging, communicator wiring, and profile-based serve routing — the full RPC Lane pattern.

### Serializer Override

`rpcLanesResource` uses `resources.serializer` by default. When an RPC boundary
needs different serializer registrations or stricter deserialization policy, you
can fork the built-in serializer resource and point RPC lanes at that configured
fork.

Register the configured serializer entry in the app yourself, then pass that
bare serializer resource definition to `rpcLanesResource.with({ serializer: ... })`.
You can also skip the fork and define a dedicated serializer resource that
returns `new Serializer({...})` directly.

```typescript
import { resources, r, Serializer } from "@bluelibs/runner";
import { rpcLanesResource } from "@bluelibs/runner/node";

const customRpcSerializer = r
  .resource("customRpcSerializer")
  .init(
    async () =>
      new Serializer({
        symbolPolicy: "well-known-only",
        allowedTypes: ["Date", "Map"],
        maxDepth: 64,
      }),
  )
  .build();

const rpcSerializer = resources.serializer.fork("app.resources.rpcSerializer");
const rpcSerializerEntry = rpcSerializer.with({
  symbolPolicy: "well-known-only",
  types: ["Date", "Map"],
  maxDepth: 64,
});

const app = r
  .resource("app")
  .register([
    customRpcSerializer,
    rpcSerializerEntry,
    rpcLanesResource.with({
      profile: "api",
      topology,
      mode: "network",
      serializer: rpcSerializer,
    }),
  ])
  .build();
```

What this affects:

- RPC lane HTTP exposure request/response serialization
- `x-runner-context` header encoding/decoding for RPC lanes
- `local-simulated` serializer roundtrip boundaries

Keep the client and server in sync:

- If your communicator resource also crosses HTTP using Runner serializer semantics, inject the same serializer there too.
- A custom server-side serializer does not magically change an already-built communicator resource on the caller side.

### Routing Branches (`mode: "network"`)

| Condition                             | Result                                 |
| ------------------------------------- | -------------------------------------- |
| lane is in active profile `serve`     | execute locally                        |
| lane is not in active profile `serve` | execute remotely via lane communicator |
| task/event is not lane-assigned       | use normal local Runner path           |

> **Note:** RPC-routed tasks skip caller-side task middleware by default unless lane policy explicitly allowlists it. `identityChecker` is the built-in exception and is always retained, because identity gates are authorization boundaries. `subtree.tasks.identity` follows the same rule because Runner synthesizes subtree task identity gates as `identityChecker` middleware entries.
> **runtime:** "Serve it or ship it. There is no 'maybe call the other service.'"

### RPC Lane Network Lifecycle (Routing + Exposure + Lane Auth)

```mermaid
sequenceDiagram
    participant CR as Caller Runtime
    participant RL as RpcLane Router
    participant CM as Communicator
    participant EX as RPC Exposure Server
    participant SR as Serving Runtime

    CR->>RL: runTask/runEvent (lane-assigned)
    RL->>RL: is lane in active profile serve?
    alt Served locally
      RL->>SR: execute locally
      SR-->>CR: result
    else Routed remotely
      RL->>RL: build headers (lane JWT + allowlisted async contexts)
      RL->>CM: communicator.task/event(...) with retries
      CM->>EX: HTTP request to /__runner/*
      EX->>EX: exposure auth + allow-list check
      EX->>EX: verify lane JWT (lane + target id + payload hash + time window)
      EX->>SR: execute task/event
      SR-->>EX: serialized result
      EX-->>CM: HTTP response
      CM-->>CR: result
    end
```

### Upgrading from 6.10

**JWT-signed network RPC.** In 6.10 the request digest hashes the JSON body
concatenated with the forwarded async-context header. In 6.11 the digest binds
the body and context as separate values. The server verifies the digest against
the received JSON before deserialization. A 6.10 peer and a 6.11 peer compute
different digests for the same request, so upgrade the signed callers and
servers together. This applies with or without `replayProtection`. For raw or
multipart uploads, use a separate lane with `binding.auth: { mode: "none" }`
and enforce access through `exposure.http.auth`.

**Default retries.** Lane-routed network calls without `retry.maxAttempts`
make one total attempt in 6.11. In 6.10 they could make up to three. A timeout
or lost reply can follow a committed remote effect. To keep the previous
budget on a binding that carries idempotent or deduplicated operations, set
`retry: { maxAttempts: 3 }`. A configured attempt count continues to apply to
replayable calls. Lane-routed uploads are single-attempt calls.

### Retry Policy

RPC calls make one attempt by default. A lost response can follow a successful remote execution. Set a higher `retry.maxAttempts` for operations that are idempotent or have application-level deduplication. A catalog lane that serves idempotent lookups can opt in.

```typescript
const topology = r.rpcLane.topology({
  profiles: { api: { serve: [] } },
  bindings: [
    {
      lane: catalogLane,
      communicator: catalogCommunicator,
      retry: {
        maxAttempts: 3, // for idempotent catalog lookups
        totalTimeoutMs: 5_000, // all attempts and delays share this budget
        delayMs: 250, // fixed delay, or (attempt, error) => ms
        // retryIf: (error) => ..., // custom classifier
      },
    },
  ],
});
```

Rules:

- Retries apply in `network` mode only, to lane-routed (non-served) calls.
- The default classifier retries connection failures, client timeouts, and transport-level `HTTP_ERROR` failures with HTTP status 408, 429, 502, 503, or 504. Structured receipt failures terminate the call under the default classifier, including `503 RPC_RECEIPT_UNAVAILABLE` and both `409` receipt responses.
- Typed domain errors, other 4xx/5xx statuses, and malformed responses are never retried by default because the server returned a definitive answer; repeating the call is a business decision. Caller aborts are a separate, non-response cancellation condition and are also never retried by default. Use task middleware (`retry`, `circuitBreaker`, `fallback`) for response failures that need business-aware retries.
- The default delay is exponential backoff with jitter starting at 100ms.
- `maxAttempts` includes the first attempt and defaults to `1`. Existing bindings that rely on automatic retries can restore them by setting `maxAttempts` explicitly.
- Client `timeoutMs` limits each buffered HTTP attempt, including JSON and browser multipart uploads. Optional `retry.totalTimeoutMs` limits the entire communicator call across attempts and delays; it is a positive integer up to `2147483647` milliseconds. Without it, the policy adds no overall deadline. Caller cancellation interrupts the call budget and retry delays.
- HTTP `Retry-After` on transport errors sets a minimum retry delay: Runner waits for the larger of that value and `delayMs`. The overall budget still applies.
- A budget rejects even if a custom communicator ignores its signal, but it cannot undo work already running remotely. For smart-client stream responses, the call budget ends when the response stream is returned; stream consumption needs its own cancellation policy.

Lane-routed upload calls (raw readable streams and multipart Node files) make a
single transport attempt, because an upload source may already be consumed. The configured `totalTimeoutMs` still applies to that attempt.
When using `createRetryingRpcLaneCommunicator` directly, use `maxAttempts: 1`
for non-replayable inputs such as streams.

Built-in HTTP clients cap buffered responses at 16 MiB. Set `maxResponseBytes` on the client or on `r.rpcLane.httpClient(...)` to change this limit. Oversized responses fail with `RESPONSE_TOO_LARGE` before deserialization. Node streams returned directly to the caller have their own consumption policy.

## Common Patterns

### Command via RPC, then Propagate via Event Lane

A typical microservice boundary: the API calls billing synchronously (RPC Lane), and billing broadcasts the result asynchronously (Event Lane) for downstream projections.

```typescript
// API service: calls billing via RPC Lane, waits for result
const result = await runTask(chargeCard, { amount: 42 });

// Billing service hook: after charging, emits domain event via Event Lane
// -> order service, analytics workers, and audit consumers pick it up asynchronously
const onCardCharged = r
  .hook("billing.hooks.onCardCharged")
  .on(chargeCardCompleted)
  .run(async (event) => {
    await emitEvent(cardCharged, {
      orderId: event.data.orderId,
      amount: event.data.amount,
    });
  })
  .build();
```

### Multi-Worker Prefetch Topology

Multiple worker processes consume from the same queue. Each worker gets `prefetch` messages at a time, providing natural back-pressure.

```typescript
const topology = r.eventLane.topology({
  profiles: {
    api: { consume: [] },
    worker: { consume: [{ lane: emailLane }, { lane: smsLane }] },
  },
  bindings: [
    { lane: emailLane, queue: emailQueue, prefetch: 16 },
    { lane: smsLane, queue: smsQueue, prefetch: 4 },
  ],
});
// Deploy N worker instances — each gets its own prefetch window
```

### Progressive Profile Expansion

Start with one profile that does everything, then split as traffic grows. Bindings stay the same — only the profile assignment changes per deployment.

```typescript
// Phase 1: monolith — one profile consumes all lanes
const topology = r.eventLane.topology({
  profiles: {
    mono: { consume: [{ lane: emailLane }, { lane: analyticsLane }] },
  },
  bindings: [
    { lane: emailLane, queue: emailQueue },
    { lane: analyticsLane, queue: analyticsQueue },
  ],
});

// Phase 2: split workers — add profiles, same bindings
const topology = r.eventLane.topology({
  profiles: {
    emailWorker: { consume: [{ lane: emailLane }] },
    analyticsWorker: { consume: [{ lane: analyticsLane }] },
  },
  bindings: [
    { lane: emailLane, queue: emailQueue },
    { lane: analyticsLane, queue: analyticsQueue },
  ],
});
```

## DLQ, Retries, and Failure Ownership

Keep responsibilities clearly separated:

**Transport-level (lane binding + broker config):**

- Event lanes: `maxAttempts` + `retryDelayMs` at the lane binding level control retry budget before final failure
- RPC lanes: `retry` at the binding level controls sync-call retries (one attempt by default; the classifier selects transport failures when retries are enabled). There is no DLQ for synchronous calls — the last error is thrown to the caller
- DLQ behavior is **broker/queue-policy owned**
- Runner settles final consumer failure with `nack(false)` — it does **not** manually publish to a DLQ queue
- If your queue has no dead-letter configuration, a final `nack(false)` discards the message per broker behavior

**Business-level (task/hook middleware + domain logic):**

- Use task middleware (`retry`, `circuitBreaker`, `fallback`) for business-level resilience
- Use domain compensation patterns for recovery flows

> **runtime:** "Retry at the transport layer. Compensate at the business layer. Panic at the ops layer."

## Testing Lanes

### Unit Tests: `transparent` Mode

Use `transparent` mode when you want to test business logic without transport noise. Lane assignments are present but transport is completely bypassed — hooks run locally as if no lane existed.

```typescript
import { r, run } from "@bluelibs/runner";
import { eventLanesResource } from "@bluelibs/runner/node";

// Assuming: myEvent and myHook are defined elsewhere
const app = r
  .resource("app")
  .register([
    myEvent,
    myHook,
    eventLanesResource.with({
      profile: "test",
      mode: "transparent",
      topology: r.eventLane.topology({
        profiles: { test: { consume: [] } },
        bindings: [],
      }),
    }),
  ])
  .build();

const { emitEvent, dispose } = await run(app);
await emitEvent(myEvent, { userId: "u1" }); // hooks run locally, no queue involved
await dispose();
```

### Boundary Tests: `local-simulated` Mode

Use `local-simulated` when you want to verify that your event payloads survive serialization. This catches issues with Dates, RegExp, class instances, and other non-JSON-safe types before they hit production.

When binding auth is configured (`binding.auth`), `local-simulated` also enforces JWT signing+verification so local simulation tests both payload shape and lane security behavior.

`local-simulated` uses the same lane-auth contract shape as `network`: tokens are bound to lane id plus the concrete target id (`eventId` / `taskId`) and serialized payload hash. This means local simulation catches wrong-target and tampered-payload auth failures too, not just serializer issues.

```typescript
eventLanesResource.with({
  profile: "test",
  mode: "local-simulated",
  topology: r.eventLane.topology({
    profiles: { test: { consume: [] } },
    bindings: [],
  }),
});
```

### Integration Tests: `MemoryEventLaneQueue`

Use `MemoryEventLaneQueue` for full lane routing tests without external infrastructure. This exercises the real enqueue/consume/relay path in-process.

```typescript
import { r, run } from "@bluelibs/runner";
import {
  eventLanesResource,
  MemoryEventLaneQueue,
} from "@bluelibs/runner/node";

const lane = r.eventLane("test-lane").build();
const queue = new MemoryEventLaneQueue();

const topology = r.eventLane.topology({
  profiles: { test: { consume: [{ lane: lane }] } },
  bindings: [{ lane, queue }],
});

// Assuming: myEvent and myHook are defined elsewhere
const app = r
  .resource("app")
  .register([
    myEvent,
    myHook,
    eventLanesResource.with({ profile: "test", topology, mode: "network" }),
  ])
  .build();

const { emitEvent, dispose } = await run(app);
await emitEvent(myEvent, { userId: "u1" }); // enqueues, consumes, relays, hooks run
await dispose();
```

## Debugging

When things go sideways, start with verbose mode:

```typescript
const runtime = await run(app, { debug: "verbose" });
```

This enables Event Lanes routing diagnostics. Look for these entries:

| Diagnostic                       | Meaning                                                                  |
| -------------------------------- | ------------------------------------------------------------------------ |
| `event-lanes.enqueue`            | Event was intercepted and enqueued to the lane's queue                   |
| `event-lanes.relay-emit`         | Consumer dequeued and re-emitted the event locally                       |
| `event-lanes.skip-inactive-lane` | The delivery's lane is inactive on this queue (nacked without requeue) |

Enqueue and relay entries include the same `messageId` for correlation.

If you see `skip-inactive-lane`, check that every worker sharing the broker queue has the same lane bindings and consumes every lane routed there.

## Pros and Cons by Mode

| Mode              | Pros                                                                                              | Cons                                    | Misuse Warning                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------- |
| `network`         | true transport behavior, real queue/communicator integration, realistic failure surfaces          | infra required, slower local loop       | Do not skip this mode before production rollout                |
| `transparent`     | fastest local feedback, zero transport dependencies, queues/communicators not required to resolve | hides serialization and network effects | Do not treat passing transparent tests as transport validation |
| `local-simulated` | tests serializer boundary and relay paths locally, queues/communicators not required to resolve   | no real network or broker behavior      | Do not assume retry/DLQ behavior from local simulation         |

Key rules:

- `mode` is authoritative and sits above topology/profile routing.
- In `transparent` and `local-simulated`, profile routing (`consume`/`serve`) does not start network consumers/servers, but those entries can still declare lane presence and relay hook policy.
- Only `network` uses queue/communicator bindings for remote routing.

## Security and Exposure

RPC lane HTTP exposure is available through `rpcLanesResource.with({ exposure: { http: ... } })` in `mode: "network"` only. Attempting to use `exposure.http` in other modes fails fast at startup. Exposure HTTP starts only when the active profile resolves at least one served RPC task/event endpoint; if `exposure.http` is configured but nothing is served, startup skips exposure and logs `rpc-lanes.exposure.skipped`.

Security defaults:

- Exposure remains **fail-closed** unless you explicitly configure otherwise
- Always configure `http.auth` with a token or a validator task (edge gate)
- Run behind trusted network boundaries and infrastructure gateway controls (rate-limits, network policy)
- Keep anonymous exposure disabled unless explicitly needed
- Exposure HTTP bootstrap is `listen`-based; custom `http.Server` injection is not part of the contract
- Override `rpcLanesResource.serializer` when this transport boundary needs a stricter or differently-registered serializer than the rest of the app

There are two independent security layers:

1. **Exposure HTTP auth** (`exposure.http.auth`) controls who can hit `POST /__runner/task/...` and `POST /__runner/event/...`.
2. **Lane JWT auth** (`binding.auth`) controls lane-authorized produce/consume behavior.

`auth.allowAnonymous` affects only the first layer. It allows unauthenticated access when no token or auth validators are configured, but it does not widen the exposure allow-list. Reachability still comes only from served RPC lanes.

You usually want both.

```typescript
const activeProfile = (process.env.RUNNER_PROFILE as "api" | "billing") ?? "api";
const billingLane = r.rpcLane("billing-lane").build();
const topology = r.rpcLane.topology({
  profiles: {
    api: { serve: [] },
    billing: { serve: [billingLane] },
  },
  bindings: [
    {
      lane: billingLane,
      communicator: billingCommunicator,
      auth: {
        mode: "jwt_asymmetric",
        algorithm: "EdDSA",
        privateKey: process.env.BILLING_PRIVATE_KEY as string,
        publicKey: process.env.BILLING_PUBLIC_KEY as string,
      },
    },
  ],
});

rpcLanesResource.with({
  profile: activeProfile,
  topology,
  mode: "network",
  exposure: {
    http: {
      basePath: "/__runner",
      listen: { port: 7070 },
      auth: { token: process.env.RUNNER_RPC_TOKEN as string }, // HTTP edge gate
    },
  },
});
```

Binding auth (JWT):

- JWT mode is configured only at `binding.auth`.
- Supported modes: `none`, `jwt_hmac`, `jwt_asymmetric`.
- `local-simulated` enforces auth when configured (it does not bypass lane JWT checks).
- Lane JWTs are target-bound and time-bound: Runner signs lane id, capability, target kind/id, payload hash, `iat`, and `exp`.
- Signed RPC requests bind the original JSON body and async-context header separately. Upgrade signed RPC peers together. For raw and multipart task uploads, use exposure-level HTTP authentication on a dedicated lane without binding-level JWT auth. See [the HTTP policy](REMOTE_LANES_HTTP_POLICY.md#authentication) for the wire format.
- RPC tokens default to `tokenTtlMs: 60_000`. Queued event tokens use `messageTtlMs`, then an explicitly configured `tokenTtlMs`, then a 24-hour default. `messageTtlMs` must be a positive safe integer in milliseconds. For example, `auth: { secret: process.env.LANE_SECRET, messageTtlMs: 3_600_000 }` permits an hour of queue backlog and retries. This token lifetime is separate from RabbitMQ `queue.messageTtl`, which controls broker retention.
- Choose queued token lifetime for the longest expected backlog/retry window and retain verification keys for that period when rotating them. Longer validity also permits longer replay of a captured envelope. Expiry remains enforced; already issued expired tokens are not extended by changing configuration.
- Runner validates lane JWT signature and claims on each receive path. An unexpired token remains usable for its bound request unless the receiving RPC binding requires a durable receipt.
- Event-lane consumers reject permanent poison immediately (`nack(false)`) for invalid auth, unknown events, wrong-lane events, and payload parse/deserialization failures.
- For asymmetric mode (`jwt_asymmetric`), producers sign with **private keys**, consumers verify with **public keys**.
- This principle is identical for RPC and Event Lanes.

> **Note:** Lane JWTs are bearer auth tokens with bounded validity. Verification proves the token is authentic, unexpired, and bound to the expected lane/target/payload.

Asymmetric JWT should prove these two properties in your setup:

1. **Producer cannot produce with only public key material**.
2. **Consumer cannot verify with only private key material**.

```typescript
// Producer profile (not serving lane): needs signer material (private key)
const producerTopology = r.rpcLane.topology({
  profiles: { api: { serve: [] } },
  bindings: [
    {
      lane: billingLane,
      communicator: billingCommunicator,
      auth: {
        mode: "jwt_asymmetric",
        privateKey: process.env.BILLING_PRIVATE_KEY as string,
      },
    },
  ],
});

// Consumer profile (serving lane): needs verifier material (public key)
const consumerTopology = r.rpcLane.topology({
  profiles: { billing: { serve: [billingLane] } },
  bindings: [
    {
      lane: billingLane,
      communicator: billingCommunicator,
      auth: {
        mode: "jwt_asymmetric",
        publicKey: process.env.BILLING_PUBLIC_KEY as string,
      },
    },
  ],
});
```

Fail-fast proof snippets (recommended in integration tests):

```typescript
// 1) Producer with only public key -> signer missing (cannot mint lane token)
await expect(run(producerAppWithPublicKeyOnly)).rejects.toMatchObject({
  name: "remoteLanes-auth-signerMissing",
});

// 2) Consumer with only private key -> verifier missing (cannot verify lane token)
await expect(run(consumerAppWithPrivateKeyOnly)).rejects.toMatchObject({
  name: "remoteLanes-auth-verifierMissing",
});
```

Event Lane parity example (same asymmetric role split):

```typescript
const activeProfile = (process.env.RUNNER_PROFILE as "api" | "worker") ?? "api";
const notificationsLane = r.eventLane("notifications-lane").build();
const topology = r.eventLane.topology({
  profiles: {
    api: { consume: [] }, // producer profile
    worker: { consume: [{ lane: notificationsLane }] }, // consumer profile
  },
  bindings: [
    {
      lane: notificationsLane,
      queue: new MemoryEventLaneQueue(),
      auth: {
        mode: "jwt_asymmetric",
        privateKey: process.env.EVENTS_PRIVATE_KEY as string, // producer path
        publicKey: process.env.EVENTS_PUBLIC_KEY as string, // consumer path
      },
    },
  ],
});

eventLanesResource.with({
  profile: activeProfile,
  topology,
  mode: "network",
});
```

`local-simulated` note:

- Auth is still enforced.
- Auth is target-bound to the concrete task/event id and serialized payload hash.
- For `jwt_asymmetric`, the same runtime signs and verifies during simulation, so binding auth must provide both sides of material.
- Event lane `asyncContexts` allowlist still applies in `local-simulated` (default `[]`, so no implicit forwarding).
- RPC lane `asyncContexts` allowlist still applies in `local-simulated` (default `[]`, so no implicit forwarding).
- RPC-routed task middleware still follows the same filter rules in `local-simulated`: caller-side middleware is skipped by default, but `identityChecker` and therefore `subtree.tasks.identity` remain enforced.

### Replay Protection for Signed RPC

Set `replayProtection: true` on a JWT-authenticated RPC binding in both producer
and receiver topologies. Configure `exposure.http` on each serving profile.
Supply your own registered `exposure.requestReceiptStore` resource implementing
`RpcLaneRequestReceiptStore` from `@bluelibs/runner/node`. All receiver replicas
for a deployment share the same durable receipt namespace.

Each logical call signs a fresh request ID alongside its JSON body and forwarded
context. Transport retries reuse that ID. A receiver verifies HTTP authorization,
the lane signature, and the request digest. It then atomically claims admission
before deserializing the body or executing the task or event. The store checks
the signed five-minute request window using its own clock and
permits up to 30 seconds of sender clock lead. The JWT validity window also
applies.

The first durable claim lets the call proceed. A repeated request returns
`409 RPC_REQUEST_DUPLICATE`. Reusing an ID for a different authenticated target
or digest returns `409 RPC_REQUEST_ID_CONFLICT`. A receipt-store failure returns
`503 RPC_RECEIPT_UNAVAILABLE`. Store the claim for the full request window even
if the worker fails or stops. A timeout or duplicate response can leave the task's
business outcome unknown. Use application-level reconciliation if the caller
needs to recover its result.

Replay protection applies to network-mode RPC. RPC bindings that omit it rely
on the application's own idempotency if retries are enabled. Queued Event Lanes continue to accept broker
redeliveries.

## Migration Notes (v6)

Legacy pre-lane event routing (`events` + `emit` + `eventDeliveryMode`) is removed in v6. Here's what replaces it:

| Legacy pre-lane pattern                  | v6 replacement                                          |
| ---------------------------------------- | ------------------------------------------------------- |
| `remoteResource.with({ events: [...] })` | `eventLanesResource.with({ topology, profile })`        |
| `remoteResource.with({ emit: [...] })`   | Assign events with `r.eventLane(...).applyTo([...])`    |
| `eventDeliveryMode: "queue"`             | Event Lanes `mode: "network"` with queue binding        |
| Sync remote task calls                   | RPC Lanes `mode: "network"` with communicator binding   |

Transport/wire details for HTTP RPC are in [REMOTE_LANES_HTTP_POLICY.md](./REMOTE_LANES_HTTP_POLICY.md).

## Troubleshooting Checklist

When routing does not behave as expected, check in this order:

1. **Lane binding exists** for each lane-assigned definition used in `network` mode.
2. **Active profile includes expected lanes** — `consume` for event workers, `serve` for RPC servers.
3. **Queue/communicator dependencies resolve** in the runtime container.
4. **Runtime mode is what you think it is** — `transparent` and `local-simulated` bypass network routing entirely.
5. **Queue dead-letter policy is configured** if you expect failed messages in a DLQ.
6. **Debug mode is on** — `run(app, { debug: "verbose" })` shows lane routing diagnostics.

## Reference Contracts

### Core Guard Rails

- Lane ids must be non-empty strings.
- Reuse the exact same lane definition object across `profiles` and `bindings`; repeating the same lane id with different lane instances fails fast.
- Event definitions must not end up routed through both lane systems (`eventLane` + `rpcLane`).
- A definition cannot be assigned to two different lanes in the same lane system.
- `applyTo` supports either:
  - A list of explicit targets (definitions or id strings), validated against container definitions and failing fast on invalid type/id.
  - A predicate function that is evaluated against container definitions at runtime.
- Deprecated `tags.eventLane` and `tags.eventLaneHook` fail fast at startup.
- `transactional + eventLane.applyTo(...)` is invalid.
- `transactional + parallel` is invalid.

### Event Lane Contract

| Concept          | API                                                              |
| ---------------- | ---------------------------------------------------------------- |
| Lane definition  | `r.eventLane("...").asyncContexts([...]).applyTo([...])` or `r.eventLane("...").asyncContexts([...]).applyTo((event) => boolean)` |
| Topology         | `r.eventLane.topology({ profiles, bindings })`                   |
| Profile consume  | `profiles[profile].consume: [{ lane, hooks?: { only?: hook[] } }]` |
| Binding          | `{ lane, queue, auth?, prefetch?, maxAttempts?, retryDelayMs? }` |
| Runtime resource | `eventLanesResource.with({ profile, topology, mode? })`          |

### RPC Lane Contract

| Concept            | API                                                              |
| ------------------ | ---------------------------------------------------------------- |
| Lane definition    | `r.rpcLane("...").asyncContexts([...]).applyTo([...])` or `r.rpcLane("...").asyncContexts([...]).applyTo((taskOrEvent) => boolean)` |
| Task/event tagging | `tags.rpcLane.with({ lane })`                            |
| Topology           | `r.rpcLane.topology({ profiles, bindings })`                     |
| Profile serve      | `profiles[profile].serve: lane[]`                                |
| Binding            | `{ lane, communicator, auth?, allowAsyncContext?, retry? }`      |
| Runtime resource   | `rpcLanesResource.with({ profile, topology, serializer?, mode?, exposure? })` |

Node-side allow-list helper:
`computeRpcLaneAllowList(store)` inspects active `rpcLanesResource` runtime values and returns the effective served task/event ids plus async-context policy maps. It is mainly useful for custom exposure or discovery integrations that need the same allow-list view Runner's built-in HTTP exposure uses.

### Communicator Contract

| Method            | Signature                            | Required           |
| ----------------- | ------------------------------------ | ------------------ |
| `task`            | `(id, input?) => Promise<unknown>`   | Yes (for task RPC) |
| `event`           | `(id, payload?) => Promise<void>`    | Optional           |
| `eventWithResult` | `(id, payload?) => Promise<unknown>` | Optional           |

Custom communicators participate in opted-in retries by throwing `RemoteLaneTransportError` (exported from `@bluelibs/runner`) for transport failures. Use `createRetryingRpcLaneCommunicator` to wrap any communicator with a retry policy outside lanes, and `isRetryableRemoteLaneError` to compose custom `retryIf` classifiers.
