import {
  ExecutionStatus,
  isExecutionTerminal,
  MAX_SIGNAL_HISTORY_PER_KEY,
  type DurableSignalWaiter,
  type Timer,
} from "../core/types";
import type { SignalDeliveryCommit } from "../core/interfaces/store";
import type { RedisStoreRuntime } from "./RedisStore.runtime";
import { createRedisSignalState } from "./RedisStore.signalState";
import { encodeSignalRecord } from "./RedisStore.signalRecordCodec";
import { executionTimerIndexKey } from "./RedisStore.recovery";

const terminalStatusesLua = Object.values(ExecutionStatus)
  .filter(isExecutionTerminal)
  .map((status) => `["${status}"] = true`)
  .join(", ");

export async function upsertSignalWaiter(
  runtime: RedisStoreRuntime,
  waiter: DurableSignalWaiter,
): Promise<void> {
  const member = `${waiter.sortKey}\n${waiter.stepId}`;
  const script = `
    local existingMember = redis.call("hget", KEYS[3], ARGV[1])
    if existingMember and existingMember ~= ARGV[2] then
      redis.call("zrem", KEYS[1], existingMember)
      redis.call("hdel", KEYS[2], existingMember)
    end
    redis.call("zadd", KEYS[1], 0, ARGV[2])
    redis.call("hset", KEYS[2], ARGV[2], ARGV[3])
    redis.call("hset", KEYS[3], ARGV[1], ARGV[2])
    redis.call("sadd", KEYS[4], ARGV[4])
    return "OK"
  `;

  await runtime.redis.eval(
    script,
    4,
    runtime.signalWaiterOrderKey(waiter.executionId, waiter.signalId),
    runtime.signalWaiterPayloadKey(waiter.executionId, waiter.signalId),
    runtime.signalWaiterStepKey(waiter.executionId, waiter.signalId),
    runtime.signalIdsKey(waiter.executionId),
    waiter.stepId,
    member,
    runtime.serializer.stringify(waiter),
    waiter.signalId,
  );
}

export async function peekNextSignalWaiter(
  runtime: RedisStoreRuntime,
  executionId: string,
  signalId: string,
): Promise<DurableSignalWaiter | null> {
  const outcome = await runtime.redis.eval(
    `
      local member = redis.call("zrange", KEYS[1], 0, 0)[1]
      if not member then
        return nil
      end

      return redis.call("hget", KEYS[2], member)
    `,
    2,
    runtime.signalWaiterOrderKey(executionId, signalId),
    runtime.signalWaiterPayloadKey(executionId, signalId),
  );
  runtime.assertEvalResultNotError(outcome);
  const payload = runtime.parseRedisString(outcome);
  return payload
    ? (runtime.serializer.parse(payload) as DurableSignalWaiter)
    : null;
}

