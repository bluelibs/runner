# Durable Workflows (Node-only)

Successful workflows support [history retention and collection](DURABLE_RETENTION.md). Runner events can trigger workflows through the [durable event bridge](DURABLE_EVENTS.md).

← [Back to main README](../README.md)

---

> Workflows with checkpoints. If your process dies, deploys, or scales horizontally, the workflow resumes from its last checkpoint.

## Table of Contents

- [When to Use](#when-to-use)
- [The Mental Model](#the-mental-model)
- [Quickstart](#quickstart)
- [DurableContext API](#durablecontext-api)
- [DurableService API](#durableservice-api)
- [Workflow Identity & Tagging](#workflow-identity--tagging)
- [Signals](#signals)
- [Tracked Commands](#tracked-commands)
- [Child Workflows](#child-workflows)
- [Lifecycle Control](#lifecycle-control)
- [Workflow State](#workflow-state)
- [Compensation / Rollback](#compensation--rollback)
- [Branching with switch()](#branching-with-switch)
- [Scheduling & Cron](#scheduling--cron)
- [Production Setup](#production-setup)
- [Scaling & Topology](#scaling--topology)
- [Testing](#testing)
- [Operator & Observability](#operator--observability)
- [Safety Guarantees](#safety-guarantees)
- [Custom Backends](#custom-backends)
- [Troubleshooting](#troubleshooting)
- [Type Reference](#type-reference)

---

## When to Use

Durable workflows fit when:

- Your workflow spans time: minutes, hours, days (payments, shipping, approvals)
- You need deterministic retries without duplicating side-effects
- You want horizontal scaling without "who owns this in-memory timeout?" problems
- You want explicit, type-safe "outside world pokes the workflow" via signals

You can use durable workflows standalone—no need to port your entire app to Runner first.

---

## The Mental Model

**The key insight**: workflows are functions with checkpoints. On wake-up, the workflow **re-runs from the top**, but completed steps return their cached result immediately.

```
┌────────────────────────────────────────────────────────────┐
│  First Run                                                 │
│  ┌─────┐   ┌─────┐   ┌─────┐   ┌──────────┐   ┌─────┐      │
│  │step1│ → │step2│ → │sleep│ → │waitForSig│ → │step3│      │
│  └──┬──┘   └──┬──┘   └──┬──┘   └────┬─────┘   └──┬──┘      │
│     │         │         │           │            │         │
│     ▼         ▼         ▼           ▼            ▼         │
│   saved     saved    saved        waiting      (not yet)   │
│                                                            │
├────────────────────────────────────────────────────────────┤
│  Resume (after signal arrives)                             │
│  ┌─────┐   ┌─────┐   ┌─────┐   ┌──────────┐   ┌─────┐      │
│  │step1│ → │step2│ → │sleep│ → │waitForSig│ → │step3│      │
│  └──┬──┘   └──┬──┘   └──┬──┘   └────┬─────┘   └──┬──┘      │
│     │         │         │           │            │         │
│     ▼         ▼         ▼           ▼            ▼         │
│   cached   cached   cached       cached       executes     │
│                                                            │
└────────────────────────────────────────────────────────────┘
```

**Critical rules**:

1. Side effects belong **inside** `durableContext.step(...)` — anything outside can run multiple times
2. Step IDs must stay stable — renaming a step breaks replay for in-flight executions
3. The store is the source of truth — queues and pub/sub are optimizations

---

## Quickstart

### 1. Create a durable resource

```ts
import { r, run } from "@bluelibs/runner";
import { resources, tags } from "@bluelibs/runner/node";

const durable = resources.memoryWorkflow.fork("app-durable"); // forking is just making a copy
const durableSerializer = resources.serializer.fork("app-durable-serializer");

const durableRegistration = durable.with({
  persist: { filePath: "./.runner/durable-memory.json" }, // Optional: persist memory store state to disk for local restart drills
  serializer: durableSerializer, // Optional: custom serializer resource for persisted durable payloads
  queue: { consume: true }, // Optional: test queue-mode semantics
  timers: { enabled: true }, // Drive timers/sleeps/timeouts with bounded fan-out
  recovery: { onStartup: true }, // Recover orphaned executions on boot
});
```

**Queue mode for in-memory?**

| Config                     | Behavior                                                 |
| -------------------------- | -------------------------------------------------------- |
| No `queue`                 | Executions run directly/synchronously in same call stack |
| `queue: { consume: true }` | Work dispatched through `MemoryQueue` + `DurableWorker`  |

Use `queue: { consume: true }` when testing production-like topology (signals, child workflows). Omit for simpler tests.

`persist: { filePath }` makes `resources.memoryWorkflow` reload its durable store state from a local file on boot.
This is designed for single-process local/dev workflows and crash-recovery testing.
It does not turn the memory backend into a shared multi-node store, and it does not persist in-process `MemoryQueue` / `MemoryEventBus` subscribers.

On Unix, keep snapshots in a trusted directory owned by the application user
and writable only by that user. Before upgrading an existing deployment,
restrict the snapshot file to its owner with `chmod 600` or move it into an
owner-only directory. The store applies private file permissions on each write.

`serializer` accepts a serializer resource definition, not a serializer instance.
If omitted, durable workflows use Runner's built-in `resources.serializer`.
When you need a different durable payload contract, register a fork such as
`resources.serializer.fork("app-durable-serializer").with({ ... })`, then pass
the bare forked resource definition here.
For `resources.memoryWorkflow`, that serializer is used for file-backed
`persist.filePath` snapshots. For `resources.sqliteWorkflow`, it is used for
SQLite payloads; for `resources.postgresWorkflow` and `resources.redisWorkflow`,
it is used for store and Redis bus payloads.

### 2. Define a durable workflow task

```ts
const Approved = r.event<{ approvedBy: string }>("approved").build();

const approveOrder = r
  .task("approve-order")
  .dependencies({ durable })
  .tags([tags.durableWorkflow.with({ category: "orders" })])
  .run(async (input: { orderId: string }, { durable }) => {
    const d = durable.use();

    await d.step("validate", async () => {
      // fetch order, validate invariants
      return { ok: true };
    });

    const outcome = await d.waitForSignal(Approved, {
      timeoutMs: 86_400_000, // 24 hours
    });

    if (outcome.kind === "timeout") {
      return { status: "timed_out" };
    }

    await d.step("ship", async () => {
      // ship after approval
      return { shipped: true };
    });

    return { status: "approved", approvedBy: outcome.payload.approvedBy };
  })
  .build();
```

### 3. Register and run

```ts
const app = r
  .resource("app")
  .register([
    resources.durable, // Required: provides tags + events
    durableRegistration,
    approveOrder,
  ])
  .build();

const runtime = await run(app);
const durableRuntime = runtime.getResourceValue(durable);
```

### 4. Start executions from your API

```ts
// Fire-and-track
const executionId = await durableRuntime.start(approveOrder, {
  orderId: "order-123",
});

// Start-and-wait (convenience)
const result = await durableRuntime.startAndWait(approveOrder, {
  orderId: "order-123",
});
// result = { durable: { executionId }, data: { status: "approved", ... } }
```

### 5. Resume from webhooks

```ts
// In your webhook handler
await durableRuntime.signal(executionId, Approved, {
  approvedBy: "admin@company.com",
});
```

---

## DurableContext API

`DurableContext` is the per-execution toolkit you access via `durable.use()`.

### Properties

```ts
readonly executionId: string;
readonly attempt: number;
```

### `step()` — Deterministic Checkpoint

```ts
// Basic form
await d.step("validate", async () => {
  return await db.orders.find(input.orderId);
});

// Cancellation-aware form
await d.step("ship", async ({ signal }) => {
  signal.throwIfAborted();
  return await shippingApi.createLabel(orderId, { signal });
});

// With options
await d.step("charge", { retries: 3, timeout: 30_000 }, async () => {
  return await payments.charge(customerId, amount);
});

// Builder form (with compensation)
const reservation = await d
  .step("reserve-inventory")
  .up(async () => inventory.reserve(items))
  .down(async (res) => inventory.release(res.reservationId));
```

| Option               | Description                                                                          |
| -------------------- | ------------------------------------------------------------------------------------ |
| `retries`            | Retry attempts on non-cancellation failures (default: 0)                             |
| `timeout`            | Step-level timeout in ms                                                             |
| `concurrency`        | Global callback cap or fixed-window limit; see [Step Concurrency](#step-concurrency) |
| `heartbeatTimeoutMs` | Optional deadline since the last persisted progress heartbeat                        |

**Builder methods**:

| Method      | Description                      |
| ----------- | -------------------------------- |
| `.up(fn)`   | Forward action (required)        |
| `.down(fn)` | Compensation/rollback (optional) |

Step callbacks receive `signal`, `idempotencyKey`, `attempt`, `heartbeat(progress)`, and `getProgress<T>()`. Existing callbacks that only destructure `signal` continue to work. For explicitly typed toolkit helpers, use `IDurableWorkflowContext` and `IDurableStepBuilder`; the older `IDurableContext` and `IStepBuilder` keep their custom-implementation contracts. `retries: 3` still means three additional attempts, with exponential backoff. Consumed retries and the next deadline are now persisted for every retrying step, so a worker restart preserves the remaining budget and delay within the same workflow attempt.

Prefer injected task dependencies inside callback steps. Assuming `chargeCardTask` is a registered task accepting `{ orderId, idempotencyKey }`, and `durable` is your backend definition:

```ts
const checkout = r
  .task("checkout")
  .dependencies({ durable, chargeCard: chargeCardTask })
  .tags([tags.durableWorkflow])
  .run(async (input: { orderId: string }, { durable, chargeCard }) => {
    const charged = await durable.use().step(
      "charge",
      { retries: 3, timeout: 30_000 },
      ({ signal, idempotencyKey }) =>
        chargeCard(
          { orderId: input.orderId, idempotencyKey },
          { signal },
        ),
    );
    return { charged };
  })
  .build();
```

The task uses Runner's normal validation, dependencies, middleware, and task-run cancellation context. It can return a value or `void` and can run outside a workflow without depending on the durable backend. The surrounding step checkpoints its result; a direct task dependency call alone is not checkpointed.

The task-definition overload `d.step("charge", chargeCardTask, input, options)` is deprecated and remains fully supported for compatibility, including typed input/output, automatic signal forwarding, and recorded task identity. Existing recorded workflow versions can retain it while their runs finish. Callback steps record the step boundary without inferring the invoked task's identity, so moving between the forms changes structural replay metadata; introduce the callback form in new workflow versions when preserving existing replay fixtures.

For resumable work inside a callback, assuming `source` and `destination` are injected clients:

```ts
await d.step("import", { heartbeatTimeoutMs: 30_000 }, async (step) => {
  const saved = step.getProgress<{ cursor: string }>();
  for await (const page of source.pages(saved?.cursor)) {
    await destination.write(page, { idempotencyKey: step.idempotencyKey });
    await step.heartbeat({ cursor: page.nextCursor });
  }
});
```

`durable.useStep()` optionally exposes the active callback's controls inside nested Runner tasks or their dependencies. It works with callback steps as well as the deprecated task-definition form, and throws outside a live step. Use it for deliberate durable integrations; ordinary business tasks can receive the cancellation signal and downstream idempotency key explicitly, as above.

The step idempotency key is stable across retries and worker takeover for the same execution and step. Pass it to external services that support deduplication; it does not make those services transactional. Progress is cloned and persists across retries and worker takeover. Always await `heartbeat()`; it fails after the callback stops owning progress. A heartbeat timeout aborts the callback's signal and fails that step as a timeout, following the existing step-timeout policy. Missing heartbeats do not renew the workflow execution lease: workers already renew that lease automatically. Each new execution, including a reset branch, has its own step identities.

Step `attempt` starts at one within each workflow attempt.
Replay hits return the cached step result immediately, so the callback is not re-run and the signal is only relevant when the step executes live.
Cancellation-driven aborts are treated as cooperative cancellation, not retryable step failures.

### `sleep()` — Durable Suspension

```ts
await d.sleep(60_000); // 1 minute
await d.sleep(60_000, { stepId: "delay" }); // With stable ID
```

Sleeps survive process restarts. The timer is persisted in the store.

### `waitForSignal()` — External Event Wait

```ts
// Returns discriminated union when timeoutMs is set
const outcome = await d.waitForSignal(Paid, { timeoutMs: 86_400_000 });

if (outcome.kind === "timeout") {
  // handle timeout
} else {
  // outcome.kind === "signal"
  console.log(outcome.payload.paidAt);
}

// Without timeout — returns payload directly
const signal = await d.waitForSignal(Paid);
// signal.kind === "signal"
```

| Option      | Description                                  |
| ----------- | -------------------------------------------- |
| `timeoutMs` | Timeout in ms (changes return type to union) |
| `stepId`    | Stable ID for replay consistency             |

### `waitForExecution()` — Child Workflow Wait

```ts
const childId = await d.workflow("start-child", processPayment, input);

// With timeout
const result = await d.waitForExecution(processPayment, childId, {
  timeoutMs: 60_000,
});

if (result.kind === "timeout") {
  // handle timeout
} else {
  // result.kind === "completed"
  console.log(result.data);
}
```

Child failures (`failed`, `cancelled`, `compensation_failed`) throw `DurableExecutionError`.

Pass the task definition for the version that started the execution you are waiting on. A typed wait checks that initial execution's workflow key and version, then follows any explicit continuation. Versions that continue into one another should share the result contract expected by their waiters.

### `workflow()` — Start Child Workflow

```ts
const childExecutionId = await d.workflow(
  "start-payment",
  processPayment,
  input,
  {
    timeout: 300_000, // Child runtime timeout
    idempotencyKey: "order-123-payment", // Override auto-derived key
  },
);
```

Auto-derives `idempotencyKey` from `parentExecutionId + stepId` when not provided.

### Runner Event Emission

Emit registered Runner events through injected event dependencies. The
[durable event bridge](DURABLE_EVENTS.md) checkpoints participating hooks and
links the event execution to the active workflow as its child.

`DurableContext.emit()` has been removed: its incomplete bus-notification
feature neither dispatched Runner hooks nor delivered workflow signals. Use
`durable.signal(executionId, Event, payload)` to deliver a workflow signal.

### `switch()` — Replay-Safe Branching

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
      run: async () => {
        await d.step("standard-ship", async () => shipping.standard(order));
        return "standard";
      },
    },
  ],
  { id: "manual", run: async () => "needs-review" }, // default branch
);
```

Branch decision is persisted. On replay, cached result returns without re-evaluating matchers.

### `rollback()` — Execute Compensations

```ts
try {
  await d.step("risky-operation", async () => {
    /* ... */
  });
} catch (error) {
  await d.rollback(); // Runs all .down() handlers in reverse order
  return { success: false };
}
```

### `note()` — Audit Trail Entry

```ts
await d.note("Payment confirmed", { amount: 100, currency: "USD" });
```

No-op if audit is disabled. Replay-safe.

### `continueAsNew()` — Chapter a Long Workflow

```ts
await d.continueAsNew({ orderId, page: page + 1 });
```

Atomically closes the current run as `continued_as_new` and starts a linked successor with the given input and a fresh step cache. The method never returns: it throws a control signal the manager converts into the close-and-create commit.

Rules:

- Finish in-flight signal handlers first: waits on the old run are abandoned.
- Workflow state carries to the successor when `state` is omitted; pass `{ state: fresh }` to replace it or `{ state: undefined }` to start without state.
- Waiters and signals addressed to the old run transparently follow the chain to the live tip; signals still queued on the old run move to the successor in the same commit.

### `setState()` / `replaceState()` / `getState()` — Typed Workflow State

```ts
await d.replaceState<Counter>({ page: 0, total: 0 }); // wholesale; initializes state
await d.setState<Counter>({ page: 2 }); // shallow merge into existing state
const state = await d.getState<Counter>(); // Counter | undefined
```

Each execution owns one state record. `getState()` resolves `undefined` until first set; create a fresh default for that execution or initialize with `replaceState()`. `setState()` only patches existing plain-object state and throws otherwise. Every call is a persisted internal step (keyed by call order, or by `{ stepId }` when passed), so it counts toward `stepCount` and history: on replay, reads return the value they saw originally and applied writes are skipped, so read-modify-write is replay-safe.

### `info()` — Attempt Info

```ts
const { executionId, attempt, stepCount } = d.info();
```

In-memory info about the current attempt. `stepCount` is the number of durable calls observed so far, which is what manual chaptering checks before calling `continueAsNew()`.

---

## DurableService API

Access via `runtime.getResourceValue(durableResource)`.

### Execution Control

```ts
// Start (fire-and-track)
const executionId = await durable.start(task, input);
const executionId = await durable.start(task, input, {
  timeout: 300_000, // Workflow runtime timeout
  idempotencyKey: "order-123", // Deduplicate starts
  priority: 10, // Higher integers are scheduled first
});

// Start and wait for completion
const result = await durable.startAndWait(task, input);
const result = await durable.startAndWait(task, input, {
  timeout: 300_000, // Workflow runtime timeout
  waitTimeout: 30_000, // Caller wait bound
});
// result = { durable: { executionId }, data }

// Wait for existing execution
const result = await durable.wait(executionId, { timeout: 30_000 });

// Deliver a signal
await durable.signal(executionId, Paid, { paidAt: Date.now() });

// Cancel (cooperative)
await durable.cancelExecution(executionId, "User requested");

// Pause / resume (run stops advancing; wall-clock timers keep running)
await durable.pauseExecution(executionId);
await durable.resumeExecution(executionId);

// Restart a finished (or paused) run as a fresh linked execution
const rerunId = await durable.restartExecution(executionId);
const rerunWithInputId = await durable.restartExecution(executionId, {
  input: next,
});

// Read live typed workflow state (undefined until first set; throws for unknown id)
const state = await durable.getState<Counter>(executionId);
```

`priority` is an optional safe integer; negative values are allowed, omitted
means `0`, and larger values are scheduled first. It orders store-coordinated
ready work such as timers, retries, and saturated admission retries before they
are claimed. It never preempts a running attempt, and queue transports keep
their own delivery order. The same option is available on child workflows and
schedules; a schedule propagates its priority to every execution it starts.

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

Once the durable runtime enters `cooldown()`, new top-level `start(...)` and
`startAndWait(...)`, `signal(...)`, and background durable ownership all stop
accepting new work. Existing executions can still be observed with `wait(...)`,
and cooperative cancellation remains available for already-admitted work. If
drain still does not complete, Runner can
cooperatively interrupt an in-flight step during the runtime abort window so the
execution resumes on the next runtime instead of being marked failed.

If the execution is currently running inside a step, cancellation becomes a live request first:

- `cancelRequestedAt` is stored immediately
- the step's `AbortSignal` flips to `aborted`
- the execution becomes terminal `cancelled` once the running attempt exits

Suspended executions (`sleep()`, waits, pending/retrying) still cancel immediately.

### Scheduling

```ts
import { CronParser } from "@bluelibs/runner/node";

// One-time schedule
const executionId = await durable.schedule(task, input, {
  at: new Date("2025-06-01T10:00:00Z"),
});
const executionId = await durable.schedule(task, input, {
  delay: 24 * 60 * 60 * 1000, // 24 hours from now
});

// Recurring cron
await durable.ensureSchedule(task, input, {
  id: "daily-cleanup",
  cron: "0 3 * * *",
  timezone: "UTC",
  priority: 10,
});

// Recurring interval
await durable.ensureSchedule(task, input, {
  id: "health-check",
  interval: 30_000,
});

// Schedule management
await durable.pauseSchedule("daily-cleanup");
await durable.resumeSchedule("daily-cleanup");
const schedule = await durable.getSchedule("daily-cleanup");
const schedules = await durable.listSchedules();
await durable.updateSchedule("daily-cleanup", {
  cron: "0 4 * * *",
  timezone: "UTC",
  priority: 5,
});
await durable.removeSchedule("daily-cleanup");

// Validate and preview before persisting operator input
CronParser.isValid("0 4 * * *", "UTC");
const nextFire = CronParser.getNextRun("0 4 * * *", new Date(), "UTC");
```

### Repository (Task-Scoped Queries)

```ts
const repo = durable.getRepository(approveOrder);

const execution = await repo.findOneOrFail({ id: executionId });
const recent = await repo.find(
  { status: "completed", createdAt: { $gte: startDate } },
  { sort: { createdAt: -1 }, limit: 20 },
);
const tree = await repo.findTree({ id: parentExecutionId });
```

### Operator (Admin Actions)

```ts
const stuck = await durable.operator.listStuckExecutions();
const detail = await durable.operator.getExecutionDetail(executionId);
const children = await durable.operator.listChildExecutions(executionId);
const signals = await durable.operator.listSignals(executionId);
await durable.operator.forceFail(executionId, "Manual override");
await durable.operator.skipStep(executionId, "failing-step");
await durable.operator.editState(executionId, "step-id", newResult);
await durable.operator.retryRollback(executionId);
```

### Dashboard Reads (Execution State)

Status pages should use the dashboard-safe state, not the raw detail path.
`getExecutionState` carries status, attempt counters, timings, and the live
position (`current`) — but never `input`, `result`, or `error` payloads.
Reserve `getExecutionDetail` for break-glass recovery.

```ts
const state = await durable.operator.getExecutionState(executionId);
state?.status; // "pending" | "running" | "sleeping" | ...
state?.current; // Live position ({ kind: "waitForSignal", stepId, ... })
```

Page large listings with cursors, not offsets. Rows come newest-first and
stay stable while new executions are created concurrently:

```ts
let cursor: string | undefined;
do {
  const page = await durable.operator.listExecutionStates({
    status: ["running", "sleeping"],
    limit: 100,
    cursor,
  });
  render(page.states);
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

The built-in memory and Redis stores use write-through metadata indexes for
these reads, including combined workflow/status filters. `limit` defaults to
100 and is capped at 1000. An exact `executionId` filter avoids an unindexed
text scan. Custom stores without `listExecutionStates`/`getExecutionState`
retain the legacy fallback; those stores must provide indexed capabilities
for equivalent large-history performance. The raw `listExecutions` API is
not the indexed dashboard path.

Redis data written before metadata indexing needs a resumable one-time
backfill. Call `durable.operator.rebuildExecutionIndex({ cursor, limit: 500 })`
until `nextCursor` is `null`, retaining the returned cursor between batches.
Indexed lists fail explicitly while backfill is incomplete. Concurrent writes
are preserved by compare-and-set. `SSCAN COUNT` is a batch-size hint, not a
strict work bound. See the [Studio pagination contract](../examples/durable-workflows-studio/docs/PAGINATION.md).

> **Note:** the operator performs no authentication or authorization. It is an
> internal API for trusted processes: enforce tenancy and access control at
> your lane/edge before calling it.

### Timer Processing And Process Roles

`timers` controls persisted deadlines: workflow sleeps, delayed retries, signal
and child-wait timeouts, and scheduled starts. It is enabled by default. Arriving
signals and child completions can wake workflows directly; their deadlines use
timer processing. Running attempts renew their execution ownership automatically.

```ts
timers: {
  enabled: true,
  pollIntervalMs: 1000, // Delay between checks for due timers
  concurrency: 10,     // Maximum active timer handlers on this process
  claimTtlMs: 5000,    // Renewable timer claim; default 5000 with a queue, 30000 without
}
```

All numeric options must be positive integers. Timer-handler concurrency is
separate from workflow/step concurrency; claim duration is separate from
execution ownership and workflow deadlines.

| Setting            | Responsibility                                           |
| ------------------ | -------------------------------------------------------- |
| `queue.consume`    | Execute workflows delivered through the configured queue |
| `timers.enabled`   | Process due persisted deadlines                          |
| `recovery.enabled` | Find and redispatch abandoned executions                 |

For a combined application/worker process, consume the queue, leave timers
enabled, and enable recovery. To split roles, API processes submit through a
shared queue with consumption, timers, and recovery disabled; workers enable all
three against the same backend. Without a queue, starts execute locally. Keep
timer processing enabled on at least one process for deadlines to advance.

`polling` is a deprecated compatibility alias. Replace `polling.interval` with
`timers.pollIntervalMs`; `enabled`, `concurrency`, and `claimTtlMs` keep their names.
When both groups are supplied, each defined `timers` field wins. Omitted fields
fall back to `polling`, then the existing defaults. There is no runtime warning.

### Recovery

```ts
const report = await durable.recover();
```

Runs automatically at startup when `recovery.onStartup: true`.

For recovery while the cluster stays running, enable continuous sweeps on workers
that register the workflows they can execute:

```ts
recovery: {
  enabled: true,       // Opt-in continuous recovery
  intervalMs: 5_000,   // Default sweep interval
  batchSize: 100,      // Maximum metadata candidates per sweep (1–1000)
  concurrency: 10,     // Maximum in-flight recovery submissions per worker
  claimTtlMs: 30_000,  // Suppress duplicate recovery dispatches during delivery
}
```

Each sweep advances a keyset cursor through active execution metadata. It skips
live execution leases, paused/terminal runs, unknown workflow keys, retry timers,
and healthy sleeps or signal/child waits. An abandoned attempt can resume after
its lease expires without restarting another worker. Recovery also repairs
missing wait timers and lost signal/child wakeups by replaying persisted state;
completed steps remain cached. At least one timer poller must still run for
ordinary sleeps, retries, and timeouts.

Workers coordinate recovery submissions with a store claim. A successful
submission retains that claim until its TTL expires, giving queued delivery time
to arrive. Actual execution ownership is decided separately by the execution
lease (currently 30 seconds, renewed while the attempt runs). Recovery latency
includes lease expiry, reaching the candidate's metadata page, and queue delivery;
the sweep interval alone is not a failover deadline. Cooldown stops new recovery
admissions; final disposal waits for already admitted submissions to settle.

The built-in stores atomically check the attempt's lease token with each
attempt-owned mutation, including step results, workflow state, waiters, timers,
continuations, and outcome transitions. An expired or replaced owner cannot
overwrite the new owner's progress. Root/operator calls and external signal
delivery retain their existing contracts. Already-started external effects can
overlap during failover: use downstream idempotency or reconciliation.

Redis is the shared backend for separate processes. Memory supports multiple
services sharing one store instance; file-persisted memory remains single-process.
Before enabling continuous recovery on existing Redis data, complete the execution
metadata backfill described above and upgrade all writers. The timer index is
backfilled lazily using `HSCAN` pages on first inspection; custom Redis clients
need `hscan()`. Concurrent legacy writers do not maintain the new timer index.
Redis Cluster support is not introduced by this feature.

Custom stores keep their existing behavior unless they implement the optional
`withExecutionOwnership(ownership)` capability. The returned store must verify
the lease and commit each mutation atomically, invoking `ownership.onLost()` on
loss. Continuous recovery additionally requires `hasExecutionLease(id)`, indexed
`getExecutionTimers(id)` and `listExecutionStates(...)`, plus
`acquireLock`/`renewLock`/`releaseLock`; missing capabilities fail at construction.
Manual `recover()` and `onStartup` retain their existing drain behavior.

---

## Workflow Identity & Tagging

Durable workflows must be tagged for discovery:

```ts
import { tags } from "@bluelibs/runner/node";

r.task("payment").tags([
  tags.durableWorkflow.with({
    key: "billing.payment", // Stable key (survives refactors)
    category: "billing", // Optional grouping
    signals: [Paid, Refunded], // Optional signal contract
    concurrency: 10, // At most 10 active attempts across all workers
  }),
]);
```

| Field         | Description                                                                        |
| ------------- | ---------------------------------------------------------------------------------- |
| `key`         | Stable workflow identity persisted in executions. Falls back to canonical task ID. |
| `version`     | Optional positive implementation version pinned at admission.                      |
| `commands`    | Optional list of ordinary Runner tasks accepted as tracked commands.               |
| `category`    | Optional grouping for dashboards                                                   |
| `signals`     | Whitelist of allowed signals. Omit for backwards-compatible any-signal mode.       |
| `concurrency` | Global concurrent-attempt cap or fixed-window attempt rate limit.                  |

**Why `key` matters**: The canonical task ID changes when you move/rename tasks. A stable `key` lets in-flight executions survive refactors.

### Pinned Workflow Versions

Set an optional positive integer `version` when incompatible workflow code needs to coexist under one stable `key`:

```ts
const checkoutV1 = r
  .task("checkout-one")
  .tags([tags.durableWorkflow.with({ key: "billing.checkout", version: 1 })])
  .run(checkoutOne)
  .build();
const checkoutV2 = r
  .task("checkout-two")
  .tags([tags.durableWorkflow.with({ key: "billing.checkout", version: 2 })])
  .run(checkoutTwo)
  .build();
```

Register both implementations and start new work with the desired task definition. Admission saves the version on executions, timers, and schedules. Resume, recovery, restart, and signal delivery resolve that exact implementation. A shared timer worker can create a scheduled execution without having its implementation locally. An execution worker missing the pinned version parks the execution with a retry timer. Keep timer processing enabled and keep a worker with the pinned version available to run it.

Continue-as-new keeps the version unless you explicitly upgrade: `await d.continueAsNew(nextInput, { version: 2 })`. The successor validates input against the selected implementation. Retain older versions until their executions and schedules finish. Existing executions without a version continue to use the unversioned implementation; retain that implementation when first adopting versions. Existing unversioned keys and starts retain their behavior. Upgrade all workflow writers before using versioned routing, commands, or collecting history for replay/reset. Older workers cannot enforce new contracts. Versioning routes implementations; it does not make arbitrary edits to one version replay-compatible.

### Global Workflow Admission

Use a number to cap attempts that may actively run at the same time:

```ts
tags.durableWorkflow.with({
  key: "billing.payment",
  concurrency: 1,
});
```

Use a fixed-window policy to cap how many attempts may begin during each
window:

```ts
tags.durableWorkflow.with({
  key: "billing.payment",
  concurrency: { windowMs: 60_000, max: 100 },
});
```

Admission is scoped by the persisted workflow key and coordinated through the
durable store, so every process sharing that store observes the same limit.
Retries and resumptions are attempts and therefore pass through admission too.
When capacity is unavailable, the execution keeps its current durable state and
a store-backed timer retries it later. Enable polling in at least one worker
sharing the store so deferred attempts resume. Concurrency slots are renewable
leases; outcome writes recheck both the execution lock and the admission lease.

Numeric concurrency requires store implementations with `acquireLock()`,
`renewLock()`, and `releaseLock()`. Fixed-window rate limiting requires
`acquireLock()`. The built-in memory and Redis stores support these contracts.

### Step Concurrency

Use step `concurrency` when only one expensive operation needs a global limit.
In an existing workflow, where `d` is `durable.use()`:

```ts
await d.step(
  "charge-payment",
  {
    retries: 3,
    timeout: 30_000,
    concurrency: { key: "payments.charge", limit: 5 },
  },
  async ({ signal }) => payments.charge(input, { signal }),
);
```

Runner owns acquisition, renewal, and release through the durable store; no
separate semaphore handle or resilience resource registration is needed.
Workflow and step concurrency share admission machinery, and renewable lease
handling is reused from the resilience module.

- `concurrency: 5` caps live callbacks for the persisted workflow key and explicit
  step ID. `{ limit: 5 }` is equivalent.
- `{ key: "payments.charge", limit: 5 }` shares a pool across selected steps,
  including steps in different workflows. All uses of a shared key must configure
  the same policy. Step pools are separate from workflow and resilience pools.
- `{ windowMs: 60_000, max: 100 }` caps callback starts per fixed window. Add
  `key` to share that rate limit across selected steps.
- Completed steps replay their cached result without acquiring a permit or
  consuming a window allowance. Each live callback retry acquires again, and
  suspension preserves the callback retry budget for the same workflow attempt.
- When capacity is full, Runner saves a retry timer and suspends the attempt,
  releasing its workflow-level concurrency permit. Enable polling in at least
  one worker sharing the store so blocked executions resume.
- Numeric permits are renewed while the callback runs and ownership is checked
  before persisting its result. Pass the callback's `signal` to external work:
  cancellation, timeout, and ownership loss signal the callback to stop. If a callback
  ignores the interruption, renewal stops and its permit stays held until
  it settles or the lease expires. A lost lease cannot authorize a result write.
- Fixed-window allowances remain consumed until the window expires, including
  failed callback attempts.

The memory and Redis stores support both policies with the same lock capability
requirements as workflow concurrency. Unsupported stores fail with a typed
Runner error. A concurrency cap limits simultaneous callbacks; provider-side
idempotency is still needed for a side effect that succeeds before a worker
crashes without saving the step result.

---

## Signals

Signals let the outside world resume a suspended workflow.

### Basic Pattern

```ts
// Define signal
const Approved = r.event<{ approvedBy: string }>("approved").build();

// Wait in workflow
const outcome = await d.waitForSignal(Approved, { timeoutMs: 86_400_000 });

// Deliver from outside
await durable.signal(executionId, Approved, { approvedBy: "admin@co.com" });
```

### Return Types

| Call                                   | Returns                                                |
| -------------------------------------- | ------------------------------------------------------ |
| `waitForSignal(signal)`                | `{ kind: "signal", payload }`                          |
| `waitForSignal(signal, { timeoutMs })` | `{ kind: "signal", payload }` \| `{ kind: "timeout" }` |

### Signal Delivery

`durable.signal()` delivers to an already registered, matching waiter. It throws
`errors.durableSignalNotWaitingError` if delivery is unavailable. Senders can
retry once the execution reaches `waitForSignal()`. Accepted deliveries are
recorded in execution-level history.

Workflows still consume any signals buffered before the upgrade in FIFO order.

Built-in stores commit the signal checkpoint and its resume timer together. If
the accepting process stops before dispatch, a timer worker can resume the
execution from that checkpoint. Custom stores opt into this guarantee with
`commitSignalDeliveryAndWake()`, which must verify a live waiter and atomically
write the checkpoint, signal history, and resume timer alongside waiter and
timeout cleanup. Custom stores using the older delivery contract schedule
the wake-up separately and rely on durable recovery if that write is missed.

### Signal Contract

```ts
tags.durableWorkflow.with({
  signals: [Paid, Refunded], // Only these signal IDs allowed
});
```

When `signals` is omitted, any signal ID is accepted (backwards compatible).

---

## Tracked Commands

Use a command when a caller needs a durable result from a state change on a live workflow. Use a signal to deliver information to a registered `waitForSignal()` waiter.

Assuming `durable` is your workflow resource, define and register an ordinary task:

```ts
const changeAddress = r
  .task("change-address")
  .dependencies({ durable })
  .run(async (input: { address: string }, { durable }) => {
    const d = durable.use();
    await d.setState({ address: input.address });
    return { accepted: true };
  })
  .build();

// On the workflow task, whose state is initialized with replaceState():
tags.durableWorkflow.with({ commands: [changeAddress] });

// From the API, after obtaining the runtime resource value:
const result = await durableRuntime.command(
  executionId,
  changeAddress,
  { address: "New address" },
  { idempotencyKey: requestId },
);
```

Declare the command on each workflow version that accepts it, and register the task in the app. Commands run through Runner's normal task executor, under the target execution lease, in FIFO order. Workflow progress and command handlers do not run concurrently on that execution. A running workflow must reach a suspension or release its lease before a command can run. Commands admitted before the first attempt wait for the workflow to initialize and checkpoint before they execute. Commands can use steps, progress, and typed state; suspension, child workflows, continuation, and rollback fail explicitly. Durable Runner event emissions also create child workflows, so emit those from workflow code; ordinary Runner events remain available inside commands. A workflow cannot await a command targeting itself; call the task directly there.

State is staged privately and committed with the successful result receipt as one atomic store operation. Handler failure discards its staged state. If a command step waits for a concurrency permit, the workflow stays parked until the command settles. Checkpointed effects and private state survive worker takeover. A retried handler must keep its durable call order stable. External effects still need idempotency. Command step identities include the command request, so two requests using the same step name stay distinct.

An optional `idempotencyKey` is scoped by the originally addressed execution and canonical command task. Reusing it returns the original receipt, including after completion; changed input does not replace that request. Initial submission follows a continuation to its live tip. Without a key each call is a new request. `waitTimeoutMs` stops only the caller's wait; it does not cancel the accepted command. Paused workflows retain their queued commands until resume; closing the target fails outstanding requests. Keep a timer worker running to redrive interrupted requests. Command receipts remain available after successful workflow detail collection.

Admission atomically saves one shared wakeup timer per execution alongside its command FIFO. Duplicate callers reuse it, and committing the final receipt removes it. A timer delivery reschedules and releases its claim instead of deleting the wakeup, so a request arriving during delivery stays recoverable. Enable `timers` on at least one process sharing the store. Callers wait using bus notifications with store polling as a fallback; the persisted receipt is always authoritative.

Built-in stores support commands. Custom stores may omit the new capabilities and retain existing behavior; requesting a command without atomic receipt/ownership and command-timer support fails clearly. Command admission, completion, and `rescheduleCommandTimer()` must coordinate FIFO membership and wakeup indexes atomically.

## Child Workflows

### Starting Children

```ts
const childId = await d.workflow("start-child", processPayment, input);
```

This:

- Memoizes `childId` in parent (replay-safe)
- Sets `parentExecutionId` linkage
- Auto-derives `idempotencyKey` from `parentExecutionId + stepId`

### Waiting for Children

```ts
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

Child terminal states:

| Status                | Behavior                       |
| --------------------- | ------------------------------ |
| `completed`           | Returns result                 |
| `failed`              | Throws `DurableExecutionError` |
| `cancelled`           | Throws `DurableExecutionError` |
| `compensation_failed` | Throws `DurableExecutionError` |

---

## Lifecycle Control

Pause, restart, and continue-as-new manage runs without touching workflow code.

```ts
// An operator pauses a noisy workflow, then resumes it later.
await durable.pauseExecution(executionId);
await durable.resumeExecution(executionId);

// A failed run is retried from scratch as a new linked execution.
const rerunId = await durable.restartExecution(executionId);

// Inside a workflow: chapter before history grows unbounded.
if (d.info().stepCount > 500) {
  await d.continueAsNew({ orderId, page: page + 1 });
}
```

Pause stops the run from advancing and records the pre-pause status in `pausedFrom`; resume restores it. Timers and signals still land on wall-clock time while paused, but attempts, polling kicks, and recovery skip the run until resume. Restart rejects active runs: only terminal or paused executions restart, and the new run starts fresh (new input optional, no carried steps or state). Omit `input` to reuse the source input; `{ input: undefined }` explicitly starts without input. Restart does not retarget existing `wait(...)` / `waitForExecution(...)` callers: they stay attached to the source execution, so code that wants the rerun must switch to the returned `rerunId`. Continue-as-new links runs both ways (`continuedAsExecutionId` / `continuedFromExecutionId`); waits, signals, cancel, pause, and resume follow the chain, so callers keep addressing the original id. Restarting a `continued_as_new` run re-runs that run from its own input (restart the tip id for the latest chapter), and is rejected while the chain tip is still active. Once a continuation ancestor is restarted, resume of its paused tip is rejected.

Rules:

- Pause applies to non-terminal runs that are not already stopping.
- Pausing a live attempt aborts its step `signal`; a step body that already finished keeps its result, but no new step, sleep, emit, wait, or continue-as-new starts until resume. The interrupted attempt does not consume a retry.
- A racing cancellation wins over both pause and continue-as-new.
- Restarted runs get `restartedFromExecutionId` / `restartedAsExecutionId` lineage; continued runs get `continuedFromExecutionId` / `continuedAsExecutionId`.
- Continuation chains are bounded (`execution.maxContinuationDepth`, a non-negative integer, default 1000; `0` disables continuations); the over-limit run fails with a clear rejection instead of growing forever.
- Restart with an `idempotencyKey` returns the same rerun on retry once linked.
- Restarting a continued run requires store `acquireLock` and `releaseLock` support to coordinate with a concurrent resume of the chain tip.

## Workflow State

Workflows that need more than step results keep one typed record per execution:

```ts
type Counter = { page: number; total: number };

const current = (await d.getState<Counter>()) ?? { page: 0, total: 0 };
await d.replaceState<Counter>({ ...current, page: current.page + 1 });
await d.sleep(60_000, { stepId: "cooldown" });
// Replay after the sleep sees the historical read: page stays 1.
```

Operators read the same record id-addressed via `durable.getState<Counter>(executionId)`, and break-glass tooling sees it in `operator.getExecutionDetail()`. The payload-free `DurableExecutionState` projection stays lean and excludes it.

State carries across continue-as-new (override with `{ state }`) and never carries across restart. State calls are memoized by call order, like implicit-id `sleep()`/`waitForSignal()` (and checked by the same `implicitInternalStepIds` policy), so keep their order stable across deploys or pass `{ stepId }`. Operator `getState(executionId)` reads the live record and throws for unknown executions.

---

## Compensation / Rollback

Explicit, code-based rollback instead of automatic saga orchestration:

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
      const shipment = await d.step("ship-order", async () => {
        return await shipping.ship(input.orderId);
      });
      return { success: true, shipment };
    } catch (error) {
      await d.rollback(); // Runs compensations in reverse order
      return { success: false, error: error.message };
    }
  })
  .build();
```

Compensation failures result in `compensation_failed` status. Use `operator.retryRollback()` after fixing the underlying issue.

---

## Branching with switch()

Replay-safe conditional logic:

```ts
const result = await d.switch(
  "route",
  order.tier,
  [
    {
      id: "priority",
      match: (tier) => tier === "premium",
      run: async () => "express",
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

**Semantics**:

- First run: evaluate matchers in order, persist winning branch
- Replay: return cached result without re-running matchers
- No match + no fallback: throws

---

## Scheduling & Cron

Durable scheduling persists schedule definitions and timers in the store. The polling loop (not in-memory timers) drives execution, making schedules crash-safe and horizontally scalable.

### How It Works

```
┌────────────────────────────────────────────────────────────────┐
│ ensureSchedule(task, input, {                                  │
│   id: "daily", cron: "0 9 * * *", timezone: "UTC"              │
│ })                                                             │
│                                                                │
│ 1. Persists Schedule record:                                   │
│    { id, workflowKey, input, type: "cron", pattern,            │
│      timezone, active }                                        │
│                                                                │
│ 2. Computes next run: 2025-03-25 09:00:00                      │
│                                                                │
│ 3. Persists Timer record:                                      │
│    { id: "sched:daily", fireAt, scheduleId, type: "scheduled"} │
│                                                                │
└────────────────────────────────────────────────────────────────┘
                               │
                               ▼
┌────────────────────────────────────────────────────────────────┐
│ Timer Processing (timers.enabled: true)                        │
│                                                                │
│ Every tick / wake:                                             │
│ 1. claimReadyTimers(now, availableSlots, workerId, ttlMs)      │
│ 2. handleScheduledTaskTimer(timer):                            │
│    - Create execution (idempotencyKey: "timer:sched:daily:...")│
│    - kickoffExecution() → run workflow                         │
│    - reschedule() → compute next run, persist new timer        │
│                                                                │
└────────────────────────────────────────────────────────────────┘
```

**Key properties**:

| Property        | Description                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------- |
| Idempotent      | Safe to call on every boot. Updates existing schedule if `id` matches.                              |
| Crash-safe      | Schedule + timer in store. Process restart → polling continues.                                     |
| Backpressured   | Workers claim only up to local polling concurrency instead of draining the whole ready set at once. |
| Deduped         | Uses `idempotencyKey: timer:sched:ID:fireAt` to prevent duplicate runs for same tick.               |
| Rebinding guard | Cannot change `workflowKey` on existing schedule (throws).                                          |

### Timer Processing Backpressure

`timers.concurrency` is a per-worker cap, not a global cap.

- One worker with `concurrency: 10` handles up to 10 timers at a time.
- Four workers with `concurrency: 10` can drain up to about 40 timers at a
  time across the cluster.
- This is intentional: backlog recovery after downtime or a cron burst happens
  in controlled waves instead of one unbounded stampede.

Start with the default `10` unless you have measurements showing the store,
queue, and workflow handlers can comfortably sustain more.

> **Note:** When polling is enabled, the durable store must implement
> `claimReadyTimers(...)`. The poller will fail fast on startup rather than
> silently falling back to full ready-set scans.

### One-Time Execution

```ts
// Run at specific time
await durable.schedule(task, input, { at: new Date("2025-06-01T10:00:00Z") });

// Run after delay
await durable.schedule(task, input, { delay: 60_000 }); // 1 min from now
```

Creates a single timer. No schedule record. Timer fires once, execution runs, done.

### Recurring Execution

```ts
// Cron (calendar-based)
await durable.ensureSchedule(task, input, {
  id: "daily-report",
  cron: "0 9 * * *", // 9am daily
  timezone: "UTC",
});

// Interval (fixed delay between kickoffs)
await durable.ensureSchedule(task, input, {
  id: "health-check",
  interval: 30_000, // every 30 seconds
});
```

**Interval vs Cron**:

| Type     | Next Run Calculation     | Use Case                           |
| -------- | ------------------------ | ---------------------------------- |
| Cron     | Next calendar match      | Reports, cleanup at specific times |
| Interval | `lastKickoff + interval` | Health checks, polling             |

**Interval caveat**: Measured from kickoff time, not completion. Long-running tasks may overlap. Use `d.sleep()` at the end of the workflow for completion-based spacing.

**Timezone note**: Cron schedules use the process local timezone when `timezone` is omitted. Set an explicit IANA timezone such as `"UTC"` or `"America/New_York"` for user-facing schedules so DST shifts stay intentional.

### Schedule Management

```ts
await durable.pauseSchedule("daily-report"); // Stop scheduling new runs
await durable.resumeSchedule("daily-report"); // Resume
const schedule = await durable.getSchedule("daily-report");
const all = await durable.listSchedules();
await durable.updateSchedule("daily-report", {
  cron: "0 10 * * *",
  timezone: "UTC",
});
await durable.removeSchedule("daily-report");
```

### Deployment-Owned Schedules

Declare recurring schedules in the workflow resource's `schedules` list to reconcile them at startup. Register `resources.durable`, `durableRegistration`, and `reportWorkflow` in the same Runner app.

```ts
import { resources } from "@bluelibs/runner/node";

const durable = resources.redisWorkflow.fork("billing-durable");
const durableRegistration = durable.with({
  redis: { url: process.env.REDIS_URL! },
  schedules: [
    {
      id: "daily-billing-report",
      task: reportWorkflow,
      input: undefined,
      cron: "0 9 * * *",
      timezone: "UTC",
      priority: 10,
    },
  ],
});
```

Removing an entry stops future occurrences. Already admitted executions keep their original workflow and version, with history governed by the workflow's retention settings. Use `schedules: []` to retire the last schedule. Processes with no `schedules` list leave persisted schedules alone. Set `scheduleReconciliation: { prune: false }` to create or update declared entries and keep omitted schedules. Schedules created through `schedule()` or `ensureSchedule()` stay independently managed. To move one into a deploy list, retire it explicitly and declare it in `schedules`.

Each list is complete for its owner. The owner defaults to `"default"` within the store namespace. Set `scheduleReconciliation: { owner: "billing" }` when different deployments manage separate lists in the same namespace. Keep the owner name stable across upgrades. Updating the declared task can change the workflow key or pinned version for future runs.

For a separate deployment job, call `durable.reconcileSchedules({ owner, schedules })` on the runtime. It applies the list by default. Pass `mode: "preview"` to inspect `upsertScheduleIds`, `removeScheduleIds`, and `missingWorkflows` without writing. The `prune` option is also available on this call.

Supply `availableWorkflows` in the deploy call or in `scheduleReconciliation` to check the entire planned fleet. Include the exact persisted keys and versions available across workers in the namespace, including those used by independently managed schedules. Omit `workflowVersion` for an unversioned implementation. Apply fails before writing if a desired or surviving active schedule has no exact match. Existing workflow executions may still need older implementations after their schedules are retired.

Upgrade all timer workers before applying declared schedules. During rolling deploys, reconcile from one deploy job if different revisions can start against the same namespace. If a backend error interrupts the job, retry the same list. A custom store needs `acquireLock()` and `releaseLock()` to reconcile schedules.

### Cron Format

```
┌───────────── minute (0-59)
│ ┌─────────── hour (0-23)
│ │ ┌───────── day of month (1-31)
│ │ │ ┌─────── month (1-12)
│ │ │ │ ┌───── day of week (0-6)
│ │ │ │ │
* * * * *
```

Common patterns: `0 * * * *` (hourly), `0 0 * * *` (daily midnight), `0 9 * * MON-FRI` (weekdays 9am).

DST example with explicit timezone:

```ts
await durable.ensureSchedule(task, input, {
  id: "daily-ny-report",
  cron: "0 9 * * *",
  timezone: "America/New_York",
});
```

This keeps the schedule at 9:00 AM New York time across DST. On March 13, 2027 it resolves to `2027-03-13T14:00:00.000Z`; on March 14, 2027 it resolves to `2027-03-14T13:00:00.000Z`.

---

## Production Setup

### Dependencies

```bash
npm install ioredis amqplib
```

### Resource Configuration

```ts
import { resources } from "@bluelibs/runner/node";

const durable = resources.redisWorkflow.fork("app-durable");

const durableRegistration = durable.with({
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
```

`concurrency: 10` is a conservative default meant to smooth backlog recovery.
Raise it only after measuring durable store pressure, queue pressure, and timer
handler cost in your own topology.

### Role Separation

**API nodes** (submit work; workers handle execution, timers, and recovery):

```ts
const durableRegistration = durable.with({
  redis: { url: process.env.REDIS_URL! },
  queue: { url: process.env.RABBITMQ_URL! },
  timers: { enabled: false }, // No timer driving
});
```

**Worker nodes** (consume + poll):

```ts
const durableRegistration = durable.with({
  redis: { url: process.env.REDIS_URL! },
  queue: { url: process.env.RABBITMQ_URL!, consume: true },
  timers: { enabled: true, pollIntervalMs: 1000, concurrency: 10 }, // per worker
  recovery: { onStartup: true },
});
```

### Isolation

Resource IDs derive key prefixes. Use different `.fork("id")` values to run multiple durable apps on the same Redis/RabbitMQ.

### RabbitMQ Delivery Authentication

Set the same `queue.deliverySigningKey` on each producer and consumer to
authenticate RabbitMQ envelopes. Use a shared secret of at least 32 bytes.
Drain unsigned deliveries before enabling signing or replacing the key.
RabbitMQ can dead-letter exhausted deliveries. Enable durable recovery to
redispatch abandoned executions. Workers check persisted retry deadlines
before acting on RabbitMQ wake-ups. Use queue permissions to restrict who
can submit or read deliveries.

### Redis Streams Queue

Queue dispatch is optional for both `redisWorkflow` and `postgresWorkflow`.
Omit `queue` or set `queue.enabled: false` to execute workflow attempts locally.
A queue configured with `url` and no `transport` uses RabbitMQ. Set
`queue.transport: "redis-streams"` to use Redis Streams on Redis 6.2 or later.

```ts
const durable = resources.redisWorkflow.fork("app-durable");

const durableRegistration = durable.with({
  redis: { url: process.env.REDIS_URL! },
  queue: { transport: "redis-streams", consume: true },
  timers: { enabled: true },
  recovery: { onStartup: true },
});
```

The Redis preset defaults the queue connection to the store's Redis URL.
For `postgresWorkflow`, provide the Redis URL under
`queue: { transport: "redis-streams", url, consume: true }`. PostgreSQL still
stores executions and timers and can notify result waiters directly.

Give API and worker replicas the same queue name and namespace. Enable
`queue.consume` only on workers. Each consumer processes one delivery at a
time. It renews the delivery while running and can reclaim a delivery
abandoned by another consumer. Set `queue.visibilityTimeoutMs` to a positive
integer to tune the reclaim window, which defaults to 30 seconds. The adapter
removes settled entries from its stream, so reserve that key for Runner's
consumer group.
Use startup recovery or continuous recovery to find orphaned executions
when a broker loses dispatch messages.

### SQLite Backend (Single-Process)

`resources.sqliteWorkflow` (`SqliteStore`) persists durable state in Node >= 22 using built-in `node:sqlite` (`WAL` mode + serialized immediate write transactions) with zero external packages:

```ts
const durable = resources.sqliteWorkflow.fork("app-sqlite");

const durableRegistration = durable.with({
  persist: { filename: "./.runner/durable.sqlite" }, // Defaults to ":memory:"
  timers: { enabled: true },
  recovery: { onStartup: true },
});
```

### PostgreSQL Backend (Multi-Worker)

`resources.postgresWorkflow` persists state in PostgreSQL and coordinates workers with row locks and `FOR UPDATE SKIP LOCKED` timer claims. The resource uses native `LISTEN` / `NOTIFY` to wake result and command waiters across replicas when configured with a connection string or pool options:

```ts
const durable = resources.postgresWorkflow.fork("app-postgres");

const durableRegistration = durable.with({
  postgres: { connectionString: process.env.DATABASE_URL! },
  timers: { enabled: true, pollIntervalMs: 1000, concurrency: 10 },
  recovery: { onStartup: true },
});
```

Each resource uses one dedicated listener connection in addition to its store pool.
Replicas sharing a store namespace also share its notification channel.
Give the listener a direct connection or a session-pooled endpoint. If the store uses
a caller-provided `PgPoolLike`, pass `postgres.connectionString` or `postgres.poolConfig`
alongside it to configure the listener separately. A pool-only configuration uses
local notifications and store polling. Set `eventBus: { postgres: false }` to opt
out, or set `redis: { url }` to select Redis Pub/Sub. Configure `queue` independently
to hand execution off to RabbitMQ or Redis Streams workers. Workers confirm
pause and cancellation against the durable store before acting on Redis
notifications.

Waiters re-read the store when notified and fall back to polling every
5 seconds with native notifications, or every 500 ms with the other bus options.
Tune both result and command polling with `wait.defaultPollIntervalMs`.
Override the interval for an individual result wait with `waitPollIntervalMs`.
Timer processing uses its own `timers.pollIntervalMs` setting.

---

## Scaling & Topology

```
┌───────────────────────────────────────────────────────────┐
│                        Clients                            │
│                 ┌─────────────────────┐                   │
│                 │     API Nodes       │                   │
│                 │  start/signal/wait  │                   │
│                 └──────────┬──────────┘                   │
│                            │                              │
└────────────────────────────┼──────────────────────────────┘
                             │
                 ┌───────────▼───────────┐
                 │       RabbitMQ        │
                 │     Quorum Queue      │
                 └───────────┬───────────┘
                             │
       ┌─────────────────────┼─────────────────────┐
       │                     │                     │
 ┌─────▼─────┐         ┌─────▼─────┐         ┌─────▼─────┐
 │  Worker 1 │         │  Worker 2 │         │  Worker N │
 │  consume  │         │  consume  │         │  consume  │
 │   poll    │         │   poll    │         │   poll    │
 └─────┬─────┘         └─────┬─────┘         └─────┬─────┘
       │                     │                     │
       └─────────────────────┼─────────────────────┘
                             │
                 ┌───────────▼───────────┐
                 │        Redis          │
                 │   State + Pub/Sub     │
                 └───────────────────────┘
```

**Scaling characteristics**:

- Add workers → throughput scales linearly
- Workers coordinate via store (not in-memory state)
- Crash safety: other workers recover orphaned executions
- Locks prevent duplicate processing

---

## Testing

```ts
import { createDurableTestSetup, waitUntil } from "@bluelibs/runner/node";

const { durable, durableRegistration, store } = createDurableTestSetup();

const task = r
  .task("test-workflow")
  .dependencies({ durable })
  .run(async (_, { durable }) => {
    const d = durable.use();
    const signal = await d.waitForSignal(TestSignal);
    return signal.payload;
  })
  .build();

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
const result = await durableRuntime.wait(executionId);

await runtime.dispose();
```

### Virtual Time, Restart, And Replay

`createDurableTestSetup()` keeps its existing behavior. For explicit virtual workflow timers and a fresh Runner container on restart:

```ts
import {
  r,
  resources,
  tags,
  createDurableTestRuntime,
} from "@bluelibs/runner/node";

const test = createDurableTestRuntime();
const durable = test.durable;
const workflow = r
  .task("checkout")
  .dependencies({ durable })
  .tags([tags.durableWorkflow])
  .run(async (_: undefined, { durable }) => {
    const d = durable.use();
    await d.step("prepare", async () => "ready");
    await d.sleep(3_600_000, { stepId: "settlement" });
    return d.step("charge", async () => "charged");
  })
  .build();
const app = r
  .resource("app")
  .register([resources.durable, test.durableRegistration, workflow])
  .build();

await test.run(app);
try {
  const id = await test.backend.start(workflow);
  await test.restartWorker();
  await test.advanceTimeBy(3_600_000);
  const fixture = await test.backend.operator.exportReplay(id);
  const report = await test.replay(workflow, fixture);
  if (!report.compatible) throw new Error(report.issues.join("\n"));
} finally {
  await test.dispose();
}
```

The clock starts at the Unix epoch unless `now` is provided. `advanceTimeBy()` processes sleeps, wait deadlines, and schedules in deadline order, including timers created by resumed work. It leaves global time, execution leases, callback timeout/backoff delays, and heartbeat timers on real time. `restartWorker()` requires live callbacks to settle, preserves durable snapshots, and creates a new isolated Runner container; use `test.backend` again afterward. Real takeover and lease-expiry behavior still requires backend integration tests.

Replay copies the fixture into an isolated memory store and invokes the workflow through normal Runner integration. It checks saved operation order, kind, task identities, and pinned versions on child starts and waits. It reuses completed results and stops at the recorded frontier before an uncached effect. Cached parent steps also skip their nested calls. Unreached or changed operations produce `compatible: false` and `issues`. Put external effects in steps so replay can reuse the saved result. Arbitrary JavaScript outside steps still runs.

### Checkpoint Reset

```ts
const branchId = await durableRuntime.operator.reset(executionId, {
  beforeStep: "charge",
  reason: "Corrected payment provider",
  idempotencyKey: requestId,
});
```

Reset creates and dispatches a new execution with the completed prefix and state at the boundary. It preserves the original execution and its results, pins the original implementation version, and records source/boundary/reason on the branch. The selected operation and later work execute again with new execution/step identities. This can repeat external effects; choose the boundary deliberately. Earlier completed effects are reused, including when a later branch rollback compensates them.

Pause live source workflows first and wait for active ownership to stop. Reset rejects nested, overlapping, or unfinished prefix boundaries. `beforeStep` is the exact recorded operation ID (for example `charge` or `__sleep:settlement`). Replay export and reset take the execution lease to capture consistent data. Built-in stores record ordered history for newly admitted executions; legacy executions and collected successful details cannot be reconstructed. `retention: { onComplete: "retain" }` preserves detail when tooling needs it. A standalone `new DurableOperator(store)` persists a pending branch; a runtime-bound operator dispatches it automatically. The optional reset key deduplicates a source/boundary pair.

### Real Backend Integration Tests

```bash
DURABLE_INTEGRATION=1 \
DURABLE_TEST_REDIS_URL=redis://127.0.0.1:6379 \
DURABLE_TEST_RABBIT_URL=amqp://127.0.0.1:5672 \
npm run coverage:ai
```

---

## Operator & Observability

### Durable Workflows Studio

Runner includes a complete [Durable Workflows Studio example](../examples/durable-workflows-studio/README.md)
that turns the operator APIs into an operations dashboard. It is a reference
application rather than an embedded framework UI, so you can adapt its HTTP
boundary, authentication, and deployment model to your environment.

The overview dashboard combines live freshness, execution and failure metrics,
health insights, activity charts, workflow filters, and recent runs. Execution
views add cursor-paged history, exact-ID lookup, timelines, parent/child trees,
signal and audit history, persisted data, and guarded operator actions. The
schedules dashboard previews and manages cron, interval, and one-time timers.
Execution detail also exposes lifecycle actions (pause, resume, restart),
the workflow state record, and continuation/restart lineage links.

![Durable Workflows Studio overview dashboard](../examples/durable-workflows-studio/docs/shots/10-overview.png)

![Durable Workflows Studio execution tree](../examples/durable-workflows-studio/docs/shots/11-portfolio-tree.png)

![Paused execution with lifecycle actions](../examples/durable-workflows-studio/docs/shots/21-lifecycle-paused.png)

![Continued execution with lifecycle lineage](../examples/durable-workflows-studio/docs/shots/22-continued-lineage.png)

![Workflow state viewer](../examples/durable-workflows-studio/docs/shots/23-workflow-state.png)

Run the live Studio against an in-memory Runner backend:

```bash
cd examples/durable-workflows-studio
npm install
npm run build:all
npm start
```

Then open `http://localhost:4317`. Use `STUDIO_TOKEN` to enable the example's
shared admin-token boundary. For production systems, treat that boundary as a
starting point: the durable operator does not perform authentication or
authorization itself, so enforce both before exposing any read or mutation
endpoint. See the [Studio guide](../examples/durable-workflows-studio/README.md)
for demo mode, deep links, API routes, tests, and the complete
[screenshot gallery](../examples/durable-workflows-studio/docs/shots/).

### Execution Status

```ts
const repo = durable.getRepository(workflowTask);
const execution = await repo.findOneOrFail({ id: executionId });

execution.status; // "pending" | "running" | "sleeping" | ...
execution.current; // Live position (see below)
execution.result; // Final result (when completed)
execution.error; // Error details (when failed)
```

Lifecycle statuses: `paused` (non-terminal; the run resumes from `pausedFrom`) and `continued_as_new` (terminal; the run's successor id is in `continuedAsExecutionId`). Restarted runs link via `restartedFromExecutionId` / `restartedAsExecutionId`; continued runs via `continuedFromExecutionId` / `continuedAsExecutionId`.

### Live Position (`execution.current`)

| Kind               | Meaning                           |
| ------------------ | --------------------------------- |
| `step`             | Running user code in a step       |
| `switch`           | Evaluating branch matchers        |
| `sleep`            | Suspended in `sleep()`            |
| `waitForSignal`    | Suspended in `waitForSignal()`    |
| `waitForExecution` | Suspended in `waitForExecution()` |

Waiting states are durable truth (persisted). Running states are best-effort (may be stale after worker loss).

### Audit Trail

Audit collection is disabled by default.

Enable via config:

```ts
durable.with({
  audit: { enabled: true },
});
```

Events recorded:

- Status transitions
- Step completions (with durations)
- Sleep scheduled/completed
- Signal waiting/delivered/timed-out
- User notes via `d.note()`

Stream to external storage:

```ts
durable.with({
  audit: { enabled: true, emitRunnerEvents: true },
});

// Listen
r.hook("audit-mirror")
  .on(durableEvents.audit.appended)
  .run(async (event) => {
    await writeToColdStorage(event.data.entry);
  });
```

### Durable Runner Events

Import the durable event definitions from the Node entrypoint:

```ts
import { durableEvents } from "@bluelibs/runner/node";
```

To receive these events, enable both durable audit and Runner event emission:

```ts
durable.with({
  audit: { enabled: true, emitRunnerEvents: true },
});
```

Then subscribe with a normal Runner hook:

```ts
import { r } from "@bluelibs/runner";
import { durableEvents } from "@bluelibs/runner/node";

const auditMirror = r
  .hook("audit-mirror")
  .on(durableEvents.audit.appended)
  .run(async (event) => {
    console.log(event.data.entry.kind);
  })
  .build();
```

Available events:

| Event                                   | Meaning                                                                                                                            | Payload                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `durableEvents.audit.appended`          | Fires for every emitted durable audit entry. Use this when you want one stream for mirroring, indexing, or external observability. | `{ entry: DurableAuditEntry }`                              |
| `durableEvents.execution.statusChanged` | A workflow execution changed status, such as moving to `running`, `sleeping`, `completed`, or `failed`.                            | `DurableAuditEntry` with `kind: "execution_status_changed"` |
| `durableEvents.step.completed`          | A durable step completed, including internal framework-managed steps.                                                              | `DurableAuditEntry` with `kind: "step_completed"`           |
| `durableEvents.sleep.scheduled`         | A durable `sleep()` created a persisted timer.                                                                                     | `DurableAuditEntry` with `kind: "sleep_scheduled"`          |
| `durableEvents.sleep.completed`         | A persisted sleep timer fired and the workflow resumed past that sleep checkpoint.                                                 | `DurableAuditEntry` with `kind: "sleep_completed"`          |
| `durableEvents.signal.waiting`          | A workflow started waiting in `waitForSignal(...)`.                                                                                | `DurableAuditEntry` with `kind: "signal_waiting"`           |
| `durableEvents.signal.delivered`        | A signal payload was delivered to a waiting workflow.                                                                              | `DurableAuditEntry` with `kind: "signal_delivered"`         |
| `durableEvents.signal.timedOut`         | A `waitForSignal(...)` timeout fired before a matching signal arrived.                                                             | `DurableAuditEntry` with `kind: "signal_timed_out"`         |
| `durableEvents.emit.published`          | Historical compatibility event for the removed context emit feature; no longer produced by workflow execution.                     | `DurableAuditEntry` with `kind: "emit_published"`           |
| `durableEvents.note.created`            | `durableContext.note(...)` recorded a user audit note.                                                                             | `DurableAuditEntry` with `kind: "note"`                     |

> **Note:** `durableEvents.audit.appended` is the broad umbrella event. The others are typed convenience events derived from the same audit stream, which is a fancy way of saying "same pizza, different slices."

---

## Safety Guarantees

| Guarantee               | Description                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------- |
| Store is truth          | All state persists in `IDurableStore`. Queue/pub-sub are optimizations.             |
| At-least-once execution | Executions retry on failure. Persisted step results are reused on replay.           |
| Durable sleep           | Timers persist. Resume after process restart.                                       |
| Signal delivery         | New signals require a matching waiter. Existing buffered signals drain in order.  |
| Signal history          | Accepted deliveries are journaled per execution and signal ID.                     |
| Recovery                | Startup/manual drains; optional continuous indexed orphan sweeps.                   |
| Ownership               | Built-in stores atomically reject attempt writes after lease expiry or replacement. |

> **Note:** A step body can run again if the process crashes after an external action succeeds but before its result is persisted. For external side effects, use a stable idempotency key when the receiving service supports and enforces it; Runner cannot atomically commit an external action and its checkpoint.

**Reserved step IDs**: Avoid `__` and `rollback:` prefixes.

---

## Custom Backends

### IDurableStore

```ts
interface IDurableStore {
  // Core
  saveExecution(execution: Execution): Promise<void>;
  getExecution(id: string): Promise<Execution | null>;
  listIncompleteExecutions(): Promise<Execution[]>;

  // Steps
  getStepResult(executionId: string, stepId: string): Promise<StepResult | null>;
  saveStepResult(result: StepResult): Promise<void>;

  // Timers
  createTimer(timer: Timer): Promise<void>;
  getReadyTimers(now?: Date): Promise<Timer[]>;
  claimReadyTimers(now: Date, limit: number, workerId: string, ttlMs: number): Promise<Timer[]>;
  markTimerFired(timerId: string): Promise<void>;

  // Schedules
  createSchedule(schedule: Schedule): Promise<void>;
  getSchedule(id: string): Promise<Schedule | null>;
  listSchedules(): Promise<Schedule[]>;

  // Idempotency
  createExecutionWithIdempotencyKey(params): Promise<{ created: boolean; executionId: string }>;

  // Signals
  getSignalState(executionId: string, signalId: string): Promise<DurableSignalState | null>;
  appendSignalRecord(...): Promise<void>;
  bufferSignalRecord(...): Promise<void>;
  // ... see interfaces/store.ts for full contract
}
```

`getReadyTimers()` remains useful for inspection and recovery-style queries.
The live poller uses `claimReadyTimers(...)` so each worker only claims the
number of ready timers it can currently process.

Lifecycle store methods are optional so existing custom stores keep compiling
and running. Using a feature on a store that lacks it fails fast with a clear
lifecycle error:

```ts
interface IDurableStore {
  // Atomic close-and-create for continue-as-new. Resolves false when the
  // prior run is no longer running (a racing operator decision wins).
  createContinuedExecution?(params: {
    priorExecution: Execution;
    successorExecution: Execution;
  }): Promise<boolean>;

  // Workflow-owned typed state record.
  getWorkflowState?(executionId: string): Promise<WorkflowState | null>;
  saveWorkflowState?(state: WorkflowState): Promise<void>;

  // Atomic execution-waiter completion accepts an optional
  // waitTargetExecutionId: the waited-on root, which differs from the
  // registration target when the waiter followed a continuation chain.
  // Stores that support continue-as-new must honor it.
}
```

### IDurableQueue

```ts
interface IDurableQueue {
  enqueue<T>(message: Omit<QueueMessage<T>, "id">): Promise<string>;
  consume<T>(handler: MessageHandler<T>): Promise<void>;
  ack(messageId: string): Promise<void>;
  nack(messageId: string, requeue?: boolean): Promise<void>;
}
```

### IEventBus

```ts
interface IEventBus {
  publish(channel: string, event: BusEvent): Promise<void>;
  subscribe(channel: string, handler: EventHandler): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
}
```

---

## Troubleshooting

| Issue                  | Cause                    | Fix                                        |
| ---------------------- | ------------------------ | ------------------------------------------ |
| Side effect runs twice | Code outside `step()`    | Move to `step()`                           |
| Replay diverges        | Renamed step ID          | Keep IDs stable                            |
| Signals not delivered  | Wrong execution ID       | Verify stored ID matches                   |
| Workflow stuck         | Worker died mid-step     | Recovery loop picks it up                  |
| Compensation fails     | Downstream service issue | Fix issue, use `retryRollback()`           |
| Intervals overlap      | Long-running task        | Use `sleep()` for completion-based spacing |
| Continue rejected      | Run paused or finished   | Call only from a running attempt           |
| Restart rejected       | Run still active         | Wait for terminal state, or pause first    |
| State grows per replay | Blind read-append-write  | Guard appends so writes are idempotent     |
| Store lacks lifecycle  | Custom pre-feature store | Implement the optional store methods       |

---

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
  error?: { message: string; stack?: string; stepId?: string };
  attempt: number;
  maxAttempts: number;
  timeout?: number;
  current?: DurableExecutionCurrent;
  pausedFrom?: ExecutionStatus;
  continuedAsExecutionId?: string;
  continuedFromExecutionId?: string;
  restartedAsExecutionId?: string;
  restartedFromExecutionId?: string;
  inputNeedsValidation?: boolean;
  continuationDepth?: number;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
}

interface WorkflowState<TState = unknown> {
  executionId: string;
  state: TState;
  updatedAt: Date;
}

interface DurableInfo {
  executionId: string;
  attempt: number;
  stepCount: number;
}

interface StepResult<T = unknown> {
  executionId: string;
  stepId: string;
  result: T;
  completedAt: Date;
}

type TimerType =
  | "sleep"
  | "timeout"
  | "scheduled"
  | "cron"
  | "retry"
  | "signal_timeout";

interface Timer {
  id: string;
  executionId?: string;
  scheduleId?: string;
  type: TimerType;
  fireAt: Date;
  status: "pending" | "fired";
}

type ScheduleType = "cron" | "interval";

interface Schedule<TInput = unknown> {
  id: string;
  workflowKey: string;
  type: ScheduleType;
  pattern: string;
  timezone?: string;
  input: TInput | undefined;
  status: "active" | "paused";
  lastRun?: Date;
  nextRun?: Date;
}
```

---

## What's Not Included

| Feature                            | Reason                               |
| ---------------------------------- | ------------------------------------ |
| Exactly-once external side effects | Left to idempotent APIs              |
| Automatic saga orchestration       | Explicit code is clearer             |
| Built-in dashboard                 | Intentionally external               |
| Cross-region sharding              | Out of scope for v1                  |
| Preemptive cancellation            | Node can't interrupt arbitrary async |

These can be added later without breaking the core API.
