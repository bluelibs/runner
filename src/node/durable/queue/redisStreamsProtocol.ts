import { check, Match } from "../../../tools/check";
import type { QueueMessage } from "../core/interfaces/queue";
import { createIORedisClient } from "../optionalDeps/ioredis";

export const consumerGroup = "runner";
export const firstStreamId = "0-0";

export type StreamEntry = [id: string, fields: string[]];

export interface RedisStreamsClient {
  duplicate(options?: Record<string, unknown>): RedisStreamsClient;
  disconnect(): void;
  xgroup(
    command: "CREATE",
    key: string,
    group: string,
    id: string,
    flag: "MKSTREAM",
  ): Promise<unknown>;
  xadd(key: string, id: "*", field: string, value: string): Promise<string>;
  xreadgroup(
    ...args: Array<string | number>
  ): Promise<Array<[string, StreamEntry[]]> | null>;
  xautoclaim(
    ...args: Array<string | number>
  ): Promise<[string, StreamEntry[], string[]?]>;
  eval(
    script: string,
    keys: number,
    ...args: Array<string | number>
  ): Promise<number>;
}

export interface StreamConsumer {
  id: string;
  reader: RedisStreamsClient;
  cursor: string;
}

function isRedisReply(error: unknown, code: "BUSYGROUP" | "NOGROUP"): boolean {
  return error instanceof Error && error.message.startsWith(`${code} `);
}

async function ensureConsumerGroup(
  client: RedisStreamsClient,
  stream: string,
): Promise<void> {
  try {
    await client.xgroup(
      "CREATE",
      stream,
      consumerGroup,
      firstStreamId,
      "MKSTREAM",
    );
  } catch (error) {
    if (!isRedisReply(error, "BUSYGROUP")) throw error;
  }
}

export async function openStreamsClient(
  url: string,
  stream: string,
): Promise<RedisStreamsClient> {
  const client = createIORedisClient(url, {
    maxRetriesPerRequest: 1,
  }) as RedisStreamsClient;
  try {
    await ensureConsumerGroup(client, stream);
    // Check that Redis supports reclaim before accepting workflow submissions.
    await client.xautoclaim(
      stream,
      consumerGroup,
      "runner-probe",
      Number.MAX_SAFE_INTEGER,
      firstStreamId,
      "COUNT",
      1,
    );
    return client;
  } catch (error) {
    client.disconnect();
    throw error;
  }
}

export async function readStreamEntry(
  stream: string,
  consumer: StreamConsumer,
  visibilityTimeoutMs: number,
  readBlockMs: number,
  isActive: () => boolean,
): Promise<StreamEntry | undefined> {
  try {
    const [cursor, claimed] = await consumer.reader.xautoclaim(
      stream,
      consumerGroup,
      consumer.id,
      visibilityTimeoutMs,
      consumer.cursor,
      "COUNT",
      1,
    );
    consumer.cursor = cursor;
    if (claimed.length) return claimed[0];
    if (!isActive()) return undefined;
    const streams = await consumer.reader.xreadgroup(
      "GROUP",
      consumerGroup,
      consumer.id,
      "COUNT",
      1,
      "BLOCK",
      readBlockMs,
      "STREAMS",
      stream,
      ">",
    );
    return streams?.[0]?.[1][0];
  } catch (error) {
    if (!isRedisReply(error, "NOGROUP") || !isActive()) throw error;
    // A restarted Redis or an evicted stream can lose the consumer group.
    await ensureConsumerGroup(consumer.reader, stream);
    consumer.cursor = firstStreamId;
    return undefined;
  }
}

const messageShape = {
  type: Match.OneOf("execute", "resume", "schedule"),
  payload: Match.Optional(Match.Any),
  maxAttempts: Match.PositiveInteger,
  createdAt: Match.PositiveInteger,
} as const;

export function decodeMessage(
  [id, fields]: StreamEntry,
  attempts: number,
): QueueMessage {
  const body: unknown = JSON.parse(fields[0] === "message" ? fields[1] : "");
  const message = check(body, messageShape);
  return {
    ...message,
    id,
    attempts,
    ...(attempts > 1 ? { reclaimed: true as const } : {}),
    payload: message.payload,
    createdAt: new Date(message.createdAt),
  };
}

export type DeliveryOperation = "attempts" | "heartbeat" | "retry" | "settle";

// Only the current owner may settle or refresh a pending entry. JUSTID preserves
// the broker's delivery counter when a heartbeat or retry changes its idle time.
export const updateDelivery = `
local row = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)[1]
if not row or row[2] ~= ARGV[3] then return 0 end
if ARGV[4] == 'attempts' then return row[4] end
if ARGV[4] == 'settle' then
  redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
  redis.call('XDEL', KEYS[1], ARGV[2])
else
  local idle = 0
  if ARGV[4] == 'retry' then idle = ARGV[5] end
  redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[3], 0, ARGV[2], 'IDLE', idle, 'JUSTID')
end
return 1
`;

// Deleting a consumer with pending work destroys the group's ability to reclaim it.
export const removeEmptyConsumer = `
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], '-', '+', 1, ARGV[2])
if #pending ~= 0 then return 0 end
redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], ARGV[2])
return 1
`;
