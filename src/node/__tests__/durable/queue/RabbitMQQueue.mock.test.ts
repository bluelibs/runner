import { RabbitMQQueue } from "../../../durable/queue/RabbitMQQueue";
import * as amqplibModule from "../../../durable/optionalDeps/amqplib";
import type { ConsumeMessage } from "../../../queue/rabbitmq/RabbitMQTransport.types";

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

describe("durable: RabbitMQQueue", () => {
  let channelMock: ChannelMock;
  let connMock: ConnectionMock;
  let queue: RabbitMQQueue;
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
    queue = new RabbitMQQueue({
      url: "amqp://localhost",
      queue: {
        name: "test",
        quorum: true,
        deadLetter: "dlq",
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
    expect(amqplibModule.connectAmqplib).toHaveBeenCalled();
    expect(channelMock.assertQueue).toHaveBeenCalled();
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "dlq",
      expect.objectContaining({ durable: true }),
    );

    await queue.consume(async () => {});
    expect(channelMock.consume).toHaveBeenCalled();
  });

  it("enqueues messages", async () => {
    await queue.init();
    await queue.enqueue({
      type: "execute",
      payload: { executionId: "e1" },
      maxAttempts: 3,
    });
    expect(channelMock.sendToQueue).toHaveBeenCalled();
  });

  it("acks and nacks", async () => {
    await queue.init();

    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    await queue.consume(async () => {});

    const msgId = "123";
    const amqpMsg = {
      content: Buffer.from(
        JSON.stringify({
          id: msgId,
          type: "execute",
          payload: { executionId: "e1" },
          maxAttempts: 1,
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

    await queue.ack("missing");
    await queue.nack("missing");
  });

  it("throws if used before init", async () => {
    await expect(
      queue.enqueue({
        type: "execute",
        payload: { executionId: "e1" },
        maxAttempts: 1,
      }),
    ).rejects.toThrow("Queue not initialized");

    await expect(queue.consume(async () => {})).rejects.toThrow(
      "Queue not initialized",
    );
  });

  it("ignores null messages from the broker", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    await queue.consume(async () => {});

    await expect(consumer?.(null)).resolves.toBeUndefined();
  });

  it("nacks malformed JSON messages and skips handler", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    const handler = jest.fn();
    await queue.consume(handler);

    await consumer?.({ content: Buffer.from("{invalid-json}") });

    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
    expect(loggerError).toHaveBeenCalledWith(
      "RabbitMQQueue failed to parse incoming message; nacking without requeue.",
      expect.objectContaining({
        error: expect.any(Error),
      }),
    );
  });

  it("increments attempts before passing messages to the handler", async () => {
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
          id: "attempt-msg",
          type: "execute",
          payload: { executionId: "e1" },
          attempts: 0,
          maxAttempts: 3,
          createdAt: new Date().toISOString(),
        }),
      ),
    });

    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "attempt-msg",
        attempts: 1,
      }),
    );
  });

  it("uses x-delivery-count headers to preserve attempts across worker restarts", async () => {
    await queue.init();
    let consumer:
      | ((
          msg: {
            content: Buffer;
            properties?: { headers?: Record<string, unknown> };
            fields?: { redelivered: boolean };
          } | null,
        ) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    const firstHandler = jest.fn(async () => {});
    await queue.consume(firstHandler);
    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "attempt-restart",
          type: "execute",
          payload: { executionId: "e1" },
          attempts: 0,
          maxAttempts: 3,
          createdAt: new Date().toISOString(),
        }),
      ),
    });
    expect(firstHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "attempt-restart",
        attempts: 1,
      }),
    );

    const restartedQueue = new RabbitMQQueue({
      url: "amqp://localhost",
      queue: {
        name: "test",
        quorum: true,
        deadLetter: "dlq",
        messageTtl: 1000,
      },
      logger: { error: loggerError },
    });
    await restartedQueue.init();

    let restartedConsumer:
      | ((
          msg: {
            content: Buffer;
            properties?: { headers?: Record<string, unknown> };
            fields?: { redelivered: boolean };
          } | null,
        ) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      restartedConsumer = h;
    });

    const restartedHandler = jest.fn(async () => {});
    await restartedQueue.consume(restartedHandler);
    await restartedConsumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "attempt-restart",
          type: "execute",
          payload: { executionId: "e1" },
          attempts: 0,
          maxAttempts: 3,
          createdAt: new Date().toISOString(),
        }),
      ),
      properties: { headers: { "x-delivery-count": 1 } },
      fields: { redelivered: true },
    });

    expect(restartedHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "attempt-restart",
        attempts: 2,
        reclaimed: true,
      }),
    );
  });

  it("marks a redelivery without quorum headers as reclaimed", async () => {
    await queue.init();
    let consumer: ((message: ConsumeMessage) => Promise<void>) | undefined;
    channelMock.consume.mockImplementation(
      async (_queue: string, handler: typeof consumer) => {
        consumer = handler;
      },
    );
    const handle = jest.fn(async () => {});
    await queue.consume(handle);
    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "redelivery",
          type: "resume",
          payload: { executionId: "e1" },
          attempts: 0,
          maxAttempts: 3,
          createdAt: new Date().toISOString(),
        }),
      ),
      fields: { redelivered: true },
    });
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "redelivery",
        attempts: 1,
        reclaimed: true,
      }),
    );
  });

  it("authenticates a dispatch across queue instances with the shared key", async () => {
    const deliverySigningKey = "signed-delivery-key-for-test-only";
    const producer = new RabbitMQQueue({
      queueName: "test",
      deliverySigningKey,
    });
    await producer.init();
    expect(producer.canFailExecutionOnExhaustion).toBe(false);
    expect(queue.canFailExecutionOnExhaustion).toBe(false);
    const id = await producer.enqueue({
      type: "resume",
      payload: { executionId: "e1", workflowAdmissionRetry: 2 },
      maxAttempts: 2,
    });
    const content: Buffer = channelMock.sendToQueue.mock.calls[0][1];

    const verifyDelivery = async (
      consumerKey: string,
      body: Buffer = content,
    ) => {
      const verifier = new RabbitMQQueue({
        queueName: "test",
        deliverySigningKey: consumerKey,
      });
      await verifier.init();
      let consume: ((message: ConsumeMessage) => Promise<void>) | undefined;
      channelMock.consume.mockImplementation(
        async (_queue: string, handler: typeof consume) => {
          consume = handler;
        },
      );
      const handle = jest.fn(async () => {});
      await verifier.consume(handle);
      await consume?.({ content: body });
      return handle;
    };

    const accepted = await verifyDelivery(deliverySigningKey);
    expect(accepted).toHaveBeenCalledWith(
      expect.objectContaining({
        id,
        payload: { executionId: "e1", workflowAdmissionRetry: 2 },
        attempts: 1,
        maxAttempts: 2,
      }),
    );
    const rejected = await verifyDelivery(deliverySigningKey + "different");
    expect(rejected).not.toHaveBeenCalled();

    await queue.init();
    await queue.enqueue({
      type: "execute",
      payload: { executionId: "e2" },
      maxAttempts: 1,
    });
    const unsignedBody: Buffer = channelMock.sendToQueue.mock.calls[1][1];
    const unsigned = await verifyDelivery(deliverySigningKey, unsignedBody);
    expect(unsigned).not.toHaveBeenCalled();
  });

  it("validates the dispatch's byte ceiling and timestamp before handing it to a worker", async () => {
    await queue.init();
    await expect(
      queue.enqueue({
        type: "execute",
        payload: { executionId: "x".repeat(65536) },
        maxAttempts: 1,
      }),
    ).rejects.toThrow("envelope size limit");
    expect(channelMock.sendToQueue).not.toHaveBeenCalled();

    let consume: ((message: ConsumeMessage) => Promise<void>) | undefined;
    channelMock.consume.mockImplementation(
      async (_queue: string, handler: typeof consume) => {
        consume = handler;
      },
    );
    const handler = jest.fn(async () => {});
    await queue.consume(handler);
    await consume?.({ content: Buffer.alloc(65537) });
    await consume?.({
      content: Buffer.from(
        JSON.stringify({
          id: "m1",
          type: "execute",
          payload: { executionId: "e1" },
          maxAttempts: 3,
          createdAt: "invalid date",
        }),
      ),
    });

    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledTimes(2);
  });

  it("requires a signing key of at least 32 bytes", () => {
    expect(() => new RabbitMQQueue({ deliverySigningKey: "short" })).toThrow(
      "require at least 32 bytes",
    );
  });

  it("nacks messages without a valid id and skips handler", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });

    const handler = jest.fn();
    await queue.consume(handler);

    await consumer?.({ content: Buffer.from(JSON.stringify({ payload: 1 })) });

    expect(handler).not.toHaveBeenCalled();
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
  });

  it("normalizes primitive parse failures before reporting", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    await queue.consume(async () => {});

    const parseSpy = jest
      .spyOn(JSON, "parse")
      .mockImplementationOnce((): never => {
        throw "primitive-parse-error";
      });
    try {
      await consumer?.({ content: Buffer.from('{"id":"x"}') });
    } finally {
      parseSpy.mockRestore();
    }

    expect(loggerError).toHaveBeenCalledWith(
      "RabbitMQQueue failed to parse incoming message; nacking without requeue.",
      expect.objectContaining({
        error: expect.any(Error),
      }),
    );
  });

  it("reports primitive handler failures and nacks without requeue", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    await queue.consume(async () => {
      throw "primitive-handler-error";
    });

    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "handler-primitive",
          type: "execute",
          payload: { executionId: "e1" },
          attempts: 0,
          maxAttempts: 1,
          createdAt: new Date().toISOString(),
        }),
      ),
    });

    expect(loggerError).toHaveBeenCalledWith(
      "RabbitMQQueue handler threw; leaving ack/nack to consumer.",
      expect.objectContaining({
        error: expect.any(Error),
        messageId: "handler-primitive",
      }),
    );
    expect(channelMock.nack).toHaveBeenCalledWith(
      expect.anything(),
      false,
      false,
    );
  });

  it("reports Error handler failures without wrapping", async () => {
    await queue.init();
    let consumer:
      | ((msg: { content: Buffer } | null) => Promise<void>)
      | undefined;
    channelMock.consume.mockImplementation(async (_q: string, h: any) => {
      consumer = h;
    });
    const handlerError = new Error("handler-error");
    await queue.consume(async () => {
      throw handlerError;
    });

    await consumer?.({
      content: Buffer.from(
        JSON.stringify({
          id: "handler-error-id",
          type: "execute",
          payload: { executionId: "e1" },
          attempts: 0,
          maxAttempts: 1,
          createdAt: new Date().toISOString(),
        }),
      ),
    });

    expect(loggerError).toHaveBeenCalledWith(
      "RabbitMQQueue handler threw; leaving ack/nack to consumer.",
      expect.objectContaining({
        error: handlerError,
        messageId: "handler-error-id",
      }),
    );
  });

  it("disposes connections", async () => {
    await queue.init();
    await queue.dispose();
    expect(channelMock.close).toHaveBeenCalled();
    expect(connMock.close).toHaveBeenCalled();
  });

  it("cancels an active consumer before disposing", async () => {
    await queue.init();
    await queue.consume(async () => {});

    await queue.cancelConsumer();
    expect(channelMock.cancel).toHaveBeenCalledWith("tag");

    await queue.dispose();
    expect(channelMock.close).toHaveBeenCalled();
    expect(connMock.close).toHaveBeenCalled();
  });

  it("supports legacy queueName and non-quorum queues", async () => {
    const legacy = new RabbitMQQueue({
      queueName: "legacy",
      queue: { quorum: false },
    });
    await legacy.init();
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "legacy",
      expect.objectContaining({
        durable: true,
        arguments: expect.not.objectContaining({ "x-queue-type": "quorum" }),
      }),
    );
  });

  it("supports defaults when no config is provided", async () => {
    const q = new RabbitMQQueue({});
    await q.init();
    expect(channelMock.assertQueue).toHaveBeenCalledWith(
      "durable_executions",
      expect.anything(),
    );
  });

  it("supports passive queue assertions and custom publish options", async () => {
    const configured = new RabbitMQQueue({
      queue: {
        name: "durable-passive",
        assert: "passive",
      },
      publishOptions: {
        persistent: false,
      },
    });

    await configured.init();
    expect(channelMock.checkQueue).toHaveBeenCalledWith("durable-passive");
    expect(channelMock.assertQueue).not.toHaveBeenCalled();

    await configured.enqueue({
      type: "execute",
      payload: { executionId: "e1" },
      maxAttempts: 1,
    });

    expect(channelMock.sendToQueue).toHaveBeenCalledWith(
      "durable-passive",
      expect.any(Buffer),
      expect.objectContaining({ persistent: false }),
    );
  });
});
