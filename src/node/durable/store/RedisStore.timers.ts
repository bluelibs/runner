import { durableStoreShapeError } from "../../../errors";
import {
  ExecutionStatus,
  TimerStatus,
  type Execution,
  type Timer,
} from "../core/types";
import { saveExecutionIfStatus } from "./RedisStore.executionState";
import type { RedisStoreRuntime } from "./RedisStore.runtime";
import { executionTimerIndexKey } from "./RedisStore.recovery";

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
    runtime.serializer.stringify(timer),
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
  );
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
      local claimed = {}
      local offset = 0
      local scanned = 0
      local maxScanned = math.max(limit * 50, 2000)

      while #claimed < limit and scanned < maxScanned do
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
        local removed = 0
        local claimKeys = {}
        for index, timerId in ipairs(timerIds) do
          claimKeys[index] = claimKeyPrefix .. timerId
        end
        local existingClaims = redis.call("mget", unpack(claimKeys))

        for index, timerId in ipairs(timerIds) do
          if #claimed >= limit then
            break
          end

          if existingClaims[index] == false then
            local claimKey = claimKeys[index]
            if redis.call("set", claimKey, workerId, "PX", ttlMs, "NX") then
              local current = redis.call("hget", KEYS[2], timerId)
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
                    redis.call("zrem", KEYS[1], timerId)
                    removed = removed + 1
                  end
                end
              else
                redis.call("del", claimKey)
                redis.call("zrem", KEYS[1], timerId)
                removed = removed + 1
              end
            end
          end
        end

        offset = offset + #timerIds - removed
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

  const outcome = await runtime.redis.eval(
    `
      local stepPayload = redis.call("hget", KEYS[1], ARGV[1])
      if not stepPayload then
        return { 0 }
      end

      local okStep, step = pcall(cjson.decode, stepPayload)
      if not okStep or type(step) ~= "table" or type(step.result) ~= "table" then
        return { 0 }
      end
      if step.result.state ~= "sleeping" or step.result.timerId ~= ARGV[2] then
        return { 0 }
      end

      redis.call("hset", KEYS[1], ARGV[1], ARGV[3])
      local execPayload = redis.call("get", KEYS[2])
      return { 1, execPayload or false }
    `,
    2,
    runtime.stepBucketKey(params.executionId),
    runtime.executionKey(params.executionId),
    params.stepId,
    params.timerId,
    completedPayload,
  );

  if (!Array.isArray(outcome)) {
    durableStoreShapeError.throw({
      message: "Unexpected Redis commitSleepTimer response shape",
    });
  }

  const parts = outcome as unknown[];
  if (Number(parts[0]) !== 1) {
    return { completed: false, execution: null };
  }

  const rawExec = runtime.parseRedisString(parts[1]);
  const execution = rawExec
    ? (runtime.serializer.parse(rawExec) as Execution)
    : null;

  if (
    execution &&
    execution.status === ExecutionStatus.Sleeping &&
    execution.current?.stepId === params.stepId &&
    execution.current.kind === "sleep"
  ) {
    const clearedExecution: Execution = {
      ...execution,
      current: undefined,
      updatedAt: params.completedAt,
    };
    await saveExecutionIfStatus(runtime, clearedExecution, [
      ExecutionStatus.Sleeping,
    ]);
    return { completed: true, execution: clearedExecution };
  }

  return { completed: true, execution };
}
