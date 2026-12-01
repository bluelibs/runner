import { DEFAULT_MAX_PAYLOAD_BYTES } from "../../../serializer/deserialization-limits";
import * as amqplibModule from "../../durable/optionalDeps/amqplib";
import { RabbitMQEventLaneQueue } from "../../event-lanes/RabbitMQEventLaneQueue";

type ChannelMock = {
  assertQueue: jest.Mock;
  checkQueue: jest.Mock;
  prefetch: jest.Mock;
  sendToQueue: jest.Mock;
  consume: jest.Mock;
  cancel: jest.Mock;
  ack: jest.Mock;
  nack: jest.Mock;
  close: jest.Mock;
};

type ConnectionMock = {
  createChannel: jest.Mock;
  close: jest.Mock;
};

describe("event-lanes: RabbitMQEventLaneQueue", () => {
  let channelMock: ChannelMock;
  let connMock: ConnectionMock;
  let queue: RabbitMQEventLaneQueue;
  let loggerError: jest.Mock;

  beforeEach(() => {
    channelMock = {
      assertQueue: jest.fn().mockResolvedValue({}),
      checkQueue: jest.fn().mockResolvedValue({}),
      prefetch: jest.fn().mockResolvedValue({}),
      sendToQueue: jest.fn().mockResolvedValue(true),
      consume: jest.fn().mockResolvedValue({ consumerTag: "tag" }),
      cancel: jest.fn().mockResolvedValue({}),
      ack: jest.fn(),
      nack: jest.fn(),
      close: jest.fn().mockResolvedValue({}),
    };
    connMock = {
      createChannel: jest.fn().mockResolvedValue(channelMock),
      close: jest.fn().mockResolvedValue({}),
    };
    jest
      .spyOn(amqplibModule, "connectAmqplib")
      .mockResolvedValue(connMock as any);
    loggerError = jest.fn();
    queue = new RabbitMQEventLaneQueue({
      url: "amqp://localhost",
      queue: {
        name: "event-lanes",
        quorum: true,
        deadLetter: "event-lanes.dlq",
        messageTtl: 1000,
      },
      logger: { error: loggerError },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("initializes and registers consumer", async () => {
    await queue.init();
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "event-lanes.dlq",
      expect.objectContaining({ durable: true }),
    );

    await queue.consume(async () => {});
    expect(channelMock.consume).toHaveBeenCalled();
  });

  it("enqueues messages", async () => {
    await queue.init();
    await queue.enqueue({
      laneId: "lane.a",
      eventId: "event.a",
      payload: '{"x":1}',
      source: { kind: "runtime", id: "tests" },
    });
    expect(channelMock.sendToQueue).toHaveBeenCalled();
  });

  it("acks and nacks messages", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    await queue.consume(async () => {});
    const msgId = "msg-1";
    const amqpMsg = {
      content: Buffer.from(
        JSON.stringify({
          id: msgId,
          laneId: "lane.a",
          eventId: "event.a",
          payload: '{"x":1}',
          source: { kind: "runtime", id: "tests" },
          attempts: 0,
          createdAt: new Date().toISOString(),
        }),
      ),
    };

    await consumer?.(amqpMsg);
    await queue.ack(msgId);
    expect(channelMock.ack).toHaveBeenCalledWith(amqpMsg);

    await consumer?.(amqpMsg);
    await queue.nack(msgId, false);
    expect(channelMock.nack).toHaveBeenCalledWith(amqpMsg, false, false);
  });

  it("retains delivery ownership even if the attempt cache is cleared", async () => {
    await queue.init();

    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    await queue.consume(async () => {
      return;
    });

    const amqpMsg = {
      content: Buffer.from(
        JSON.stringify({
          id: "msg-requeue-fallback",
          laneId: "lane.a",
          eventId: "event.a",
          payload: "{}",
          source: { kind: "runtime", id: "tests" },
          attempts: 2,
          createdAt: new Date().toISOString(),
        }),
      ),
    };

    await consumer?.(amqpMsg);

    (
      queue as unknown as { messagesById: Map<string, unknown> }
    ).messagesById.delete("msg-requeue-fallback");

    await queue.nack("msg-requeue-fallback", true);

    expect(channelMock.sendToQueue).toHaveBeenCalled();
    expect(channelMock.ack).toHaveBeenCalledWith(amqpMsg);
  });

  it("throws if used before init", async () => {
    await expect(
      queue.enqueue({
        laneId: "lane.a",
        eventId: "event.a",
        payload: '{"x":1}',
        source: { kind: "runtime", id: "tests" },
      }),
    ).rejects.toThrow("Event lane queue not initialized");

    await expect(queue.consume(async () => {})).rejects.toThrow(
      "Event lane queue not initialized",
    );
  });

  it("nacks malformed messages and reports parse failure", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    const handler = jest.fn();
    await queue.consume(handler);

    await consumer?.({ content: Buffer.from("{bad-json}") });
    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
    expect(loggerError).toHaveBeenCalledWith(
      "RabbitMQEventLaneQueue failed to parse incoming message; nacking without requeue.",
      expect.objectContaining({
        error: expect.any(Error),
      }),
    );
  });

  it("rejects oversized envelopes before converting the delivery to a string", async () => {
    await queue.init();
    let consumer: ((message: { content: Buffer }) => Promise<void>) | undefined;
    channelMock.consume.mockImplementation(async (_queue: string, handler) => {
      consumer = handler;
    });
    const handler = jest.fn();
    await queue.consume(handler);

    const message = { content: Buffer.alloc(DEFAULT_MAX_PAYLOAD_BYTES + 1) };
    const toString = jest.spyOn(message.content, "toString");
    await consumer?.(message);

    expect(toString).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(message, false, false);
  });

  it("refuses to publish an event whose envelope exceeds the receive limit", async () => {
    await queue.init();
    await expect(
      queue.enqueue({
        laneId: "lane.a",
        eventId: "event.a",
        payload: " ".repeat(DEFAULT_MAX_PAYLOAD_BYTES),
        source: { kind: "runtime", id: "tests" },
      }),
    ).rejects.toThrow("Serializer payload byte limit exceeded");

    expect(channelMock.sendToQueue).not.toHaveBeenCalled();
  });

  it("dead-letters a legacy envelope when retry metadata would exceed the limit", async () => {
    await queue.init();
    let consumer: ((message: { content: Buffer }) => Promise<void>) | undefined;
    channelMock.consume.mockImplementation(async (_queue: string, handler) => {
      consumer = handler;
    });
    const handler = jest.fn(async () => queue.nack("legacy-event", true));
    await queue.consume(handler);

    const legacyEnvelope = {
      id: "legacy-event",
      laneId: "lane.a",
      eventId: "event.a",
      payload: "{}",
      source: { kind: "runtime", id: "tests" },
    };
    const envelopeBytes = Buffer.byteLength(JSON.stringify(legacyEnvelope));
    legacyEnvelope.payload += " ".repeat(
      DEFAULT_MAX_PAYLOAD_BYTES - envelopeBytes,
    );
    const message = { content: Buffer.from(JSON.stringify(legacyEnvelope)) };
    await consumer?.(message);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(channelMock.sendToQueue).not.toHaveBeenCalled();
    expect(channelMock.ack).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(message, false, false);
  });

  it("nacks messages without required fields", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    const handler = jest.fn();
    await queue.consume(handler);

    await consumer?.({
      content: Buffer.from(JSON.stringify({ id: "msg-2", payload: "{}" })),
    });

    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
  });

  it("nacks messages with invalid serialized async-context payload metadata", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    const handler = jest.fn();
    await queue.consume(handler);

    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "msg-invalid-contexts",
          laneId: "lane.a",
          eventId: "event.a",
          payload: "{}",
          serializedAsyncContexts: 42,
          source: { kind: "runtime", id: "tests" },
          attempts: 0,
          createdAt: new Date().toISOString(),
        }),
      ),
    });

    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
  });

  it("disposes connections", async () => {
    await queue.init();
    await queue.consume(async () => {});
    await queue.dispose();
    expect(channelMock.cancel).toHaveBeenCalledWith("tag");
    expect(channelMock.close).toHaveBeenCalled();
    expect(connMock.close).toHaveBeenCalled();
  });

  it("cancels consumer on cooldown", async () => {
    await queue.init();
    await queue.consume(async () => {});
    await queue.cooldown();
    expect(channelMock.cancel).toHaveBeenCalledWith("tag");
  });

  it("requeues consumed message when cooldown was activated", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
      return { consumerTag: "tag" };
    });

    const handler = jest.fn();
    await queue.consume(handler);
    await queue.cooldown();

    const amqpMsg = {
      content: Buffer.from(
        JSON.stringify({
          id: "msg-cooldown",
          laneId: "lane.a",
          eventId: "event.a",
          payload: "{}",
          source: { kind: "runtime", id: "tests" },
          attempts: 0,
          createdAt: new Date().toISOString(),
        }),
      ),
    };

    await consumer?.(amqpMsg);
    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.ack).toHaveBeenCalledWith(amqpMsg);
    expect(channelMock.sendToQueue).toHaveBeenCalledWith(
      "event-lanes",
      expect.any(Buffer),
      expect.any(Object),
    );
  });

  it("supports legacy queueName defaults and setPrefetch()", async () => {
    const legacyQueue = new RabbitMQEventLaneQueue({
      queueName: "event-lanes-legacy",
    });
    await legacyQueue.init();
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "event-lanes-legacy",
      expect.objectContaining({
        durable: true,
        arguments: expect.objectContaining({ "x-queue-type": "quorum" }),
      }),
    );

    await legacyQueue.setPrefetch(7);
    expect(channelMock.prefetch).toHaveBeenLastCalledWith(7);
  });

  it("supports default queue config when none is provided", async () => {
    const defaultsQueue = new RabbitMQEventLaneQueue({});
    await defaultsQueue.init();
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "runner_event_lanes",
      expect.anything(),
    );
  });

  it("nacks messages without id and skips handler", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    const handler = jest.fn();
    await queue.consume(handler);

    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          laneId: "lane.a",
          eventId: "event.a",
          payload: "{}",
          source: { kind: "runtime", id: "tests" },
        }),
      ),
    });

    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
  });

  it("reports invalid source as malformed payload", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    await queue.consume(async () => {});

    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "msg-invalid-source",
          laneId: "lane.a",
          eventId: "event.a",
          payload: "{}",
          source: "bad-source",
        }),
      ),
    });

    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
    expect(loggerError).toHaveBeenCalledWith(
      "RabbitMQEventLaneQueue failed to parse incoming message; nacking without requeue.",
      expect.objectContaining({
        error: expect.any(Error),
      }),
    );
  });

  it("normalizes optional attempts and createdAt fields", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    const handler = jest.fn(async () => {});
    await queue.consume(handler);

    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "msg-defaults",
          laneId: "lane.a",
          eventId: "event.a",
          payload: "{}",
          source: { kind: "runtime", id: "tests" },
        }),
      ),
    });

    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "msg-defaults",
        attempts: 1,
        createdAt: expect.any(Date),
      }),
    );

    await queue.nack("msg-defaults");
    expect(channelMock.ack).toHaveBeenCalledWith(expect.anything());
    const lastPublishCall =
      channelMock.sendToQueue.mock.calls[
        channelMock.sendToQueue.mock.calls.length - 1
      ];
    const republishedPayload = JSON.parse(lastPublishCall[1].toString()) as {
      id: string;
      attempts: number;
    };
    expect(republishedPayload.id).toBe("msg-defaults");
    expect(republishedPayload.attempts).toBe(1);
    expect(republishedPayload).not.toHaveProperty("maxAttempts");
  });

  it("uses x-delivery-count headers to preserve attempts across broker redeliveries", async () => {
    await queue.init();
    let consumer:
      | ((
          msg: {
            content: Buffer;
            properties?: { headers?: Record<string, unknown> };
          } | null,
        ) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    const handler = jest.fn(async () => {});
    await queue.consume(handler);

    const payload = Buffer.from(
      JSON.stringify({
        id: "msg-redelivery-count",
        laneId: "lane.a",
        eventId: "event.a",
        payload: "{}",
        source: { kind: "runtime", id: "tests" },
        attempts: 0,
        createdAt: new Date().toISOString(),
      }),
    );

    await consumer?.({ content: payload });
    (
      queue as unknown as { messagesById: Map<string, unknown> }
    ).messagesById.clear();
    await consumer?.({
      content: payload,
      properties: { headers: { "x-delivery-count": 1 } },
    });

    expect(handler).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        id: "msg-redelivery-count",
        attempts: 1,
      }),
    );
    expect(handler).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        id: "msg-redelivery-count",
        attempts: 2,
      }),
    );
  });

  it("forwards durable/assert/arguments and publishOptions to transport", async () => {
    const configuredQueue = new RabbitMQEventLaneQueue({
      queue: {
        name: "event-lanes.configured",
        durable: false,
        assert: "active",
        quorum: false,
        deadLetter: {
          queue: "event-lanes.configured.dlq",
          exchange: "event-lanes.dlx",
          routingKey: "event-lanes.failed",
        },
        arguments: {
          "x-max-length": 500,
        },
      },
      publishOptions: {
        persistent: false,
      },
    });

    await configuredQueue.init();

    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "event-lanes.configured.dlq",
      expect.objectContaining({ durable: false }),
    );
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "event-lanes.configured",
      expect.objectContaining({
        durable: false,
        arguments: expect.objectContaining({
          "x-max-length": 500,
          "x-dead-letter-exchange": "event-lanes.dlx",
          "x-dead-letter-routing-key": "event-lanes.failed",
        }),
      }),
    );

    await configuredQueue.enqueue({
      laneId: "lane.configured",
      eventId: "event.configured",
      payload: "{}",
      source: { kind: "runtime", id: "tests" },
    });

    expect(channelMock.sendToQueue).toHaveBeenCalledWith(
      "event-lanes.configured",
      expect.any(Buffer),
      expect.objectContaining({ persistent: false }),
    );
  });
});
