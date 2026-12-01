import {
  createExposureFetch,
  normalizeError,
} from "../../../http-fetch-remote-lane.resource";
import { Serializer } from "../../../serializer";

describe("httpFetchRemoteLane & createExposureFetch - additional coverage", () => {
  const serializer = new Serializer();

  it("normalizes baseUrl and serializes bodies (postJson lines)", async () => {
    const calls: Array<{
      url: string;
      body: any;
      headers: Record<string, string>;
    }> = [];
    const fetchMock = async (url: any, init?: any) => {
      const bodyStr = String(init?.body ?? "");
      // Parse with the same serializer the client uses
      const parsed = bodyStr ? serializer.parse(bodyStr) : undefined;
      calls.push({
        url: String(url),
        body: parsed,
        headers: init?.headers ?? {},
      });
      // Respond with serializer format
      return {
        body: new Response(serializer.stringify({ ok: true, result: 7 })).body,
      } as any;
    };

    const client = createExposureFetch({
      baseUrl: "http://example.test/__runner/",
      fetchImpl: fetchMock as any,
      timeoutMs: 1,
      serializer,
    });
    // task with defined input
    const r = await client.task<{ a: number }, number>("t1", { a: 1 });
    expect(r).toBe(7);
    // event with undefined payload
    await client.event("e1");

    expect(calls.length).toBe(2);
    // Base URL trimmed, no double slash
    expect(calls[0].url).toBe("http://example.test/__runner/task/t1");
    // Check the parsed body has the expected structure
    expect(calls[0].body).toEqual({ input: { a: 1 } });
    expect(calls[1].url).toBe("http://example.test/__runner/event/e1");
    expect(calls[1].body).toEqual({ payload: undefined });
  });

  it("triggers timeout abort path in postJson (function coverage)", async () => {
    const fetchAbort = async (_url: any, init?: any) => {
      return await new Promise((_, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal?.aborted) {
          reject(new Error("aborted"));
        } else if (signal) {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }
      });
    };

    const client = createExposureFetch({
      baseUrl: "http://example.test/__runner",
      fetchImpl: fetchAbort as any,
      timeoutMs: 1,
      serializer,
    });
    await expect(client.task("t1", {})).rejects.toMatchObject({
      code: "TIMEOUT",
      name: "RemoteLaneTransportError",
    });
  });

  it("forwards caller-provided signals to fetch", async () => {
    const controller = new AbortController();
    const fetchMock = jest.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      return {
        body: new Response(serializer.stringify({ ok: true, result: "ok" }))
          .body,
      } as any;
    });

    const client = createExposureFetch({
      baseUrl: "http://example.test/__runner",
      fetchImpl: fetchMock as any,
      serializer,
    });

    await expect(
      client.task("t-signal", {}, { signal: controller.signal }),
    ).resolves.toBe("ok");
  });

  it("throws when fetchImpl is not a function", () => {
    expect(() =>
      createExposureFetch({
        baseUrl: "http://example.test/__runner",
        fetchImpl: 123 as any,
        serializer,
      }),
    ).toThrow(/global fetch is not available/i);
  });

  it("treats empty response body as error with default messages (task/event)", async () => {
    const emptyBodyFetch = async (_url: any, _init?: any) =>
      ({ body: new Response("").body }) as any;
    const client = createExposureFetch({
      baseUrl: "http://example.test/__runner",
      fetchImpl: emptyBodyFetch as any,
      serializer,
    });
    await expect(client.task("tid" as any, {})).rejects.toThrow(
      /Remote lane task error/,
    );
    await expect(client.event("eid" as any, {})).rejects.toThrow(
      /Remote lane event error/,
    );
  });

  it("throws when baseUrl is missing", () => {
    expect(() =>
      createExposureFetch({
        baseUrl: "" as any,
        fetchImpl: (async () =>
          ({ body: new Response("{}").body }) as any) as any,
        serializer,
      }),
    ).toThrow(/requires baseUrl/i);
  });

  it("normalizeError exports and works standalone", () => {
    const e1 = normalizeError(new Error("boom"));
    expect(e1).toBeInstanceOf(Error);
    expect(e1.message).toBe("boom");
    const e2 = normalizeError("x");
    expect(e2.message).toBe("x");
    const e3 = normalizeError(undefined);
    expect(e3.message).toBe("undefined");
  });

  it("keeps original remote lane transport error when error registry has no matching helper", async () => {
    const envelope = serializer.stringify({
      ok: false,
      error: {
        code: "APP_ERROR",
        message: "boom",
        id: "tests-unmapped-error",
        data: { x: 1 },
      },
    });
    const fetchMock = async () =>
      ({ body: new Response(envelope).body }) as any;
    const client = createExposureFetch({
      baseUrl: "http://example.test/__runner",
      fetchImpl: fetchMock as any,
      serializer,
      errorRegistry: new Map(),
    });

    await expect(client.task("task.unmapped", {})).rejects.toMatchObject({
      name: "RemoteLaneTransportError",
      id: "tests-unmapped-error",
      data: { x: 1 },
    });
    await expect(client.event("event.unmapped", {})).rejects.toMatchObject({
      name: "RemoteLaneTransportError",
      id: "tests-unmapped-error",
      data: { x: 1 },
    });
    expect(client.eventWithResult).toBeDefined();
    await expect(
      client.eventWithResult!("event.unmapped.result", {}),
    ).rejects.toMatchObject({
      name: "RemoteLaneTransportError",
      id: "tests-unmapped-error",
      data: { x: 1 },
    });
  });
});
