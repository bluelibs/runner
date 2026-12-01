import { createExposureFetch } from "../../http-fetch-remote-lane.resource";
import { Serializer } from "../../serializer";

describe("http-fetch-remote-lane.resource onRequest hook", () => {
  it("invokes onRequest with url and headers", async () => {
    const seen: any[] = [];
    const fetchImpl: typeof fetch = (async (_url: any, _init?: any) => {
      // respond ok envelope
      return {
        body: new Response(JSON.stringify({ ok: true, result: 11 })).body,
      } as any;
    }) as any;
    const onRequest = async (ctx: {
      url: string;
      headers: Record<string, string>;
    }) => {
      seen.push(ctx);
    };

    const client = createExposureFetch({
      baseUrl: "http://example.test/__runner",
      fetchImpl,
      onRequest,
      serializer: new Serializer(),
    });
    const r = await client.task("tid", { x: 1 });
    expect(r).toBe(11);
    expect(seen.length).toBe(1);
    expect(seen[0].url).toContain("/task/");
    expect(seen[0].headers["content-type"]).toContain("application/json");
  });
});
