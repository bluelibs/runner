# Durable Workflows — Token-Friendly Reference

Successful workflows support [history retention and collection](DURABLE_RETENTION.md). Runner events can trigger workflows through the [durable event bridge](DURABLE_EVENTS.md).

← [Full documentation](./DURABLE_WORKFLOWS.md)

---

Node-only: `@bluelibs/runner/node`. Workflows are tasks with checkpoints — on wake-up, they **re-run from top** and fast-forward via cached step results.

## Mental Model

```
First Run:   step1 → step2 → sleep → waitForSignal → step3
              saved   saved  saved     waiting        (not yet)

Resume:      step1 → step2 → sleep → waitForSignal → step3
              cached  cached cached    cached        executes
```

**Rule**: Side effects inside `step()`. Anything outside can run multiple times.

## Quick Setup

```ts
import { r, run } from "@bluelibs/runner";
import { resources, tags } from "@bluelibs/runner/node";

const durable = resources.memoryWorkflow.fork("app-durable");
const durableSerializer = resources.serializer.fork("app-durable-serializer");
const durableRegistration = durable.with({
  serializer: durableSerializer, // optional resource, not instance
  timers: { enabled: true },
  recovery: { onStartup: true },
});

const workflow = r
  .task("my-workflow")
  .dependencies({ durable })
  .tags([tags.durableWorkflow.with({ category: "orders" })])
  .run(async (input, { durable }) => {
    const d = durable.use();
    await d.step("validate", async () => {
      /* ... */
    });
    return { ok: true };
  })
  .build();

const app = r
  .resource("app")
  .register([resources.durable, durableRegistration, workflow])
  .build();

const runtime = await run(app);
const durableRuntime = runtime.getResourceValue(durable);
```

**Queue mode for memory** (optional, tests production-like topology):

- No `queue` → executions run directly/synchronously
- `queue: { consume: true }` → work dispatched through `MemoryQueue` + `DurableWorker`

**Serializer override** (optional):

- `serializer` expects a serializer resource definition
- default is `resources.serializer`
- for `memoryWorkflow`, it affects persisted `filePath` snapshots
- for `sqliteWorkflow`, it affects SQLite payloads
- for `postgresWorkflow` and `redisWorkflow`, it affects store + bus payloads

## DurableContext API

```ts
const d = durable.use();

// Properties
d.executionId; // string
d.attempt; // number
```

### step()

```ts
// Basic — runs once, cached on replay
const order = await d.step("validate", async () => {
  return await db.orders.find(input.orderId);
});

// Cancellation-aware
await d.step("ship", async ({ signal }) => {
  signal.throwIfAborted();
  return await shippingApi.createLabel(orderId, { signal });
});

// With options
await d.step("charge", { retries: 3, timeout: 30_000 }, async () => {
  return await payments.charge(customerId, amount);
});

// With compensation (rollback)
const reservation = await d
  .step("reserve-inventory")
  .up(async () => inventory.reserve(items))
  .down(async (res) => inventory.release(res.reservationId));

const payment = await d
  .step("charge-payment")
  .up(async () => payments.charge(customerId, amount))
  .down(async (p) => payments.refund(p.chargeId));
```

Step callbacks receive `{ signal: AbortSignal }`. Replay hits return cached results and do not re-run the callback.
Cancellation-driven aborts do not consume step retries.

### sleep()

```ts
await d.sleep(60_000); // 1 minute
await d.sleep(60_000, { stepId: "delay" }); // With stable ID
```

Timer persisted in store. Survives process restart.

### waitForSignal()

```ts
const outcome = await d.waitForSignal(Paid, { timeoutMs: 86_400_000 });

if (outcome.kind === "timeout") {
  // Handle timeout
} else {
  // outcome.kind === "signal"
  console.log(outcome.payload.paidAt);
}

// Without timeout — returns payload directly
const signal = await d.waitForSignal(Paid);
// signal.kind === "signal"
```

| Option      | Effect                                              |
| ----------- | --------------------------------------------------- |
| `timeoutMs` | Changes return to `{ kind: "signal" \| "timeout" }` |
| `stepId`    | Stable ID for replay consistency                    |

