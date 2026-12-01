import { Readable } from "stream";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { NodeInputFile, toPassThrough } from "../../files";

describe("NodeInputFile", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "runner-input-test-"),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  });

  it("resolves stream once and supports toTempFile", async () => {
    const payload = Buffer.from("HelloFile");
    const f1 = new NodeInputFile(
      { name: "a.txt", type: "text/plain" } as unknown as {
        name: string;
        type: string;
      },
      Readable.from(payload),
    );

    // resolve() returns a stream that we can consume
    const { stream } = await f1.resolve();
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (c: any) =>
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
      );
      stream.on("end", () => resolve());
      stream.on("error", reject);
    });
    expect(
      Buffer.concat(chunks as readonly Uint8Array[]).toString("utf8"),
    ).toBe("HelloFile");

    // Subsequent stream() calls should throw (single-use)
    expect(() => f1.stream()).toThrow(/already consumed/i);

    // New instance to test toTempFile
    const f2 = new NodeInputFile(
      { name: "b.txt" } as unknown as { name: string },
      Readable.from(payload),
    );
    const { path: tempFilePath, bytesWritten } = await f2.toTempFile();
    try {
      expect(bytesWritten).toBe(payload.length);
      expect(await fs.promises.readFile(tempFilePath)).toEqual(payload);
    } finally {
      await fs.promises.rm(path.dirname(tempFilePath), {
        recursive: true,
        force: true,
      });
    }
  });

  it("throws when stream is not available and toPassThrough works", async () => {
    const payload = Buffer.from("PTS");
    const src = Readable.from(payload as unknown as any);
    const pt = toPassThrough(src);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      pt.on("data", (c: any) =>
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
      );
      pt.on("end", () => resolve());
      pt.on("error", reject);
    });
    expect(
      Buffer.concat(chunks as readonly Uint8Array[]).toString("utf8"),
    ).toBe("PTS");

    const f = new NodeInputFile(
      { name: "x" } as unknown as { name: string },
      Readable.from("data"),
    );
    // Corrupt internal stream to simulate unavailable stream
    (f as unknown as { _consumed: boolean })._consumed = false;
    (f as unknown as { _stream: unknown })._stream = null;
    expect(() => f.stream()).toThrow(/not available/i);
  });

  it("toTempFile sanitizes name and falls back to 'upload' when empty", async () => {
    const payload = Buffer.from("Z");
    // Empty name triggers fallback to 'upload'
    const f = new NodeInputFile(
      { name: "" } as unknown as { name: string },
      Readable.from(payload),
    );
    const { path: tempPath } = await f.toTempFile(tempRoot);
    const base = path.basename(tempPath);
    expect(base.startsWith("upload.")).toBe(true);
  });

  it("toTempFile counts serialized bytes for multibyte string chunks", async () => {
    const src = Readable.from(["héllo"]);
    const f = new NodeInputFile(
      { name: "s.txt" } as unknown as { name: string },
      src,
    );
    const { bytesWritten } = await f.toTempFile(tempRoot);
    expect(bytesWritten).toBe(Buffer.byteLength("héllo"));
  });

  it("toTempFile creates a private directory and file under the explicit root", async () => {
    const payload = Buffer.from("DIR");
    const f = new NodeInputFile({ name: "dir.txt" }, Readable.from(payload));
    const { path: tempFilePath, bytesWritten } = await f.toTempFile(tempRoot);
    const privateDir = path.dirname(tempFilePath);

    expect(bytesWritten).toBe(payload.length);
    expect(path.dirname(privateDir)).toBe(tempRoot);
    expect(await fs.promises.readFile(tempFilePath)).toEqual(payload);
    if (process.platform !== "win32") {
      expect((await fs.promises.stat(privateDir)).mode & 0o077).toBe(0);
      expect((await fs.promises.stat(tempFilePath)).mode & 0o077).toBe(0);
    }
  });

  it("toTempFile rejects when pipeline errors (branch)", async () => {
    // Create a stream that errors during read
    const src = new Readable({
      read(this: Readable) {
        this.emit("error", new Error("boom"));
      },
    });
    const f = new NodeInputFile(
      { name: "err.txt" } as unknown as { name: string },
      src as unknown as Readable,
    );
    await expect(f.toTempFile(tempRoot)).rejects.toThrow(/boom/);
    expect(await fs.promises.readdir(tempRoot)).toEqual([]);
  });

  it("preserves the original error if temporary upload cleanup fails", async () => {
    const file = new NodeInputFile({ name: "upload" }, Readable.from(["used"]));
    file.stream();
    jest
      .spyOn(fs.promises, "rm")
      .mockRejectedValueOnce(new Error("cleanup failed"));

    await expect(file.toTempFile(tempRoot)).rejects.toThrow(
      /already consumed/i,
    );
  });
});
