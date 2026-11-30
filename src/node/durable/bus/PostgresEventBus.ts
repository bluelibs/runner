import { createHash } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import type { Logger } from "../../../models/Logger";
import type { BusEvent, BusEventHandler } from "../core/interfaces/bus";
import {
  createPgPool,
  type PgNotification,
  type PgNotificationClientLike,
  type PgNotificationPoolLike,
} from "../optionalDeps/pg";
import { MemoryEventBus } from "./MemoryEventBus";

const reconnectDelayMs = 1_000;
const maxReconnectDelayMs = 30_000;
const connectionTimeoutMs = 5_000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function wakeupKey(channel: string): string | undefined {
  if (channel.startsWith("execution:") || channel.startsWith("command:")) {
    return digest(channel);
  }
}

interface PostgresEventBusConfig {
  namespace: string;
  connectionString?: string;
  poolConfig?: Record<string, unknown>;
  logger: Logger;
}

/** Bridges result wake-ups between replicas using one dedicated PostgreSQL session. */
export class PostgresEventBus extends MemoryEventBus {
  private readonly channel: string;
  private pool?: PgNotificationPoolLike;
  private client?: PgNotificationClientLike;
  private closeSession?: () => void;
  private connecting?: Promise<void>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private nextReconnectDelayMs = reconnectDelayMs;
  private disposed = false;

  constructor(private readonly config: PostgresEventBusConfig) {
    super({ logger: config.logger });
    // PostgreSQL identifiers are limited to 63 bytes. Use the full namespace as input.
    this.channel = `runner_wait_${digest(config.namespace).slice(0, 48)}`;
  }

  async init(): Promise<void> {
    this.pool = createPgPool({
      connectionTimeoutMillis: connectionTimeoutMs,
      keepAlive: true,
      ...this.config.poolConfig,
      ...(this.config.connectionString && {
        connectionString: this.config.connectionString,
      }),
      query_timeout: connectionTimeoutMs,
      max: 1,
    });
    this.pool.on?.("error", () => this.scheduleReconnect());
    this.connecting = this.listen(this.pool);
    await this.connecting;
  }

  private async listen(pool: PgNotificationPoolLike): Promise<void> {
    try {
      const client = await pool.connect();
      if (this.disposed) {
        client.release(true);
        return;
      }
      const receive = (message: PgNotification): void => {
        const { payload } = message;
        if (
          message.channel === this.channel &&
          payload &&
          /^[a-f0-9]{64}$/.test(payload)
        ) {
          // NOTIFY is visible to database users. A message can only trigger a fresh store read.
          void super.publish(payload, {
            type: "wakeup",
            payload: null,
            timestamp: new Date(),
          });
        }
      };
      const close = (): void => {
        if (this.closeSession !== close) return;
        this.closeSession = undefined;
        this.client = undefined;
        client.off("notification", receive);
        client.off("error", onLost);
        client.off("end", onLost);
        client.release(true);
      };
      const onLost = (): void => {
        close();
        this.scheduleReconnect();
      };
      this.closeSession = close;
      client.on("notification", receive);
      client.on("error", onLost);
      client.on("end", onLost);
      try {
        await client.query(`LISTEN ${this.channel}`);
        if (this.closeSession === close) {
          this.client = client;
          this.nextReconnectDelayMs = reconnectDelayMs;
        }
      } catch (error) {
        close();
        throw error;
      }
    } catch (error) {
      this.scheduleReconnect();
      void this.config.logger
        .warn(
          "PostgreSQL workflow listener unavailable. Waiting falls back to polling.",
          {
            error,
          },
        )
        .catch(() => undefined);
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnect || this.closeSession || !this.pool)
      return;
    const pool = this.pool;
    const delay = this.nextReconnectDelayMs;
    this.nextReconnectDelayMs = Math.min(delay * 2, maxReconnectDelayMs);
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      this.connecting = this.listen(pool);
    }, delay);
    this.reconnect.unref();
  }

  override async publish(channel: string, event: BusEvent): Promise<void> {
    const key = wakeupKey(channel);
    const client = this.client;
    if (!key || !client) {
      await super.publish(key ?? `local:${channel}`, event);
      return;
    }
    try {
      await client.query("SELECT pg_notify($1, $2)", [this.channel, key]);
    } catch (error) {
      // A query timeout can leave the session open but unable to answer.
      if (client === this.client) {
        this.closeSession?.();
        this.scheduleReconnect();
      }
      await super.publish(key, event);
      throw error;
    }
  }

  override async subscribe(
    channel: string,
    handler: BusEventHandler,
  ): Promise<void> {
    await super.subscribe(wakeupKey(channel) ?? `local:${channel}`, handler);
    await this.connecting;
  }

  override async unsubscribe(
    channel: string,
    handler?: BusEventHandler,
  ): Promise<void> {
    await super.unsubscribe(wakeupKey(channel) ?? `local:${channel}`, handler);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.reconnect);
    this.closeSession?.();
    await this.connecting;
    await this.pool?.end?.();
  }
}
