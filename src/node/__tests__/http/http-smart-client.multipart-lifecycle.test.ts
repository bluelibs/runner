import { once } from "node:events";
import * as http from "node:http";
import { Readable, Writable } from "node:stream";
import { Serializer } from "../../../serializer";
import { createNodeFile } from "../../files";
import { createHttpSmartClient } from "../../http/http-smart-client.model";

function startMultipartUpload(
  response: Readable,
  statusCode: number,
  afterHeaders?: (request: Writable) => void,
) {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const source = new Readable({ read: markStarted });
  const request = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
    autoDestroy: false,
  });
  const incoming = Object.assign(response, {
    statusCode,
    headers: {
      "content-type": "application/octet-stream",
      "retry-after": "2",
    },
  }) as http.IncomingMessage;
  jest
    .spyOn(http, "request")
    .mockImplementation((_options: unknown, accept: unknown) => {
      const receive = accept as (message: http.IncomingMessage) => void;
      void started.then(() => {
        receive(incoming);
        afterHeaders?.(request);
      });
      return request as unknown as http.ClientRequest;
    });

  const client = createHttpSmartClient({
    baseUrl: "http://127.0.0.1:7777/__runner",
    serializer: new Serializer(),
  });
  const file = createNodeFile({ name: "payload.txt" }, { stream: source });
  return { request, source, task: client.task("upload", { file }) };
}

describe("Node multipart upload lifecycle", () => {
  afterEach(() => jest.restoreAllMocks());

  it("stops an active source on HTTP rejection and preserves error metadata", async () => {
    const response = Readable.from(["busy"]);
    const { request, source, task } = startMultipartUpload(response, 503);

    await expect(task).rejects.toMatchObject({
      code: "HTTP_ERROR",
      httpCode: 503,
      retryAfterMs: 2000,
    });
    expect(source.destroyed).toBe(true);
    expect(request.writableEnded).toBe(true);
    expect(response.destroyed).toBe(true);
    request.destroy();
  });

  it.each([
    ["destruction", (request: Writable) => request.destroy()],
    [
      "closure",
      (request: Writable) => {
        request.destroy();
        request.emit("close");
      },
    ],
  ] as const)(
    "keeps the HTTP failure when request %s races its rejection headers",
    async (_state, afterHeaders) => {
      const { request, source, task } = startMultipartUpload(
        Readable.from(["busy"]),
        503,
        afterHeaders,
      );

      await expect(task).rejects.toMatchObject({
        code: "HTTP_ERROR",
        httpCode: 503,
      });
      expect(source.destroyed).toBe(true);
      expect(request.writableEnded).toBe(false);
    },
  );

  it("leaves a caller-owned successful response readable and stops on request close", async () => {
    const response = Readable.from(["reply"]);
    const { request, source, task } = startMultipartUpload(response, 200);

    await expect(task).resolves.toBe(response);
    expect(source.destroyed).toBe(false);
    expect(request.writableEnded).toBe(false);

    const closed = once(request, "close");
    request.destroy();
    await closed;
    expect(source.destroyed).toBe(true);

    const content: unknown[] = [];
    for await (const chunk of response) content.push(chunk);
    expect(content).toEqual(["reply"]);
  });
});
