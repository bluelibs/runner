import { once } from "node:events";
import { PassThrough } from "node:stream";
import { Serializer } from "../../../../serializer";

function createReq(): PassThrough & { headers: Record<string, string> } {
  const req = new PassThrough() as PassThrough & {
    headers: Record<string, string>;
  };
  req.headers = { "content-type": "multipart/form-data; boundary=---" };
  return req;
}

describe("multipart busboy interop branches", () => {
  it("uses Busboy default export when present", async () => {
    jest.resetModules();

    const factory = jest.fn(() => new PassThrough());
    jest.doMock("busboy", () => ({ default: factory }));

    // Re-require after mocking so busboyFactory is computed with this module shape
    const { parseMultipartInput } = require("../../../exposure/multipart");

    const req = createReq();
    const promise = parseMultipartInput(req, undefined, new Serializer());
    req.end();

    const out = await promise;
    expect(factory).toHaveBeenCalledTimes(1);
    expect(out.ok).toBe(false);
  });

  it.each(["files", "fields", "fileSize", "fieldSize"] as const)(
    "keeps all other default limits when %s is overridden",
    async (key) => {
      jest.resetModules();

      const factory = jest.fn(() => new PassThrough());
      jest.doMock("busboy", () => factory);
      const { parseMultipartInput } = require("../../../exposure/multipart");
      const req = createReq();
      const result = parseMultipartInput(req, undefined, new Serializer(), {
        files: undefined,
        fields: undefined,
        [key]: 1,
      });
      req.end();
      await result;

      expect(factory).toHaveBeenCalledWith({
        headers: req.headers,
        limits: {
          fileSize: 20 * 1024 * 1024,
          files: 10,
          fields: 100,
          fieldSize: 1024 * 1024,
          [key]: 1,
        },
      });
    },
  );

  it("detaches the parser and drains the request after a limit", async () => {
    jest.resetModules();

    const parser = new PassThrough();
    const onParserData = jest.fn();
    parser.on("data", onParserData);
    jest.doMock("busboy", () => () => parser);
    const { parseMultipartInput } = require("../../../exposure/multipart");

    const req = createReq();
    const onUnpipe = jest.fn();
    parser.on("unpipe", onUnpipe);
    const result = parseMultipartInput(req, undefined, new Serializer());

    parser.emit("filesLimit");

    expect(await result).toMatchObject({
      ok: false,
      response: { status: 413 },
    });
    expect(onUnpipe).toHaveBeenCalledWith(req, expect.anything());
    expect(req.readableFlowing).toBe(true);

    const drained = once(req, "end");
    req.end("remaining request bytes");
    await drained;

    expect(onParserData).not.toHaveBeenCalled();
    parser.destroy();
  });

  it("uses Busboy CJS export when default export is absent", async () => {
    jest.resetModules();

    const factory = jest.fn(() => new PassThrough());
    jest.doMock("busboy", () => factory);

    const { parseMultipartInput } = require("../../../exposure/multipart");

    const req = createReq();
    const promise = parseMultipartInput(req, undefined, new Serializer());
    req.end();

    const out = await promise;
    expect(factory).toHaveBeenCalledTimes(1);
    expect(out.ok).toBe(false);
  });

  it("fails gracefully when Busboy export shape is invalid", async () => {
    jest.resetModules();

    jest.doMock("busboy", () => ({ default: 123 }));

    const { parseMultipartInput } = require("../../../exposure/multipart");

    const req = createReq();
    const out = await parseMultipartInput(req, undefined, new Serializer());

    expect(out.ok).toBe(false);
    if (out.ok) {
      throw new Error("Expected multipart parsing to fail");
    }
    expect(out.response.status).toBe(400);
    expect((out.response.body as { error: { code: string } }).error.code).toBe(
      "INVALID_MULTIPART",
    );
  });

  it("fails gracefully when Busboy export is a primitive", async () => {
    jest.resetModules();

    jest.doMock("busboy", () => 123);

    const { parseMultipartInput } = require("../../../exposure/multipart");

    const req = createReq();
    const out = await parseMultipartInput(req, undefined, new Serializer());

    expect(out.ok).toBe(false);
    if (out.ok) {
      throw new Error("Expected multipart parsing to fail");
    }
    expect(out.response.status).toBe(400);
  });
});
