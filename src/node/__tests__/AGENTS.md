# Node Test Map

## Scope And Maintenance

These tests mirror `../` Node implementations. Root tests in `../../__tests__/`
cover portable behavior and provide the shared Jest setup.

If you make changes within this directory, update this AGENTS.md in the same change to reflect affected responsibilities, entry points, contracts, and tests. Keep it concise and accurate; avoid artificial edits when guidance is unchanged.

## Where To Start

- `durable/core/service/`: workflow orchestration, queue roles, recovery, result waiting, and cross-worker step concurrency (live Redis uses `DURABLE_TEST_REDIS_URL`).
- `DurableService.priority.unit.test.ts` covers execution/schedule priority validation, persistence, propagation, and updates; store timer suites cover priority-first claim ordering.
- `durable/core/lifecycle/`: pause, resume, cancel, restart, continuation, and workflow state replay.
- `durable/core/managers/`: lock/admission ownership, timer polling, transitions, and signal races.
- `durable/core/durable-context/`, `durable/core/audit/`: replayable actions and observability.
- `durable/store/`: memory/file/Redis/SQL parity, snapshots, indexes, waiters, and atomic mutation. Live PostgreSQL tests exercise concurrent boot, leases, signals, and commands.
- `durable/resources/`, `durable/helpers/`: Runner backend wiring and shared focused helpers; deployment suites verify saved listener order and current handlers, while `durableEventBridge.keys.test.ts` covers event moves, parent replay, deduplication, compensation, and key collisions.
- `durable/bus/`, `durable/queue/`, `durable/tags/`, `durable/emitters/`: adapter and discovery contracts.
- `shell/`: socket safety, handshake, native REPL, read-only scope, app isolation, and shutdown.
- `resilience/`: policy identity, cancellation, permit leases, local/distributed coordination.
- `cache/`: Redis provider ownership, invalidation, shared budgets, and bookkeeping.
- `queue/`: shared memory loop and mocked RabbitMQ transport recovery.
- `event-lanes/`, `rpc-lanes/`, `remote-lanes/`: lane routing, bindings, identity propagation, and transport behavior.
- `exposure/`: HTTP request handlers, auth, CORS, lifecycle, multipart, and response streams.
- `http/`, `files/`, `upload/`: Node clients, input-file utilities, and upload manifests.
  `http-smart-client.request-lifecycle.test.ts` covers raw source errors, multipart
  response timeouts, and JSON serialization timing with and without request hooks.
- `core/`, `exports/`: Node entry-point and built-in resource contracts.
- `type-tests/durable/`: compile-time workflow/resource/lifecycle contracts (`*.type-test.ts`, not Jest suites).

## Test Contracts

- Step concurrency tests cover obsolete window responses, callback settlement after ownership loss, and retry budgets restored by another worker.
- Cluster recovery tests cover bounded metadata sweeps, healthy waits, claim contention, cooldown, and takeover with a late stale worker. Store ownership tests cover atomic fencing; `RedisStore.ownership.real.integration.test.ts` verifies Lua commits across independent clients under the fault-integration gate.
- `durable/core/service/DurableService.timers.test.ts` covers preferred timer settings, legacy polling compatibility, field-wise precedence, cadence/claim limits, and explicit startup; existing polling suites retain legacy service coverage.
- `durable/core/service/DurableService.reconcileSchedules*.test.ts` covers startup pruning and history retention, managed schedule ownership, fleet-version preflight, and replacement during an in-flight timer delivery.
- Capability suites cover legacy calls/types, task-step DI, progress/retry recovery, scheduled routing across versions, command state isolation when steps park, and replay/reset with parallel waits and pinned children. `RedisStore.capabilities.real.integration.test.ts` verifies atomic receipts, stale-owner fencing, and branch/index commits with child version metadata against live Redis.
- Preserve deprecated task-definition step compatibility tests. `taskDependencySteps.test.ts` verifies the recommended injected-task callback pattern, explicit cancellation/idempotency forwarding, checkpoint replay after restart, and independent task invocation; type fixtures retain both call forms.
- Command timer/waiting suites cover concurrent duplicate callers, final-drain admissions, polling while subscription is stalled, and new requests during older timer delivery. `RedisStore.commandTimers.real.integration.test.ts` checks shared FIFO/timer indexes across clients and uses Redis WATCH to prove repeated history phases do not write.
- `PostgresEventBus.test.ts` covers listener reconnect, opaque wake-up routing, and disposal. The live PostgreSQL suite verifies that a separate Runner runtime receives a result before its first fallback poll, with a single-slot store pool.
- Redis Streams integration tests verify actual broker reclaim, stale settlement, cooldown renewal, and dispatch through both the Redis and PostgreSQL workflow presets.
- Redis Streams unit tests verify group recovery and malformed-message logging without infrastructure. PostgreSQL preset wiring covers Redis Streams in the config-only suite.
- `SqliteStore.test.ts` verifies ordered batch timer claims on a connection with a 999-variable limit.
- Test the public behavior and failure outcomes; use targeted internal tests for races and ownership.
- Keep each `run(app)` isolated; dispose runtimes/backends, remove temporary files, and close sockets.
- Preserve canonical runtime addressing versus durable persistence/delivery identities in fixtures.
- Use bounded condition polling (`durable/test-utils.ts`) where state transitions are asynchronous.
- Shell `helpers.ts` supplies Unix/platform and terminal helpers; retain those gates.
- Real Redis/RabbitMQ suites are opt-in and have per-suite environment gates.
  Read the suite header before running; a skipped infrastructure suite is not live-backend verification.
- Resilience live Redis tests use `RESILIENCE_REDIS_URL`.
- Durable real-store fault tests use `REAL_INFRASTRUCTURE_FAULT_INTEGRATION=1`
  plus `REAL_INFRASTRUCTURE_REDIS_URL` or `DURABLE_TEST_REDIS_URL` (see suite defaults).
- Keep mocks representative of the backend contract; atomicity still needs real infrastructure when relevant.

## Running And Reviewing

`../../../config/jest/jest.config.js` discovers `src/**/*.test.ts`, installs the
root Jest setup, and excludes test code from coverage collection.
Use root `npm run test -- <searchKey>` for focused code checks; root `npm run qa`
is required for code changes. Do not loosen coverage or hide production files.
Docs-only guide changes follow the root no-QA exception; validate references instead.
