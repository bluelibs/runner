# Durable Workflows

## Scope And Maintenance

This module persists workflow progress so execution can resume after waits,
retries, process restarts, and operator actions. Follow the Node and root guides.

If you make changes within this directory, update this AGENTS.md in the same change to reflect affected responsibilities, entry points, contracts, and tests. Keep it concise and accurate; avoid artificial edits when guidance is unchanged.

## Read In This Order

1. `index.ts` for the public surface and `core/interfaces/` for backend/runtime contracts.
2. [core/AGENTS.md](core/AGENTS.md) for execution, replay, admission, and lifecycle ownership.
3. [store/AGENTS.md](store/AGENTS.md) for memory/file/Redis persistence and atomic operations.
4. `resources/{memoryDurableResource,redisDurableResource,sqliteDurableResource,postgresDurableResource}.ts` for Runner wiring.
5. `../../../readmes/DURABLE_WORKFLOWS_AI.md` for usage; the longer guide is `DURABLE_WORKFLOWS.md` alongside it.

## Directory Map

- `bridge/`: durable event policy, per-run dispatch, persisted hook plans, compensation recovery, and parent linkage.
- `core/`: service/resource/context/operator facades, typed interfaces, and focused managers.
- `store/`: durable records, indexes, waiters, schedules, snapshots, SQL adapters (`SqliteStore`, `PostgresStore`), and lock ownership.
- `queue/`: memory, RabbitMQ, and Redis Streams execution delivery. RabbitMQ delegates shared transport to `../queue/`. Redis Streams owns one stream and consumer group per queue.
- `bus/`: memory, Redis pub/sub, PostgreSQL result and command wake-ups, and no-op notifications.
- `resources/`: built-in backend composition (`memoryWorkflow`, `redisWorkflow`, `sqliteWorkflow`, `postgresWorkflow`), isolation defaults, and shutdown abort hook.
- `tags/`: workflow key/admission/signal/default-priority metadata and durable runtime discovery.
- `emitters/` and `events.ts`: translate audit records into Runner events.
- `optionalDeps/`: lazy access to Redis, RabbitMQ, SQLite (`node:sqlite`), and PostgreSQL (`pg`) dependencies.
- `test-utils.ts`: unchanged disposable setup and bounded polling; `test-runtime.ts` adds Runner-backed virtual workflow timers, settled-worker restart, and structural replay checks.

## Contracts To Preserve

- Durable `workflowKey` is a persistence identity: tags may override the canonical task id.
  `core/managers/TaskRegistry.ts` resolves compatibility aliases and rejects collisions.
- Execution, step, signal, timer, schedule, and lock ids have separate roles; preserve exact identities.
- Durable event policy `key` separates event persistence identity from canonical addressing. Hook membership and backend identity remain independently validated; context bus emission is not a supported workflow API.
- `resources/isolation.ts` encodes the complete namespace into default Redis prefixes and queue names.
- Memory backends own state per instance. File persistence and SQLite (`SqliteStore`) target single-process local deployments; Redis and PostgreSQL (`PostgresStore`) support shared multi-worker backend state.
- Step `concurrency` derives pools from persisted workflow key + explicit step ID or an explicit shared key; full pools durably suspend and free workflow admission.
- Store records determine correctness; bus messages wake waiters and do not replace durable state.
- PostgreSQL wake-ups use a dedicated session scoped to the store namespace. Keep the poll fallback independent of listener health. Database notifications may trigger reads only. Remote cancellation and pause still use the shared store fallback.
- RabbitMQ signing authenticates delivery contents. RabbitMQ dispatch is advisory, respects persisted retry deadlines, and settles exhausted deliveries at the broker.
- Queue creation and queue consumption are separate settings; built-ins consume only with `queue.consume: true`.
- Redis Streams settlement and renewal check the current Redis delivery owner atomically. Reclaim preserves broker attempts across workers. Graceful cooldown leaves in-flight deliveries renewable until draining and removes consumer records only when they have no pending work.
- Redis Streams consumers recreate a missing group from the beginning of the surviving stream. Store recovery still owns redispatch after actual message loss.
- Redis Streams visibility timeouts must be positive integers. Discarded envelopes log the stream entry ID without recording broker payloads or parse errors.
- Runner integration owns an `AsyncLocalStorage` per durable runtime, not one process-wide workflow context.
- Cooldown stops admission/consumers before disposal drains and tears down backends.
- Audit emission is best effort and must not change workflow correctness.

## Tests And Acceptance

Tests mirror this tree in `../__tests__/durable/`; start with `core/service/`,
`core/lifecycle/`, and `store/` for behavioral changes. Backend wiring tests are
in `../__tests__/durable/resources/`. Verify replay after a wait/restart, lifecycle
races, persistence identity, and isolation for the affected contract.
Run focused tests before root QA for code changes; guide-only edits use the root docs exception.
