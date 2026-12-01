import { RedisCache } from "../../cache";
import type { SerializerLike } from "../../../serializer";

class FakeRedis {
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly sets = new Map<string, Set<string>>();
  private readonly strings = new Map<string, string>();
  private readonly zsets = new Map<string, Map<string, number>>();

  async del(...keys: string[]) {
    let deletedCount = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) {
        deletedCount += 1;
        continue;
      }
      if (this.hashes.delete(key)) {
        deletedCount += 1;
        continue;
      }
      if (this.sets.delete(key)) {
        deletedCount += 1;
        continue;
      }
      if (this.zsets.delete(key)) {
        deletedCount += 1;
      }
    }

    return deletedCount;
  }

  async exists(key: string) {
    return this.strings.has(key) ? 1 : 0;
  }

  async get(key: string) {
    return this.strings.get(key) ?? null;
  }

  async hdel(key: string, ...fields: string[]) {
    const hash = this.hashes.get(key);
    if (!hash) {
      return 0;
    }

    let deletedCount = 0;
    for (const field of fields) {
      if (hash.delete(field)) {
        deletedCount += 1;
      }
    }

    if (hash.size === 0) {
      this.hashes.delete(key);
    }

    return deletedCount;
  }

  async hget(key: string, field: string) {
    return this.hashes.get(key)?.get(field) ?? null;
  }

  async hset(key: string, field: string, value: string) {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    hash.set(field, value);
    this.hashes.set(key, hash);
    return 1;
  }

  async incrby(key: string, increment: number) {
    const current = Number.parseInt(this.strings.get(key) ?? "0", 10);
    const nextValue = current + increment;
    this.strings.set(key, String(nextValue));
    return nextValue;
  }

  async sadd(key: string, ...members: string[]) {
    const set = this.sets.get(key) ?? new Set<string>();
    let addedCount = 0;
    for (const member of members) {
      if (!set.has(member)) {
        addedCount += 1;
      }
      set.add(member);
    }
    this.sets.set(key, set);
    return addedCount;
  }

  async set(key: string, value: string) {
    this.strings.set(key, value);
    return "OK";
  }

  async smembers(key: string) {
    return [...(this.sets.get(key) ?? new Set<string>())];
  }

  async srem(key: string, ...members: string[]) {
    const set = this.sets.get(key);
    if (!set) {
      return 0;
    }

    let removedCount = 0;
    for (const member of members) {
      if (set.delete(member)) {
        removedCount += 1;
      }
    }

    if (set.size === 0) {
      this.sets.delete(key);
    }

    return removedCount;
  }

  async zadd(key: string, score: number, member: string) {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    zset.set(member, score);
    this.zsets.set(key, zset);
    return 1;
  }

  async zrange(key: string) {
    return [...(this.zsets.get(key) ?? new Map<string, number>()).keys()];
  }

  async zrem(key: string, ...members: string[]) {
    const zset = this.zsets.get(key);
    if (!zset) {
      return 0;
    }

    let removedCount = 0;
    for (const member of members) {
      if (zset.delete(member)) {
        removedCount += 1;
      }
    }

    if (zset.size === 0) {
      this.zsets.delete(key);
    }

    return removedCount;
  }
}

const serializer: SerializerLike = {
  parse: <T = unknown>(payload: string) => JSON.parse(payload) as T,
  stringify: (value: unknown) => JSON.stringify(value),
};

describe("RedisCache ref bookkeeping", () => {
  it("treats empty ref invalidation as a no-op", async () => {
    const redis = new FakeRedis();
    const cache = new RedisCache({
      options: {},
      prefix: "tests:redis:empty-ref-invalidation",
      redis,
      serializer,
      taskId: "tests-redis-empty-ref-invalidation",
    });

    await expect(cache.invalidateRefs([])).resolves.toBe(0);
  });

  it.each([
    ["size", ["a".repeat(64 * 1024)]],
    ["count", Array.from({ length: 1_025 }, (_, index) => String(index))],
  ])("skips a cache write above the ref %s limit", async (_limit, refs) => {
    const redis = new FakeRedis();
    const cache = new RedisCache({
      options: {},
      prefix: "tests:redis:ref-limits",
      redis,
      serializer,
      taskId: "tests-redis-ref-limits",
    });

    await cache.set("a", "initial", { refs: ["user:1"] });
    await cache.set("a", "over limit", { refs });

    await expect(cache.get("a")).resolves.toBe("initial");
    await expect(cache.invalidateRefs(["user:1"])).resolves.toBe(1);
  });

  it("can clear an entry whose persisted ref metadata exceeds the byte limit", async () => {
    const redis = new FakeRedis();
    const cache = new RedisCache({
      options: {},
      prefix: "tests:redis:oversized-stored-refs",
      redis,
      serializer,
      taskId: "tests-redis-oversized-stored-refs",
    });
    const hset = jest.spyOn(redis, "hset");
    await cache.set("a", "initial", { refs: ["user:1"] });
    const [key, entryId] = hset.mock.calls[1];
    const storedRefs = JSON.stringify(["a".repeat(64 * 1024)]);
    await redis.hset(key, entryId, storedRefs);
    const parse = jest.spyOn(JSON, "parse");

    try {
      await expect(cache.invalidateKeys(["a"])).resolves.toBe(1);
      expect(parse).not.toHaveBeenCalledWith(storedRefs);
    } finally {
      parse.mockRestore();
    }
    await expect(cache.get("a")).resolves.toBeUndefined();
  });

  it("keeps a replacement entry when an old inverse ref membership survives cleanup", async () => {
    const redis = new FakeRedis();
    const cache = new RedisCache({
      options: {},
      prefix: "tests:redis:stale-ref-membership",
      redis,
      serializer,
      taskId: "tests-redis-stale-ref-membership",
    });
    const hset = jest.spyOn(redis, "hset");
    await cache.set("a", "initial", { refs: ["user:old"] });
    const [key, entryId] = hset.mock.calls[1];
    await redis.hset(key, entryId, JSON.stringify(["a".repeat(64 * 1024)]));

    await cache.set("a", "replacement", { refs: ["user:new"] });
    await expect(cache.invalidateRefs(["user:old"])).resolves.toBe(0);
    await expect(cache.get("a")).resolves.toBe("replacement");
    await expect(cache.invalidateRefs(["user:new"])).resolves.toBe(1);
    await expect(cache.get("a")).resolves.toBeUndefined();
  });

  it("cleans the evicted entry from its own task ref set during shared-budget eviction", async () => {
    const redis = new FakeRedis();
    const firstCache = new RedisCache({
      options: {
        maxSize: 10,
        sizeCalculation: (value) => String(value).length,
      },
      prefix: "tests:redis:shared-ref-cleanup",
      redis,
      serializer,
      taskId: "tests-redis-ref-cleanup-first",
      totalBudgetBytes: 4,
    });
    const secondCache = new RedisCache({
      options: {
        maxSize: 10,
        sizeCalculation: (value) => String(value).length,
      },
      prefix: "tests:redis:shared-ref-cleanup",
      redis,
      serializer,
      taskId: "tests-redis-ref-cleanup-second",
      totalBudgetBytes: 4,
    });

    await firstCache.set("a", "AAAA", { refs: ["user:1"] });
    const firstRefKey = (firstCache as any).getRefMembersKey("user:1");
    expect(await redis.smembers(firstRefKey)).toHaveLength(1);

    await secondCache.set("b", "BBBB", { refs: ["user:2"] });

    expect(await redis.smembers(firstRefKey)).toEqual([]);
    await expect(firstCache.invalidateRefs(["user:1"])).resolves.toBe(0);
  });
});
