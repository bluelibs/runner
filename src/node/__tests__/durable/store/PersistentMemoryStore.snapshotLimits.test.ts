import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Serializer } from "../../../../serializer";
import { PersistentMemoryStore } from "../../../durable/store/PersistentMemoryStore";

describe("persistent memory snapshot limits", () => {
  let directory: string;
  let filePath: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), "runner-snapshot-limit-"));
    filePath = join(directory, "snapshot.json");
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("restores an aggregate snapshot larger than the default wire payload limit", async () => {
    const serializer = new Serializer();
    const writer = new PersistentMemoryStore({ filePath, serializer });
    const createdAt = new Date();
    const input = "x".repeat(8 * 1024 * 1024);
    await writer.init();
    for (const id of ["first", "second"]) {
      await writer.saveExecution({
        id,
        workflowKey: "snapshot-test",
        input,
        status: "pending",
        attempt: 1,
        maxAttempts: 1,
        createdAt,
        updatedAt: createdAt,
      });
    }
    await writer.dispose();

    const snapshot = await fs.readFile(filePath, "utf8");
    expect(() => serializer.deserialize(snapshot)).toThrow(
      "payload byte limit",
    );
    const reader = new PersistentMemoryStore({ filePath, serializer });
    await reader.init();
    expect((await reader.getExecution("second"))?.input).toBe(input);
    await reader.dispose();
  });

  it.each([
    [{ maxPayloadBytes: 1 }, /payload byte limit/],
    [{ maxPayloadEntries: 1 }, /payload entry limit/],
  ])("retains explicitly configured snapshot limits", async (limits, error) => {
    await fs.writeFile(filePath, new Serializer().serialize({ version: 1 }));
    const serializer = new Serializer(limits);
    const store = new PersistentMemoryStore({ filePath, serializer });
    await expect(store.init()).rejects.toThrow(error);
  });
});