### workflow() + waitForExecution()

```ts
// Start child
const childId = await d.workflow("start-payment", processPayment, input, {
  timeout: 300_000, // Child runtime timeout
  idempotencyKey: "order-123-payment", // Optional override
});

// Wait for child
const result = await d.waitForExecution(processPayment, childId, {
  timeoutMs: 60_000,
});

if (result.kind === "timeout") {
  // Handle timeout
} else {
  // result.kind === "completed"
  console.log(result.data);
}
```

Child failures (`failed`, `cancelled`, `compensation_failed`) throw `DurableExecutionError`.
Use the task version that started the target execution. The wait follows explicit continuations after validating the initial workflow key and version.

### switch()

```ts
const route = await d.switch(
  "fulfillment-route",
  order.tier,
  [
    {
      id: "priority",
      match: (tier) => tier === "premium",
      run: async () => {
        await d.step("express-ship", async () => shipping.express(order));
        return "express";
      },
    },
    {
      id: "standard",
      match: (tier) => tier === "standard",
      run: async () => "standard",
    },
  ],
  { id: "fallback", run: async () => "needs-review" }, // runs when no match
);
```

Branch decision persisted. On replay: cached result returned, matchers skipped.

### Runner Event Emission

Use injected Runner event dependencies. The [durable event bridge](DURABLE_EVENTS.md)
checkpoints selected events' hooks and links their executions to the active parent.
Configure `tags.durableEvent.with({ key: "orders.completed" })` for stable event
identity across moves and renames; emission `idempotencyKey` deduplicates caller retries.

`d.emit()` was an incomplete bus-notification feature and has been removed. It
never dispatched Runner hooks or delivered workflow signals. Send workflow signals
with `durable.signal(executionId, Event, payload)`.

### rollback()

```ts
try {
  await d.step("risky", async () => {
    /* ... */
  });
} catch (error) {
  await d.rollback(); // Runs all .down() in reverse order
}
```

### note()

```ts
await d.note("Payment confirmed", { amount: 100, currency: "USD" });
```

Audit collection is disabled by default. `note()` is a no-op while disabled and is replay-safe.

### continueAsNew()

```ts
await d.continueAsNew(nextInput); // never returns
await d.continueAsNew(nextInput, { state: fresh }); // replace carried state
await d.continueAsNew(nextInput, { state: undefined }); // start without state
```

Closes the run as `continued_as_new`, starts a linked successor with fresh steps. State and queued signals carry by default; waits/signals/cancel/pause/resume follow the chain. Restarting a continued run re-runs it from its own input once the chain tip is no longer active and requires store lock support. Its paused tip cannot then resume. Finish signal handlers first.

### setState() / replaceState() / getState()

```ts
await d.replaceState<Counter>({ page: 0, total: 0 }); // wholesale; initializes
await d.setState<Counter>({ page: 2 }); // merge; throws unless state is a plain object
const state = await d.getState<Counter>(); // Counter | undefined
```

One typed record per execution. Each call is a persisted internal step (counts toward `stepCount`), keyed by call order or `{ stepId }`: replay returns historical reads and skips applied writes.

### info()

```ts
const { executionId, attempt, stepCount } = d.info();
```

In-memory attempt info. `stepCount` drives manual chaptering before `continueAsNew()`.

## DurableService API

```ts
const durableRuntime = runtime.getResourceValue(durable);
```

### Execution Control

