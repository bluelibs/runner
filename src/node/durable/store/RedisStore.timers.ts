import {
  durableExecutionInvariantError,
  durableStoreShapeError,
} from "../../../errors";
import {
  ExecutionStatus,
  TimerStatus,
  type Execution,
  type StepResult,
  type Timer,
} from "../core/types";
import { parseSleepState } from "../core/utils";
import { compareReadyTimers } from "../core/timerPriority";
import {
  executionIndexArgs,
  writeExecutionIndexScript,
} from "./RedisStore.executionIndex";
import type { RedisStoreRuntime } from "./RedisStore.runtime";
import { executionTimerIndexKey } from "./RedisStore.recovery";

const MAX_SLEEP_COMMIT_ATTEMPTS = 5;

function parsePendingTimerPayloads(
  runtime: RedisStoreRuntime,
  payloads: unknown[],
): Timer[] {
  return payloads
    .map((payload) =>
      typeof payload === "string"
        ? (runtime.serializer.parse(payload) as Timer)
        : null,
    )
    .filter(
      (timer): timer is Timer =>
        timer !== null && timer.status === TimerStatus.Pending,
    );
}

function parseClaimedTimerPayloads(
  runtime: RedisStoreRuntime,
  payloads: unknown,
): Timer[] {
  if (!Array.isArray(payloads)) {
    durableStoreShapeError.throw({
      message: "Unexpected Redis claimed timer response shape",
    });
  }

  const claimedPayloads = payloads as unknown[];

  return claimedPayloads.map((payload: unknown) => {
    if (typeof payload !== "string") {
      return durableStoreShapeError.throw({
        message: "Unexpected Redis claimed timer payload shape",
      });
    }

    const timer = runtime.serializer.parse(payload) as Timer;
    if (timer.status !== TimerStatus.Pending) {
      return durableStoreShapeError.throw({
        message: `Unexpected claimed timer status '${String(timer.status)}'`,
      });
    }

    return timer;
  });
}

export async function createTimer(
  runtime: RedisStoreRuntime,
  timer: Timer,
): Promise<void> {
  let effectiveTimer = timer;
  if (timer.executionId !== undefined && timer.priority === undefined) {
    const rawExecution = await runtime.redis.get(
      runtime.executionKey(timer.executionId),
    );
    if (typeof rawExecution === "string") {
      const executionPriority =
        runtime.serializer.parse<Execution>(rawExecution).priority;
      if (executionPriority !== undefined) {
        effectiveTimer = { ...timer, priority: executionPriority };
      }
    }
  }
  await runtime.redis.eval(
    `
      redis.call("hset", KEYS[1], ARGV[1], ARGV[2])
      redis.call("zadd", KEYS[2], ARGV[3], ARGV[1])
      if ARGV[4] ~= "" then redis.call("sadd", ARGV[4], ARGV[1]) end
      return "OK"
    `,
    2,
    runtime.timersKey(),
    runtime.timersScheduleKey(),
    timer.id,
    runtime.serializer.stringify(effectiveTimer),
    timer.fireAt.getTime(),
    timer.executionId === undefined
      ? ""
      : executionTimerIndexKey(runtime, timer.executionId),
  );
}

export async function getReadyTimers(
  runtime: RedisStoreRuntime,
  now: Date,
): Promise<Timer[]> {
  const timerIdsUnknown = await runtime.redis.zrangebyscore(
    runtime.timersScheduleKey(),
    0,
    now.getTime(),
  );
  const timerIds =
    Array.isArray(timerIdsUnknown) &&
    timerIdsUnknown.every((timerId) => typeof timerId === "string")
      ? timerIdsUnknown
      : [];
  if (timerIds.length === 0) return [];

  const pipeline = runtime.redis.pipeline();
  timerIds.forEach((id) => pipeline.hget(runtime.timersKey(), id));
  const results = await pipeline.exec();
  if (!results) return [];

  return parsePendingTimerPayloads(
    runtime,
    results.map(([, result]) => result),
  ).sort(compareReadyTimers);
}

