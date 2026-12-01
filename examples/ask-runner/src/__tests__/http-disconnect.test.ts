import { EventEmitter, once } from "node:events";
import http from "node:http";

import express from "express";

import { streamAskRunnerInputSchema } from "../app/ai/ask-runner.contract";
import {
  registerExplicitHttpRoutes,
  registerHttpErrorHandler,
} from "../app/http/http.resource";

test("closing the stream connection aborts task work", async () => {
  const events = new EventEmitter();
  const app = express();
  registerExplicitHttpRoutes(app, {
    async runAskRunnerTask() {
      throw new Error("Unexpected non-streaming request");
    },
    async runStreamAskRunnerTask(input) {
      expect(streamAskRunnerInputSchema.test(input)).toBe(true);
      const { signal, writer } = input;
      if (!signal) throw new Error("The stream route omitted cancellation");

      const aborted = once(signal, "abort");
      await writer.write("first chunk", signal);
      await aborted;
      events.emit("aborted");
      signal.throwIfAborted();
      throw new Error("The stream signal should be aborted");
    },
  });
  registerHttpErrorHandler(app);

  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected an ephemeral HTTP port");
    }
    const response = await new Promise<http.IncomingMessage>(
      (resolve, reject) => {
        http
          .get(
            {
              host: "127.0.0.1",
              port: address.port,
              path: "/stream?query=lifecycle",
            },
            resolve,
          )
          .once("error", reject);
      },
    );
    const [chunk] = await once(response, "data");
    expect(chunk.toString()).toBe("first chunk");

    const aborted = once(events, "aborted", {
      signal: AbortSignal.timeout(2_000),
    });
    response.destroy();
    await aborted;
  } finally {
    server.closeAllConnections();
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});
