import * as fs from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { durableStoreShapeError } from "../../../errors";
import { Serializer } from "../../../serializer";
import { trustedSnapshotRead } from "../../../serializer/deserialization-limits";
import { MemoryStore, type MemoryStoreSnapshot } from "./MemoryStore";
import type {
  DurableExecutionWaiter,
  DurableSignalState,
  DurableSignalWaiter,
  Execution,
  Schedule,
  StepResult,
  Timer,
  WorkflowState,
} from "../core/types";
import type { DurableAuditEntry } from "../core/audit";

export interface PersistentMemoryStoreConfig {
  /**
   * Local filesystem path used to persist the in-memory durable snapshot.
   *
   * Intended for single-process local/dev scenarios where crash recovery should
   * survive process restarts without provisioning Redis/RabbitMQ.
   * Use a trusted path whose immediate directory is owned by the app user
   * and writable only by that user on Unix.
   */
  filePath: string;
  /**
   * Serializer used to persist and restore the durable snapshot payload.
   *
   * Defaults to Runner's standard serializer when omitted. Snapshots honor
   * explicitly configured byte and entry limits.
   */
  serializer?: Serializer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readArrayField<T>(
  source: Record<string, unknown>,
  fieldName: string,
): T[] {
  const value = source[fieldName];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return durableStoreShapeError.throw({
      message: `Invalid persistent memory store snapshot: '${fieldName}' must be an array.`,
    });
  }
  return value as T[];
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

/**
 * File-backed variant of `MemoryStore` for local crash-recovery drills.
 *
 * This preserves the memory backend's single-process semantics while making
 * durable store state survive process restarts. It is not intended as a shared
 * multi-process backend.
 */
export class PersistentMemoryStore extends MemoryStore {
  private readonly filePath: string;
  private readonly serializer: Serializer;
  private activeWrite: Promise<void> | null = null;
  private pendingPayload: string | null = null;
  private initialized = false;

  constructor(config: PersistentMemoryStoreConfig) {
    super();
    this.filePath = resolve(config.filePath);
    this.serializer = config.serializer ?? new Serializer();
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      await assertSnapshotDirectory(dirname(this.filePath));
      const payload = await fs.readFile(this.filePath, "utf8");
      this.restoreSnapshot(this.parseSnapshot(payload));
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        this.initialized = true;
        return;
      }

      throw durableStoreShapeError.new({
        message:
          `Failed to load persistent memory store snapshot from '${this.filePath}'. ` +
          describeError(error),
      });
    }

    this.initialized = true;
  }

  async dispose(): Promise<void> {
    if (!this.initialized) {
      return;
    }

    await this.activeWrite;
  }

  protected override async afterDurableMutation(
    snapshot: MemoryStoreSnapshot,
  ): Promise<void> {
    if (!this.initialized) {
      return;
    }

    this.pendingPayload = this.serializer.serialize(snapshot);
    if (!this.activeWrite) {
      this.activeWrite = this.writePendingSnapshots().finally(() => {
        this.activeWrite = null;
      });
    }

    await this.activeWrite;
  }

  private async writePendingSnapshots(): Promise<void> {
    while (this.pendingPayload) {
      const payload = this.pendingPayload;
      this.pendingPayload = null;
      await this.writeSnapshot(payload);
    }
  }

  private parseSnapshot(payload: string): MemoryStoreSnapshot {
    const parsed = this.serializer.deserialize<unknown>(payload, {
      [trustedSnapshotRead]: true,
    });
    if (!isRecord(parsed)) {
      return durableStoreShapeError.throw({
        message:
          "Invalid persistent memory store snapshot: expected a top-level object.",
      });
    }

    const version = parsed.version;
    if (version !== 1) {
      return durableStoreShapeError.throw({
        message: `Invalid persistent memory store snapshot: unsupported version '${String(version)}'.`,
      });
    }

    return {
      version: 1,
      histories: readArrayField<
        NonNullable<MemoryStoreSnapshot["histories"]>[number]
      >(parsed, "histories"),
      commands: readArrayField<
        NonNullable<MemoryStoreSnapshot["commands"]>[number]
      >(parsed, "commands"),
      commandQueues: readArrayField<
        NonNullable<MemoryStoreSnapshot["commandQueues"]>[number]
      >(parsed, "commandQueues"),
      executions: readArrayField<Execution>(parsed, "executions"),
      executionIdByIdempotencyKey: readArrayField<readonly [string, string]>(
        parsed,
        "executionIdByIdempotencyKey",
      ),
      stepResults: readArrayField<StepResult>(parsed, "stepResults"),
      signalStates: readArrayField<DurableSignalState>(parsed, "signalStates"),
      signalWaiters: readArrayField<DurableSignalWaiter>(
        parsed,
        "signalWaiters",
      ),
      executionWaiters: readArrayField<DurableExecutionWaiter>(
        parsed,
        "executionWaiters",
      ),
      workflowStates: readArrayField<WorkflowState>(parsed, "workflowStates"),
      auditEntries: readArrayField<DurableAuditEntry>(parsed, "auditEntries"),
      timers: readArrayField<Timer>(parsed, "timers"),
      schedules: readArrayField<Schedule>(parsed, "schedules"),
    };
  }

  private async writeSnapshot(payload: string): Promise<void> {
    const directory = dirname(this.filePath);

    try {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await assertSnapshotDirectory(directory);
      // Keep staging on the destination filesystem for the atomic rename.
      const stagingDirectory = await fs.mkdtemp(
        join(directory, ".runner-snapshot-"),
      );
      try {
        const tempFilePath = join(stagingDirectory, "snapshot");
        await fs.writeFile(tempFilePath, payload, {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        await fs.rename(tempFilePath, this.filePath);
      } finally {
        await fs
          .rm(stagingDirectory, { recursive: true, force: true })
          .catch(() => undefined);
      }
    } catch (error) {
      throw durableStoreShapeError.new({
        message:
          `Failed to persist memory workflow snapshot to '${this.filePath}'. ` +
          describeError(error),
      });
    }
  }
}

async function assertSnapshotDirectory(directory: string): Promise<void> {
  const stats = await fs.lstat(directory);
  const uid = process.getuid?.();
  if (
    !stats.isDirectory() ||
    (uid !== undefined && (stats.uid !== uid || (stats.mode & 0o022) !== 0))
  ) {
    throw durableStoreShapeError.new({
      message: `Snapshot directory '${directory}' must be a real directory owned by the app user and writable only by that user.`,
    });
  }
}
