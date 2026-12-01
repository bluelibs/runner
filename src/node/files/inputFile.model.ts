import type { InputFile } from "../../types/inputFile";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  nodeInputFileConsumedError,
  nodeInputFileUnavailableError,
} from "../../errors";

export type NodeReadable = Readable;

export class NodeInputFile implements InputFile<NodeReadable> {
  name: string;
  type?: string | undefined;
  size?: number | undefined;
  lastModified?: number | undefined;
  extra?: Record<string, unknown> | undefined;

  private _stream: NodeReadable | null;
  private _consumed = false;

  constructor(
    meta: Omit<InputFile<NodeReadable>, "resolve" | "stream" | "toTempFile">,
    stream: NodeReadable,
  ) {
    this.name = meta.name;
    this.type = meta.type;
    this.size = meta.size;
    this.lastModified = meta.lastModified;
    this.extra = meta.extra;
    this._stream = stream;
  }

  async resolve(): Promise<{ stream: NodeReadable }> {
    return { stream: this.stream() };
  }

  stream(): NodeReadable {
    if (this._consumed) {
      nodeInputFileConsumedError.throw();
    }
    if (!this._stream) {
      nodeInputFileUnavailableError.throw();
    }
    this._consumed = true;
    return this._stream!;
  }

  async toTempFile(
    dir?: string,
  ): Promise<{ path: string; bytesWritten: number }> {
    const targetDir = dir || os.tmpdir();
    await fs.promises.mkdir(targetDir, { recursive: true, mode: 0o700 });
    const privateDir = await fs.promises.mkdtemp(
      path.join(targetDir, "runner-upload-"),
    );
    try {
      const filePath = path.join(privateDir, tempFileName(this.name));
      const src = this.stream();
      const write = fs.createWriteStream(filePath, {
        flags: "wx",
        mode: 0o600,
      });
      await pipeline(src, write);
      return { path: filePath, bytesWritten: write.bytesWritten };
    } catch (error) {
      await fs.promises
        .rm(privateDir, { recursive: true, force: true })
        .catch(() => undefined);
      throw error;
    }
  }
}

function tempFileName(basename: string): string {
  const safe =
    basename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "upload";
  return `${safe}.tmp`;
}

export function toPassThrough(stream: NodeReadable): NodeReadable {
  // Ensure we return a distinct stream if upstream reuses references
  const pt = new PassThrough();
  stream.pipe(pt);
  return pt;
}