```ts
// Start (fire-and-track)
const executionId = await durableRuntime.start(task, input);
const executionId = await durableRuntime.start(task, input, {
  timeout: 300_000, // Workflow runtime timeout
  idempotencyKey: "order-123", // Deduplicate starts
  priority: 10, // Higher integers are scheduled first
});

// Start and wait
const result = await durableRuntime.startAndWait(task, input);
const result = await durableRuntime.startAndWait(task, input, {
  timeout: 300_000, // Workflow runtime timeout
  waitTimeout: 30_000, // Caller wait bound
});
// result = { durable: { executionId }, data }

// Wait for existing execution
const result = await durableRuntime.wait(executionId, { timeout: 30_000 });

// Deliver signal
await durableRuntime.signal(executionId, Paid, { paidAt: Date.now() });

// Cancel (cooperative)
await durableRuntime.cancelExecution(executionId, "User requested");

// Pause / resume (run stops advancing; wall-clock timers keep running)
await durableRuntime.pauseExecution(executionId);
await durableRuntime.resumeExecution(executionId);

// Restart terminal/paused run fresh (new id, optional new input)
const rerunId = await durableRuntime.restartExecution(executionId);
const rerunWithInputId = await durableRuntime.restartExecution(executionId, {
  input: next,
});
// { input: undefined } explicitly clears input; omitting input reuses the source input.

// Typed live state read (undefined until first set; throws for unknown id)
const state = await durableRuntime.getState<Counter>(executionId);
```

`priority` is an optional safe integer (negative values allowed, default `0`);
larger values are scheduled first when the store claims ready durable timers.
It does not preempt a running attempt and does not reorder external queue
transport deliveries. Child workflows and schedules accept the same option,
and a schedule propagates its priority to the executions it starts.

Set a workflow-wide default on the `durableWorkflow` descriptor:

```ts
const refund = r
  .task("refund")
  .tags([tags.durableWorkflow.with({ priority: 10 })])
  .run(async (input: RefundInput) => {
    // ...
  })
  .build();
```

An explicit `start(...)`, child workflow, or schedule priority overrides the
descriptor default. With none provided, the descriptor priority applies;
without either, priority is `0`. Existing schedules keep their stored priority
until updated or reconciled with a different declared value.

After `cooldown()` starts, new top-level `start(...)`, `startAndWait(...)`, and
`signal(...)` calls reject, and background durable ownership stops taking new
work. Already-admitted executions can still be observed with `wait(...)`, and
cancellation remains available until final shutdown. If drain still stalls,
Runner can cooperatively
interrupt an active step during the abort window so the execution resumes on the
next runtime instead of being failed.

If a step is actively running, cancellation sets `cancelRequestedAt` immediately, aborts the step signal, and marks the execution `cancelled` once that attempt exits. Sleeping or waiting executions still cancel immediately. Redis control notifications prompt a store read before a worker aborts an attempt.

### Scheduling

```ts
// One-time
await durableRuntime.schedule(task, input, {
  at: new Date("2025-06-01T10:00:00Z"),
});
await durableRuntime.schedule(task, input, { delay: 24 * 60 * 60 * 1000 }); // 24h

// Recurring cron
await durableRuntime.ensureSchedule(task, input, {
  id: "daily-report",
  cron: "0 9 * * *", // 9am daily
  timezone: "UTC",
  priority: 10,
});

// Recurring interval
await durableRuntime.ensureSchedule(task, input, {
  id: "health-check",
  interval: 30_000,
});

// Management
await durableRuntime.pauseSchedule("daily-report");
await durableRuntime.resumeSchedule("daily-report");
const schedule = await durableRuntime.getSchedule("daily-report");
const all = await durableRuntime.listSchedules();
await durableRuntime.updateSchedule("daily-report", {
  cron: "0 10 * * *",
  timezone: "UTC",
});
await durableRuntime.removeSchedule("daily-report");
```

Cron schedules use the process local timezone when `timezone` is omitted. Set an explicit IANA timezone for business-facing wall-clock schedules so DST behavior is predictable.

Use `CronParser.isValid(expression, timezone)` and
`CronParser.getNextRun(expression, from, timezone)` to validate and preview
operator input before creating or updating a schedule.