export async function commitSignalDelivery(
  runtime: RedisStoreRuntime,
  params: SignalDeliveryCommit,
  resumeTimer?: Timer,
): Promise<boolean> {
  const result = await runtime.redis.eval(
    `
      local executionPayload = redis.call("get", KEYS[9])
      if not executionPayload then
        return 0
      end
      local okExecution, execution = pcall(cjson.decode, executionPayload)
      if not okExecution or type(execution) ~= "table" or type(execution.status) ~= "string" then
        return "__error__:Corrupted durable execution payload"
      end
      local terminalStatuses = { ${terminalStatusesLua} }
      if terminalStatuses[execution.status] then
        return 0
      end

      local stepPayload = redis.call("hget", KEYS[2], ARGV[1])
      if not stepPayload then
        return 0
      end

      local okStep, step = pcall(cjson.decode, stepPayload)
      if not okStep or type(step) ~= "table" or type(step.result) ~= "table" then
        return 0
      end
      if step.result.state ~= "waiting" then
        return 0
      end
      if step.result.signalId ~= cjson.null and step.result.signalId ~= nil and step.result.signalId ~= ARGV[2] then
        return 0
      end

      local member = redis.call("hget", KEYS[5], ARGV[1])
      if not member then
        return 0
      end

      local currentSignalState = redis.call("get", KEYS[1])
      local okState, state = pcall(cjson.decode, currentSignalState or ARGV[4])
      if not okState then
        return "__error__:Corrupted durable signal state"
      end
      local okRecord, record = pcall(cjson.decode, ARGV[5])
      if not okRecord then
        return "__error__:Invalid durable signal record payload"
      end

      table.insert(state.history, record)
      local maxHistory = tonumber(ARGV[7]) or 0
      while maxHistory > 0 and #state.history > maxHistory do
        table.remove(state.history, 1)
      end
      redis.call("set", KEYS[1], cjson.encode(state))
      redis.call("sadd", KEYS[8], ARGV[2])
      -- Stored verbatim: a cjson round-trip would rewrite the user payload.
      redis.call("hset", KEYS[2], ARGV[1], ARGV[3])
      redis.call("zrem", KEYS[3], member)
      redis.call("hdel", KEYS[4], member)
      redis.call("hdel", KEYS[5], ARGV[1])

      if ARGV[6] ~= "" then
        redis.call("hdel", KEYS[6], ARGV[6])
        redis.call("zrem", KEYS[7], ARGV[6])
        redis.call("srem", KEYS[10], ARGV[6])
      end
      if ARGV[8] ~= "" then
        redis.call("hset", KEYS[6], ARGV[8], ARGV[9])
        redis.call("zadd", KEYS[7], ARGV[10], ARGV[8])
        redis.call("sadd", KEYS[10], ARGV[8])
      end

      return 1
    `,
    10,
    runtime.signalKey(params.executionId, params.signalId),
    runtime.stepBucketKey(params.executionId),
    runtime.signalWaiterOrderKey(params.executionId, params.signalId),
    runtime.signalWaiterPayloadKey(params.executionId, params.signalId),
    runtime.signalWaiterStepKey(params.executionId, params.signalId),
    runtime.timersKey(),
    runtime.timersScheduleKey(),
    runtime.signalIdsKey(params.executionId),
    runtime.executionKey(params.executionId),
    executionTimerIndexKey(runtime, params.executionId),
    params.stepId,
    params.signalId,
    runtime.serializer.stringify(params.stepResult),
    runtime.serializer.stringify(
      createRedisSignalState(params.executionId, params.signalId),
    ),
    encodeSignalRecord(runtime, params.signalRecord),
    params.timerId ?? "",
    `${MAX_SIGNAL_HISTORY_PER_KEY}`,
    resumeTimer?.id ?? "",
    resumeTimer ? runtime.serializer.stringify(resumeTimer) : "",
    resumeTimer?.fireAt.getTime() ?? 0,
  );
  runtime.assertEvalResultNotError(result);
  return Number(result) === 1;
}

export async function takeNextSignalWaiter(
  runtime: RedisStoreRuntime,
  executionId: string,
  signalId: string,
): Promise<DurableSignalWaiter | null> {
  const outcome = await runtime.redis.eval(
    `
      local member = redis.call("zrange", KEYS[1], 0, 0)[1]
      if not member then
        return nil
      end

      local payload = redis.call("hget", KEYS[2], member)
      redis.call("zrem", KEYS[1], member)
      redis.call("hdel", KEYS[2], member)

      if payload then
        local okPayload, decoded = pcall(cjson.decode, payload)
        if not okPayload then
          return "__error__:Corrupted durable signal waiter payload"
        end
        if decoded and decoded.stepId then
          redis.call("hdel", KEYS[3], decoded.stepId)
        end
      end

      return payload
    `,
    3,
    runtime.signalWaiterOrderKey(executionId, signalId),
    runtime.signalWaiterPayloadKey(executionId, signalId),
    runtime.signalWaiterStepKey(executionId, signalId),
  );
  runtime.assertEvalResultNotError(outcome);
  const payload = runtime.parseRedisString(outcome);
  return payload
    ? (runtime.serializer.parse(payload) as DurableSignalWaiter)
    : null;
}

export async function deleteSignalWaiter(
  runtime: RedisStoreRuntime,
  executionId: string,
  signalId: string,
  stepId: string,
): Promise<void> {
  await runtime.redis.eval(
    `
      local member = redis.call("hget", KEYS[3], ARGV[1])
      if not member then
        return 0
      end

      redis.call("zrem", KEYS[1], member)
      redis.call("hdel", KEYS[2], member)
      redis.call("hdel", KEYS[3], ARGV[1])
      return 1
    `,
    3,
    runtime.signalWaiterOrderKey(executionId, signalId),
    runtime.signalWaiterPayloadKey(executionId, signalId),
    runtime.signalWaiterStepKey(executionId, signalId),
    stepId,
  );
}
