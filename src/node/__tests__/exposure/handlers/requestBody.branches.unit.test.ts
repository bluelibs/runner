import { readJsonBody, readRequestBody } from "../../../exposure/requestBody";
import { cancellationError } from "../../../../errors";
import { Serializer } from "../../../../serializer";
import { createMockReq } from "./requestHandlers.test.utils";

function createReqStub(noopOff = false) {
  const listeners: Record<string, Function[]> = {};
  return {
    on(event: string, cb: Function) {
      (listeners[event] = listeners[event] || []).push(cb);
      return this;
    },
    once(event: string, cb: Function) {
      (listeners[event] = listeners[event] || []).push(cb);
      return this;
    },
    off(event: string, cb: Function) {
      if (noopOff) return this; // simulate environments where off is a no-op
      const arr = listeners[event] || [];
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
      return this;
    },
    removeListener(event: string, cb: Function) {
      return (this as any).off(event, cb);
    },
    emit(event: string, ...args: any[]) {
      const arr = (listeners[event] || []).slice();
      for (const fn of arr) {
        try {
          (fn as any)(...args);
        } catch {}
      }
    },
  } as any;
}

function createOffOnlyReqStub(): {
  on: (event: string, cb: Function) => unknown;
  off: (event: string, cb: Function) => unknown;
  emit: (event: string, ...args: any[]) => void;
  offCalls: Array<{ event: string }>;
} {
  const listeners: Record<string, Function[]> = {};
  const offCalls: Array<{ event: string }> = [];

  return {
    on(event: string, cb: Function) {
      (listeners[event] = listeners[event] || []).push(cb);
      return this;
    },
    off(event: string, cb: Function) {
      offCalls.push({ event });
      const arr = listeners[event] || [];
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
      return this;
    },
    emit(event: string, ...args: any[]) {
      const arr = (listeners[event] || []).slice();
      for (const fn of arr) {
        (fn as any)(...args);
      }
    },
    offCalls,
  };
}

describe("requestBody branches", () => {
  it("already-aborted signal triggers immediate cancellation error (covers line 52)", async () => {
    const req = createReqStub();
    const ac = new AbortController();
    ac.abort();
    await expect(readRequestBody(req, ac.signal)).rejects.toMatchObject({
      name: "cancellation",
    });
  });

  it("abort then end calls onEnd but returns early due to aborted flag (covers line 27)", async () => {
    const req = createReqStub(true); // off is no-op so listeners remain
    const ac = new AbortController();
    const p = readRequestBody(req, ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({
      name: "cancellation",
    });
    // emit end afterwards; if onEnd runs, it should early-return and not throw
    req.emit("end");
  });

  it("coerces non-Error values thrown during abort handling", async () => {
    const req = createReqStub();
    const errorHelperPrototype = Object.getPrototypeOf(cancellationError) as {
      throw: (...args: any[]) => never;
    };
    const originalThrow = errorHelperPrototype.throw;
    const spy = jest
      .spyOn(errorHelperPrototype, "throw")
      .mockImplementation(function (this: unknown, ...args: any[]) {
        if (this !== cancellationError) {
          return originalThrow.call(this, ...args);
        }
        throw "boom";
      });

    const ac = new AbortController();
    ac.abort();
    await expect(readRequestBody(req, ac.signal)).rejects.toMatchObject({
      message: "boom",
    });

    spy.mockRestore();
  });

  it("coerces non-Error request errors into Error instances", async () => {
    const req = createReqStub();
    const p = readRequestBody(req);
    req.emit("error", "boom");
    await expect(p).rejects.toMatchObject({ message: "boom" });
  });

  it("rejects when request closes before completion without an AbortSignal", async () => {
    const req = createReqStub();
    const p = readRequestBody(req);
    req.emit("close");
    await expect(p).rejects.toMatchObject({
      name: "cancellation",
    });
  });

  it("does not abort on close when request is already complete", async () => {
    const req = createReqStub() as any;
    const p = readRequestBody(req);
    req.complete = true;
    req.emit("close");
    req.emit("end");
    await expect(p).resolves.toEqual(Buffer.alloc(0));
  });

  it("ignores duplicate close notifications after aborting", async () => {
    const req = createReqStub(true);
    const p = readRequestBody(req);
    req.emit("close");
    await expect(p).rejects.toMatchObject({
      name: "cancellation",
    });
    req.emit("close");
  });

  it("preserves Error instances emitted from the request", async () => {
    const req = createReqStub();
    const p = readRequestBody(req);
    req.emit("error", new Error("boom"));
    await expect(p).rejects.toMatchObject({ message: "boom" });
  });

  it("ignores extra data chunks after aborting due to max size", async () => {
    const req = createReqStub(true); // off is no-op so listeners remain after cleanup
    const p = readRequestBody(req, undefined, 1);
    req.emit("data", Buffer.from("aa")); // exceeds max size => aborted = true
    req.emit("data", Buffer.from("bb")); // should hit `if (aborted) return;`
    await expect(p).rejects.toMatchObject({ message: "PAYLOAD_TOO_LARGE" });
  });

  it("uses req.off when removeListener is not available", async () => {
    const req = createOffOnlyReqStub();
    const ac = new AbortController();
    ac.abort();

    await expect(readRequestBody(req as any, ac.signal)).rejects.toMatchObject({
      name: "cancellation",
    });
    expect(req.offCalls.map((c) => c.event).sort()).toEqual([
      "close",
      "data",
      "end",
      "error",
    ]);
  });
});

describe("JSON request authorization", () => {
  it("checks an empty body before returning it to the handler", async () => {
    const authorize = jest.fn(() => null);
    const req = createMockReq({ body: null });

    await expect(
      readJsonBody(req, undefined, new Serializer(), undefined, authorize),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(authorize).toHaveBeenCalledWith("");
  });

  it("rejects malformed UTF-8 before interpreting JSON or authorizing its text", async () => {
    const authorize = jest.fn(() => null);
    const serializer = new Serializer();
    const parse = jest.spyOn(serializer, "parse");
    const req = createMockReq({ body: Buffer.from([0xff]) });

    await expect(
      readJsonBody(req, undefined, serializer, undefined, authorize),
    ).resolves.toMatchObject({ ok: false, response: { status: 400 } });
    expect(authorize).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });
});