export async function claimReadyTimers(
  runtime: RedisStoreRuntime,
  now: Date,
  limit: number,
  workerId: string,
  ttlMs: number,
): Promise<Timer[]> {
  if (limit <= 0) {
    return [];
  }

  const scanBatch = Math.min(Math.max(limit * 4, 50), 250);
  const result = await runtime.redis.eval(
    `
      local limit = tonumber(ARGV[3]) or 0
      if limit <= 0 then
        return {}
      end

      local nowMs = tonumber(ARGV[1]) or 0
      local nowIso = ARGV[2]
      local workerId = ARGV[4]
      local ttlMs = tonumber(ARGV[5]) or 0
      local scanBatch = tonumber(ARGV[6]) or limit
      local claimKeyPrefix = ARGV[7]
      local pendingStatus = ARGV[8]
      local offset = 0
      local scanned = 0
      local maxScanned = math.max(limit * 20, 1000)
      local candidates = {}
      local staleIds = {}

      while scanned < maxScanned do
        local timerIds = redis.call(
          "zrangebyscore",
          KEYS[1],
          0,
          nowMs,
          "LIMIT",
          offset,
          scanBatch
        )

        if #timerIds == 0 then
          break
        end

        scanned = scanned + #timerIds
        local payloads = redis.call("hmget", KEYS[2], unpack(timerIds))
        for index, timerId in ipairs(timerIds) do
          local current = payloads[index]
          if current then
            local okTimer, timer = pcall(cjson.decode, current)
            if not okTimer then
              return "__error__:Corrupted durable timer payload"
            end

            local fireAt = timer.fireAt
            if type(fireAt) ~= "table" or fireAt.__type ~= "Date" or type(fireAt.value) ~= "string" then
              return "__error__:Corrupted durable timer payload"
            end

            if timer.status ~= pendingStatus then
              table.insert(staleIds, timerId)
            elseif fireAt.value <= nowIso then
              table.insert(candidates, {
                timerId = timerId,
                priority = tonumber(timer.priority) or 0,
                fireAt = fireAt.value,
              })
            end
          else
            table.insert(staleIds, timerId)
          end
        end

        offset = offset + #timerIds
      end

      for _, timerId in ipairs(staleIds) do
        redis.call("zrem", KEYS[1], timerId)
      end

      table.sort(candidates, function(a, b)
        if a.priority ~= b.priority then return a.priority > b.priority end
        if a.fireAt ~= b.fireAt then return a.fireAt < b.fireAt end
        return a.timerId < b.timerId
      end)

      local claimed = {}
      for _, candidate in ipairs(candidates) do
        if #claimed >= limit then
          break
        end

        local claimKey = claimKeyPrefix .. candidate.timerId
        if redis.call("set", claimKey, workerId, "PX", ttlMs, "NX") then
          local current = redis.call("hget", KEYS[2], candidate.timerId)
          if current then
            local okTimer, timer = pcall(cjson.decode, current)
            if not okTimer then
              redis.call("del", claimKey)
              return "__error__:Corrupted durable timer payload"
            end

            local fireAt = timer.fireAt
            if type(fireAt) ~= "table" or fireAt.__type ~= "Date" or type(fireAt.value) ~= "string" then
              redis.call("del", claimKey)
              return "__error__:Corrupted durable timer payload"
            end

            if timer.status == pendingStatus and fireAt.value <= nowIso then
              table.insert(claimed, current)
            else
              redis.call("del", claimKey)
              if timer.status ~= pendingStatus then
                redis.call("zrem", KEYS[1], candidate.timerId)
              end
            end
          else
            redis.call("del", claimKey)
            redis.call("zrem", KEYS[1], candidate.timerId)
          end
        end
      end

      return claimed
    `,
    2,
    runtime.timersScheduleKey(),
    runtime.timersKey(),
    `${now.getTime()}`,
    now.toISOString(),
    `${limit}`,
    workerId,
    `${ttlMs}`,
    `${scanBatch}`,
    runtime.k("timer:claim:"),
    TimerStatus.Pending,
  );
  runtime.assertEvalResultNotError(result);

  return parseClaimedTimerPayloads(runtime, result);
}

export async function markTimerFired(
  runtime: RedisStoreRuntime,
  timerId: string,
): Promise<void> {
  const outcome = await runtime.redis.eval(
    `
      local current = redis.call("hget", KEYS[1], ARGV[1])
      if not current then
        return 0
      end

      local okTimer, timer = pcall(cjson.decode, current)
      if not okTimer then
        return "__error__:Corrupted durable timer payload"
      end
      timer.status = ARGV[2]
      redis.call("hset", KEYS[1], ARGV[1], cjson.encode(timer))
      redis.call("zrem", KEYS[2], ARGV[1])
      return 1
    `,
    2,
    runtime.timersKey(),
    runtime.timersScheduleKey(),
    timerId,
    TimerStatus.Fired,
  );
  runtime.assertEvalResultNotError(outcome);
}

export async function deleteTimer(
  runtime: RedisStoreRuntime,
  timerId: string,
): Promise<void> {
  await runtime.redis.eval(
    `
      redis.call("hdel", KEYS[1], ARGV[1])
      redis.call("zrem", KEYS[2], ARGV[1])
      return 1
    `,
    2,
    runtime.timersKey(),
    runtime.timersScheduleKey(),
    timerId,
  );
}

export async function claimTimer(
  runtime: RedisStoreRuntime,
  timerId: string,
  workerId: string,
  ttlMs: number,
): Promise<boolean> {
  const result = await runtime.redis.set(
    runtime.timerClaimKey(timerId),
    workerId,
    "PX",
    ttlMs,
    "NX",
  );
  return result === "OK";
}

export async function renewTimerClaim(
  runtime: RedisStoreRuntime,
  timerId: string,
  workerId: string,
  ttlMs: number,
): Promise<boolean> {
  const result = await runtime.redis.eval(
    `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("pexpire", KEYS[1], ARGV[2])
      else
        return 0
      end
    `,
    1,
    runtime.timerClaimKey(timerId),
    workerId,
    `${ttlMs}`,
  );
  return Number(result) === 1;
}

