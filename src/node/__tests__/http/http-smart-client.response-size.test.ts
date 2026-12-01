import * as http from "http";
import { Readable, Writable } from "stream";
import { createHttpSmartClient } from "../../http/http-smart-client.model";
import { createNodeFile } from "../../files";
import { Serializer } from "../../../serializer";

const baseUrl = "http://127.0.0.1:2222/__runner";

function mockResponse(body: Readable, contentType = "application/json") {
  const response = Object.assign(body, {
    statusCode: 200,
    headers: { "content-type": contentType },
  }) as http.IncomingMessage;
  jest
    .spyOn(http, "request")
    .mockImplementation((_options: unknown, accept: unknown) => {
      const request = new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      });
      (accept as (res: http.IncomingMessage) => void)(response);
      return request as unknown as http.ClientRequest;
    });
}

describe("Node smart client buffered response sizes", () => {
  afterEach(() => jest.restoreAllMocks());

  it("accepts a response exactly at its limit", async () => {
    const json = Buffer.from('{"ok":true,"result":"é"}');
    mockResponse(Readable.from([json.subarray(0, 5), json.subarray(5)]));
    const client = createHttpSmartClient({
      baseUrl,
      serializer: new Serializer(),
      maxResponseBytes: json.length,
    });

    await expect(client.task("sample")).resolves.toBe("é");
  });

  it.each([
    ["JSON", undefined],
    [
      "multipart",
      { file: createNodeFile({ name: "a" }, { buffer: Buffer.from("a") }) },
    ],
    ["octet-stream", Readable.from(["a"])],
  ])(
    "closes oversized buffered JSON after a %s request",
    async (_name, input) => {
      const serializer = new Serializer();
      const parse = jest.spyOn(serializer, "parse");
      const response = Readable.from([
        Buffer.from("first"),
        Buffer.from("second"),
      ]);
      mockResponse(response);
      const client = createHttpSmartClient({
        baseUrl,
        serializer,
        maxResponseBytes: 8,
      });

      await expect(client.task("sample", input)).rejects.toMatchObject({
        code: "RESPONSE_TOO_LARGE",
        details: { maxResponseBytes: 8 },
      });
      expect(response.destroyed).toBe(true);
      expect(parse).not.toHaveBeenCalled();
    },
  );

  it("returns an octet-stream response directly", async () => {
    const response = Readable.from([Buffer.from("streamed response")]);
    mockResponse(response, "application/octet-stream");
    const client = createHttpSmartClient({
      baseUrl,
      serializer: new Serializer(),
      maxResponseBytes: 1,
    });

    const stream = await client.task("sample", Readable.from(["upload"]));
    expect(stream).toBe(response);
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("streamed response");
  });
});
