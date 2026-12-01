import { createExposureFetch } from "../../http-fetch-remote-lane.resource";
import { createHttpClient } from "../../http-client";
import { createWebFile } from "../../platform/createWebFile";
import { Serializer } from "../../serializer";

const baseUrl = "https://example.test";
const encode = (text: string) => new TextEncoder().encode(text);

describe("fetch buffered response sizes", () => {
  it("cancels the body and rejects before parsing excess bytes", async () => {
    const serializer = new Serializer();
    const parse = jest.spyOn(serializer, "parse");
    const cancel = jest.fn(async () => {
      throw new Error("transport closed");
    });
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encode("first"));
        controller.enqueue(encode("second"));
      },
      cancel,
    });
    const client = createExposureFetch({
      baseUrl,
      serializer,
      maxResponseBytes: 8,
      fetchImpl: async () =>
        new Response(body, {
          headers: { "content-length": "1" },
        }),
    });

    await expect(client.task("sample")).rejects.toMatchObject({
      code: "RESPONSE_TOO_LARGE",
      details: { maxResponseBytes: 8 },
    });
    expect(parse).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("accepts a response at the byte limit across UTF-8 chunk boundaries", async () => {
    const bytes = encode('{"ok":true,"result":"é"}');
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, bytes.length - 4));
        controller.enqueue(bytes.subarray(bytes.length - 4, bytes.length - 3));
        controller.enqueue(bytes.subarray(bytes.length - 3));
        controller.close();
      },
    });
    const client = createExposureFetch({
      baseUrl,
      serializer: new Serializer(),
      maxResponseBytes: bytes.length,
      fetchImpl: async () => new Response(body),
    });

    await expect(client.task("sample")).resolves.toBe("é");
  });

  it("limits the buffered response to a browser multipart upload", async () => {
    const client = createHttpClient({
      baseUrl,
      serializer: new Serializer(),
      maxResponseBytes: 5,
      fetchImpl: async () => new Response("long body", { status: 503 }),
    });
    const file = createWebFile({ name: "test.txt" }, new Blob(["test"]));
    await expect(client.task("upload", { file })).rejects.toMatchObject({
      code: "RESPONSE_TOO_LARGE",
    });
  });

  it("handles a response with a null body", async () => {
    const client = createExposureFetch({
      baseUrl,
      serializer: new Serializer(),
      fetchImpl: async () => new Response(null, { status: 503 }),
    });
    await expect(client.task("sample")).rejects.toMatchObject({
      code: "HTTP_ERROR",
      httpCode: 503,
    });
  });

  it("rejects a custom fetch response without a stream", async () => {
    const text = jest.fn(async () => "{}");
    const client = createExposureFetch({
      baseUrl,
      serializer: new Serializer(),
      fetchImpl: async () => ({ text }) as unknown as Response,
    });
    await expect(client.task("sample")).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
    expect(text).not.toHaveBeenCalled();
  });

  it.each([0, 1.5, Infinity])(
    "rejects an invalid byte limit of %s",
    (limit) => {
      expect(() =>
        createExposureFetch({
          baseUrl,
          serializer: new Serializer(),
          maxResponseBytes: limit,
        }),
      ).toThrow("maxResponseBytes must be a positive safe integer");
    },
  );
});