export async function releaseTimerClaim(
  runtime: RedisStoreRuntime,
  timerId: string,
  workerId: string,
): Promise<boolean> {
  const result = await runtime.redis.eval(
    `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `,
    1,
    runtime.timerClaimKey(timerId),
    workerId,
  );
  return Number(result) === 1;
}

export async function finalizeClaimedTimer(
  runtime: RedisStoreRuntime,
  timerId: string,
  workerId: string,
): Promise<boolean> {
  const result = await runtime.redis.eval(
    `
      if redis.call("get", KEYS[3]) ~= ARGV[2] then
        return 0
      end

      redis.call("hdel", KEYS[1], ARGV[1])
      redis.call("zrem", KEYS[2], ARGV[1])
      redis.call("del", KEYS[3])
      return 1
    `,
    3,
    runtime.timersKey(),
    runtime.timersScheduleKey(),
    runtime.timerClaimKey(timerId),
    timerId,
    workerId,
  );
  return Number(result) === 1;
}

export async function commitSleepTimer(
  runtime: RedisStoreRuntime,
  params: {
    executionId: string;
    stepId: string;
    timerId: string;
    completedAt: Date;
  },
): Promise<{ completed: boolean; execution: Execution | null }> {
  const completedPayload = runtime.serializer.stringify({
    executionId: params.executionId,
    stepId: params.stepId,
    result: { state: "completed" },
    completedAt: params.completedAt,
  });
  const stepKey = runtime.stepBucketKey(params.executionId);
  const execKey = runtime.executionKey(params.executionId);
  const metadataKey = runtime.k("execution_index_metadata");
  const statesKey = runtime.k("execution_index_states");

  for (let attempt = 0; attempt < MAX_SLEEP_COMMIT_ATTEMPTS; attempt += 1) {
    const pipeline = runtime.redis.pipeline();
    pipeline.hget(stepKey, params.stepId);
    pipeline.get(execKey);
    const results = await pipeline.exec();
    if (!results || results.length < 2) {
      durableStoreShapeError.throw({
        message: "Unexpected Redis commitSleepTimer pipeline response shape",
      });
    }

    const rawStep = runtime.parseRedisString(results![0][1]);
    const rawExec = runtime.parseRedisString(results![1][1]);
    if (!rawStep) {
      return { completed: false, execution: null };
    }

    const step = runtime.serializer.parse<StepResult>(rawStep);
    const state = parseSleepState(step.result);
    if (state?.state !== "sleeping" || state.timerId !== params.timerId) {
      return { completed: false, execution: null };
    }

    const execution = rawExec
      ? (runtime.serializer.parse(rawExec) as Execution)
      : null;
    const shouldClearCurrent =
      execution !== null &&
      execution.status === ExecutionStatus.Sleeping &&
      execution.current?.stepId === params.stepId &&
      execution.current.kind === "sleep";

    let clearedExecution: Execution | null = null;
    let clearedPayload = "";
    let indexMeta = "";
    let indexState = "";
    if (shouldClearCurrent) {
      clearedExecution = {
        ...execution,
        current: undefined,
        updatedAt: params.completedAt,
      };
      clearedPayload = runtime.serializer.stringify(clearedExecution);
      [indexMeta, indexState] = executionIndexArgs(runtime, clearedExecution);
    }

    const outcome = await runtime.redis.eval(
      `
        if redis.call("hget", KEYS[1], ARGV[1]) ~= ARGV[2] then
          return 0
        end

        local currentExec = redis.call("get", KEYS[2]) or ""
        if currentExec ~= ARGV[4] then
          return -1
        end

        redis.call("hset", KEYS[1], ARGV[1], ARGV[3])
        if ARGV[5] == "1" then
          redis.call("set", KEYS[2], ARGV[6])
          ${writeExecutionIndexScript("KEYS[3]", "KEYS[4]", {
            idArg: "ARGV[7]",
            indexArg: "ARGV[8]",
            stateArg: "ARGV[9]",
          })}
        end
        return 1
      `,
      4,
      stepKey,
      execKey,
      metadataKey,
      statesKey,
      params.stepId,
      rawStep,
      completedPayload,
      rawExec ?? "",
      shouldClearCurrent ? "1" : "0",
      clearedPayload,
      params.executionId,
      indexMeta,
      indexState,
    );

    if (outcome === 1) {
      return {
        completed: true,
        execution: clearedExecution ?? execution,
      };
    }
    if (outcome === 0) {
      return { completed: false, execution: null };
    }
    if (outcome === -1) {
      continue;
    }

    durableStoreShapeError.throw({
      message: "Unexpected Redis commitSleepTimer response shape",
    });
  }

  return durableExecutionInvariantError.throw({
    message: `Failed to atomically commit sleep timer '${params.timerId}' after ${MAX_SLEEP_COMMIT_ATTEMPTS} concurrent execution updates.`,
  });
}