Resource `schedules` lists reconcile at startup. Removal stops future runs and
preserves past executions. Keep `schedules: []` to retire the last declaration,
or set `scheduleReconciliation: { prune: false }` to keep omitted schedules.
For a deploy job, `durableRuntime.reconcileSchedules({ owner, schedules })`
applies by default. Use `mode: "preview"` to see the plan. Supply
`availableWorkflows` to validate all surviving active schedules against the
planned fleet's exact workflow keys and versions.
[Deployment-Owned Schedules](DURABLE_WORKFLOWS.md#deployment-owned-schedules)

### Durable Workflows Studio

The [Durable Workflows Studio example](../examples/durable-workflows-studio/README.md)
turns these APIs into a live operations UI: overview and health dashboards,
cursor-paged execution history, timelines, workflow trees, signals, audit data,
schedules, and guarded repair actions. It is a reference application, not an
embedded framework dashboard. Authenticate and authorize its operator boundary
for production use. The example includes a tracked
[screenshot gallery](../examples/durable-workflows-studio/docs/shots/).

### Repository (Task-Scoped Queries)

```ts
const repo = durableRuntime.getRepository(task);

const exec = await repo.findOneOrFail({ id: executionId });
const list = await repo.find(
  { status: "completed", createdAt: { $gte: startDate } },
  { sort: { createdAt: -1 }, limit: 20 },
);
const tree = await repo.findTree({ id: parentExecutionId }); // With children
```

### Operator (Admin Actions)

```ts
const detail = await durableRuntime.operator.getExecutionDetail(executionId);
const stuck = await durableRuntime.operator.listStuckExecutions();
const children = await durableRuntime.operator.listChildExecutions(executionId);
const signals = await durableRuntime.operator.listSignals(executionId);
await durableRuntime.operator.forceFail(executionId, "Manual override");
await durableRuntime.operator.skipStep(executionId, "failing-step");
await durableRuntime.operator.editState(executionId, "step-id", newResult);
await durableRuntime.operator.retryRollback(executionId);
```

### Recovery

```ts
const report = await durableRuntime.recover();
```

Runs automatically at startup when `recovery.onStartup: true`.

Enable `recovery: { enabled: true, intervalMs: 5000, batchSize: 100,
concurrency: 10, claimTtlMs: 30000 }` for continuous recovery without worker
restarts. These are the defaults except `enabled` (off). Sweeps page active
metadata, skip live leases/unknown workflows/healthy waits, repair missing wait
timers and lost signal/child wakeups, and resume from saved checkpoints. Claims
suppress repeated queue submissions until expiry; execution leases separately
arbitrate attempts. Failover includes lease expiry (currently 30 seconds), page
traversal, and delivery latency. Keep a timer poller running. Cooldown stops new
admissions; disposal drains accepted submissions.

Built-in stores fence attempt mutations atomically against the execution lease;
late old workers cannot overwrite progress. External effects still need downstream
idempotency. Redis supports cross-process recovery; memory requires the same store
instance and file persistence remains single-process. Existing Redis deployments
must finish execution-index backfill and upgrade all writers before enabling;
the timer index backfills lazily with `HSCAN`. Custom clients need `hscan()`.
Custom stores must implement `withExecutionOwnership`, `hasExecutionLease`,
`getExecutionTimers`, `listExecutionStates`, and renewable locks to enable sweeps;
otherwise construction fails. Legacy custom-store, manual and startup-drain
behavior stays available. See the main guide for the ownership capability contract.

## Timer Processing

Timer configuration uses `timers: { enabled: true, pollIntervalMs: 1000,
concurrency: 10, claimTtlMs: 5000 }`. These are the defaults with a queue;
without a queue the claim default is 30000. Numeric values must be positive
integers. Timers process sleeps, delayed retries, wait timeouts, and scheduled
starts. Queue consumption executes work; recovery finds abandoned executions;
active execution heartbeats are automatic. Keep timers enabled on at least one
process. Disable timers on API processes only when workers sharing the backend
handle them; use a shared queue for API/worker separation.

`polling` is deprecated but supported. Move `polling.interval` to
`timers.pollIntervalMs`; other option names are unchanged. Defined `timers`
fields override corresponding `polling` fields; omitted values inherit legacy
settings, then defaults. Deprecation is surfaced through interface JSDoc,
without runtime warnings.

## Signals

```ts
// Define signal
const Approved = r.event<{ approvedBy: string }>("approved").build();

// Wait in workflow
const outcome = await d.waitForSignal(Approved, { timeoutMs: 86_400_000 });
// outcome = { kind: "signal", payload } | { kind: "timeout" }

// Deliver from webhook/API
await durableRuntime.signal(executionId, Approved, {
  approvedBy: "admin@co.com",
});
```

Send a signal after the workflow registers its matching waiter. Early or
otherwise undeliverable signals throw `errors.durableSignalNotWaitingError`.
Previously buffered signals still drain in FIFO order. Built-in stores also
persist the resume timer with the signal checkpoint, so a timer worker can
dispatch it if the sender stops after commit.

**Signal contract** (optional whitelist):

```ts
tags.durableWorkflow.with({
  signals: [Paid, Refunded], // Only these signal IDs allowed
});
```

**Global workflow admission**:

```ts
tags.durableWorkflow.with({ concurrency: 1 });
tags.durableWorkflow.with({
  concurrency: { windowMs: 60_000, max: 100 },
});
```

- A number caps simultaneously active attempts across every worker sharing the
  durable store.
- `{ windowMs, max }` is a global fixed-window attempt rate limit.
- Retries and resumptions are attempts and are admitted again.
- Deferred attempts keep their durable state and retry through a store-backed
  timer. At least one worker sharing the store must have polling enabled.
- Outcome writes verify ownership of both execution and concurrency leases.
- Numeric limits require store locks with acquire/renew/release; fixed-window
  limits require acquire. Built-in memory and Redis stores support both.

## Child Workflows

```ts
const childId = await d.workflow("start-child", childTask, input);
const result = await d.waitForExecution(childTask, childId, {
  timeoutMs: 60_000,
});
```

- Auto-sets `parentExecutionId`
- Auto-derives `idempotencyKey` from `parentExecutionId + stepId`
- Child `failed`/`cancelled`/`compensation_failed` throws `DurableExecutionError`

## Compensation Pattern

```ts
const processOrder = r
  .task("process-order")
  .dependencies({ durable })
  .run(async (input, { durable }) => {
    const d = durable.use();

    const reservation = await d
      .step("reserve-inventory")
      .up(async () => inventory.reserve(input.items))
      .down(async (res) => inventory.release(res.reservationId));

    const payment = await d
      .step("charge-payment")
      .up(async () => payments.charge(input.customerId, input.amount))
      .down(async (p) => payments.refund(p.chargeId));

    try {
      await d.step("ship-order", async () => shipping.ship(input.orderId));
      return { success: true };
    } catch (error) {
      await d.rollback(); // refund → release, in reverse order
      return { success: false, error: error.message };
    }
  })
  .build();
```

## Scheduling Patterns

### How It Works

```
ensureSchedule(task, input, { id, cron, timezone? })
    → Persists Schedule { id, workflowKey, input, type, pattern, timezone?, active }
    → Computes nextRun
    → Persists Timer { id: "sched:id", fireAt, scheduleId }

Timer Processing (when timers.enabled: true)
    → claimReadyTimers(now, availableSlots, workerId, claimTtlMs)
      claims only as many ready timers as this worker can process now
    → handleScheduledTaskTimer()
        → Create execution (idempotencyKey: "timer:sched:ID:fireAt")
        → kickoffExecution() → run workflow
        → reschedule() → compute next run, persist new timer
```

**Properties**:

- Idempotent — safe to call on every boot
- Crash-safe — schedule + timer in store
- Deduped — same tick uses same `idempotencyKey`
- Backpressured — polling drains ready timers in bounded waves instead of
  releasing the whole backlog at once

`timers.concurrency` is per worker.

- `10` means one worker handles up to 10 timers at a time
- total cluster drain capacity scales with worker count
- keep the default unless you have measurements proving a higher value is safe

### One-Time vs Recurring

| Type               | API                                                    | Use Case                      |
| ------------------ | ------------------------------------------------------ | ----------------------------- |
| One-time           | `schedule(task, input, { at } \| { delay })`           | Reminders, delayed actions    |
| Recurring cron     | `ensureSchedule(task, input, { id, cron, timezone? })` | Daily reports, weekly cleanup |
| Recurring interval | `ensureSchedule(task, input, { id, interval })`        | Health checks, polling        |

### Interval Behavior

Intervals measured from **kickoff time**, not completion. Long-running tasks may overlap:

```
Task starts at t=0, takes 12s
Interval = 10s

t=0          t=10         t=12
|------------|------------|
  run A        run B       A completes
```

For non-overlapping: use `d.sleep()` at end of workflow.

### Bootstrap Pattern

Declare code-owned schedules on the resource. Reconciliation applies them when the runtime boots.

```ts
const durableRegistration = durable.with({
  redis: { url: process.env.REDIS_URL! },
  schedules: [
    { id: "daily-cleanup", task: dailyCleanup, input: {}, cron: "0 3 * * *", timezone: "UTC" },
    { id: "health-check", task: healthCheck, input: { endpoints: ["api", "db"] }, interval: 30_000 },
  ],
});
```

## Production Setup

### Dependencies

```bash
npm install ioredis amqplib
```

### Configuration

```ts
const durable = resources.redisWorkflow.fork("app-durable");

// Worker node (consumes queue + polls)
const workerConfig = durable.with({
  redis: { url: process.env.REDIS_URL! },
  queue: {
    url: process.env.RABBITMQ_URL!,
    consume: true,
    quorum: true,
    deadLetter: "durable-dlq",
  },
  timers: { enabled: true, pollIntervalMs: 1000, concurrency: 10 }, // per worker
  recovery: { onStartup: true },
});

// API node (submit work; workers handle execution, timers, and recovery)
const apiConfig = durable.with({
  redis: { url: process.env.REDIS_URL! },
  queue: { url: process.env.RABBITMQ_URL! }, // transport only, no consume
  timers: { enabled: false },
});
```

When polling is enabled, the durable store must support
`claimReadyTimers(...)` so workers can split timer backlogs safely. Polling
fails fast at startup if that contract is missing.

### Architecture

| Component     | Role                                                   |
| ------------- | ------------------------------------------------------ |
| Redis store   | Source of truth (executions, steps, timers, schedules) |
| RabbitMQ      | Work distribution (fast path)                          |
| Redis pub/sub | Notifications for `wait()` (fast path)                 |

**Rule**: RabbitMQ makes it fast; Redis makes it correct.

### Redis Streams Dispatch

- Omit `queue` or set `queue.enabled: false` to execute workflow attempts locally. A queue configured with `url` and no `transport` uses RabbitMQ.
- Select `queue: { transport: "redis-streams", consume: true }` with `redisWorkflow`. The store Redis URL is used unless the queue has its own `url`.
- With `postgresWorkflow`, also set `queue.url` to the Redis endpoint. PostgreSQL still owns workflow state, timers, and its native result notifications.
- Redis 6.2+ is required. Each worker consumes one delivery at a time and renews active delivery claims. Abandoned entries are reclaimed after `queue.visibilityTimeoutMs`, a positive integer in milliseconds (default 30000). Use an exclusive stream key for each durable namespace.
- Omit `consume` on submit-only replicas.

## SQL Backends (`sqliteWorkflow` & `postgresWorkflow`)

- **SQLite (single-process, Node >= 22 built-in `node:sqlite`)**:

```ts
const durable = resources.sqliteWorkflow.fork("app-sqlite");
const reg = durable.with({ persist: { filename: "./.runner/durable.sqlite" } });
```

- **PostgreSQL (multi-worker, optional `pg` or `PgPoolLike`)**:

```ts
const durable = resources.postgresWorkflow.fork("app-postgres");
const reg = durable.with({
  postgres: { connectionString: process.env.DATABASE_URL! },
  timers: { enabled: true },
  recovery: { onStartup: true },
});
```

- Native PostgreSQL `LISTEN` / `NOTIFY` wakes result and command waiters across replicas. It uses one dedicated session per resource and a 5-second store fallback (`wait.defaultPollIntervalMs`).
- Provide a direct or session-pooled connection string or pool options for the listener. Passing only a structural pool uses local notifications and polling. Set `eventBus: { postgres: false }` for local notifications or `redis: { url }` for Redis Pub/Sub. Add `queue` independently for RabbitMQ execution dispatch.
- Direct store classes `SqliteStore` and `PostgresStore` are exported from `@bluelibs/runner/node` and support both `retention.onComplete` and `retention.receipts`.

## Testing

```ts
import { createDurableTestSetup, waitUntil } from "@bluelibs/runner/node";

const { durable, durableRegistration, store } = createDurableTestSetup();

const app = r
  .resource("test-app")
  .register([resources.durable, durableRegistration, task])
  .build();

const runtime = await run(app);
const durableRuntime = runtime.getResourceValue(durable);

const executionId = await durableRuntime.start(task);

await waitUntil(
  async () => (await store.getExecution(executionId))?.status === "sleeping",
  { timeoutMs: 1000, intervalMs: 10 },
);

await durableRuntime.signal(executionId, TestSignal, { value: 42 });
await durableRuntime.wait(executionId);

await runtime.dispose();
```

## Gotchas

| Issue                  | Fix                                                   |
| ---------------------- | ----------------------------------------------------- |
| Side effect runs twice | Move inside `step()`                                  |
| Replay diverges        | Keep step IDs stable                                  |
| Signal not delivered   | Verify `executionId` matches stored                   |
| Compensation fails     | Fix downstream, use `retryRollback()`                 |
| Intervals overlap      | Use `d.sleep()` for completion-based spacing          |
| Timers don't fire      | Ensure `timers.enabled: true` in at least one process |
| Continue rejected      | Call only from a running attempt                      |
| Restart rejected       | Wait for terminal state, or pause first               |
| State grows per replay | Guard appends so writes are idempotent                |
| Store lacks lifecycle  | Implement the optional store methods                  |

## Reserved Step IDs

Avoid `__` and `rollback:` prefixes — reserved for internals.

## Type Reference

```ts
type ExecutionStatus =
  | "pending"
  | "running"
  | "cancelling"
  | "retrying"
  | "sleeping"
  | "paused"
  | "completed"
  | "failed"
  | "compensation_failed"
  | "cancelled"
  | "continued_as_new";

interface Execution<TInput = unknown, TResult = unknown> {
  id: string;
  workflowKey: string;
  parentExecutionId?: string;
  input: TInput | undefined;
  status: ExecutionStatus;
  result?: TResult;
  error?: { message: string; stack?: string };
  attempt: number;
  maxAttempts: number;
  timeout?: number;
  current?: DurableExecutionCurrent;
  pausedFrom?: ExecutionStatus;
  continuedAsExecutionId?: string;
  continuedFromExecutionId?: string;
  restartedAsExecutionId?: string;
  restartedFromExecutionId?: string;
  createdAt: Date;
  completedAt?: Date;
}

interface WorkflowState<TState = unknown> {
  executionId: string;
  state: TState;
  updatedAt: Date;
}

interface Schedule<TInput = unknown> {
  id: string;
  workflowKey: string;
  type: "cron" | "interval";
  pattern: string;
  timezone?: string;
  input: TInput | undefined;
  status: "active" | "paused";
  lastRun?: Date;
  nextRun?: Date;
}
```

## Step Concurrency

`d.step("charge", { concurrency: 5 }, fn)` limits live callbacks by persisted workflow key + explicit step ID. Use `{ concurrency: { key: "provider", limit: 5 } }` to share a pool across selected steps; every use of a shared key must have the same policy. `{ concurrency: { key?: string, windowMs: 60_000, max: 100 } }` limits callback starts per fixed window. Runner owns permits through the durable store; no separate semaphore is needed. Cached replay skips acquisition, live retries reacquire and retain their retry budget across suspension within the same workflow attempt, and full pools save a retry timer and suspend the attempt (releasing workflow admission). Enable polling for resumption. Pass the step signal to external work; on cancellation/timeout/ownership loss, renewal stops and numeric permits stay held until callbacks settle or leases expire; lease loss prevents result persistence. Step, workflow, and resilience pools have separate identities.

## Step Controls, Commands, Versions, And Test Tools

- Existing step retries remain: `retries: 3` means three additional attempts. Retry consumption and the next backoff deadline survive interruption within a workflow attempt, with or without concurrency.
- Prefer injecting tasks with `.dependencies({ charge: chargeTask })` and wrapping the callable in `d.step("charge", { retries: 3 }, ({ signal }) => charge(input, { signal }))`. This keeps ordinary tasks independent of durable execution and checkpoints the result. The task-definition overload `d.step("charge", chargeTask, input, options)` is deprecated but retains typed IO, cancellation, and task-identity metadata. Callback/builder forms stay current. Switching forms changes structural replay metadata; use a new workflow version when preserving existing fixtures.
- Callback controls: `signal`, stable `idempotencyKey`, one-based `attempt`, `await heartbeat(progress)`, cloned `getProgress<T>()`. `durable.useStep()` is an optional integration for nested Runner tasks in either step form; outside a step it throws. Ordinary tasks can receive the signal and downstream idempotency key explicitly. Optional `heartbeatTimeoutMs` fails a stale callback as a timeout; it is separate from automatic execution-lease renewal. Await progress writes and use downstream idempotency.
- Optional tag `{ key, version: 2 }` pins implementations at admission. Register older versions alongside newer tasks; missing explicit versions park with retry timers. Existing unversioned runs still need the unversioned task. Restarts/timers/schedules/signals retain the version. `continueAsNew(input)` keeps it; `{ version: 2 }` explicitly upgrades. No implicit latest-version routing.
- Declare normal registered tasks with `tags.durableWorkflow.with({ commands: [changeAddress] })`. Call `await durable.command(id, changeAddress, input, { idempotencyKey: requestId, waitTimeoutMs: 5000 })`. Commands serialize under execution ownership, stage typed state, and atomically commit state/result receipt. Failure discards private state; checkpoints and progress survive takeover. They can use steps/state, but cannot suspend/start children (including durable event emissions)/continue/rollback. A running workflow must release its lease before handling commands.
- Request keys scope to the original address + canonical command task; changed input with the same key returns the original receipt. First submission follows continuation tips. Caller wait timeout leaves the request durable. Paused requests wait for resume, terminal targets fail pending requests. Admission atomically maintains one shared command wakeup per execution until the FIFO empties; timer delivery releases its claim without deleting newer admissions. Enable `timers` somewhere for redrive. Waiting uses bus notifications with store polling fallback. Receipts outlive successful detail collection; external effects remain at least once without downstream deduplication.
- `createDurableTestRuntime()` returns `durable`, `durableRegistration`, `store`, `backend`, `run(app)`, `advanceTimeBy(ms)`, `restartWorker()`, `replay(task,fixture)`, `dispose()`. Register the returned definition and `resources.durable`. Virtual time drives workflow timers only; callback deadlines, backoff and leases use real time. Restart requires settled callbacks and creates a fresh Runner container. Existing `createDurableTestSetup()` is unchanged.
- `durable.operator.exportReplay(id)` captures ordered checkpoint history under a lease. `test.replay(task,fixture)` returns `{ compatible, matched, issues }`, compares the saved prefix and never executes checkpoint effect callbacks. Effects outside checkpoints remain ordinary JavaScript; this is structural validation, not behavioral equivalence.
- `durable.operator.reset(id,{beforeStep:"charge",reason:"Repair",idempotencyKey:requestId})` atomically creates and dispatches a new branch with the prefix/state/version. Source remains unchanged; selected/later effects run with new IDs. Pause live sources first. Exact recorded top-level IDs only; reject overlapping/unfinished prefixes. Legacy/collected history cannot be reset or exported. Standalone store operators persist pending branches without dispatch.
- New backend capabilities are optional for custom adapters; existing calls, unversioned routing and snapshots remain compatible. Commands/reset fail clearly when requested on an unsupported store.
