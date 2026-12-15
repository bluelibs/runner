import { r, run } from "../../index";
import {
  asyncDisposeSymbol,
  getAsyncDisposeSymbol,
} from "../../runtime/asyncDispose";

describe("run() Symbol.asyncDispose support", () => {
  it("disposes runtime automatically at block exit with await using", async () => {
    const events: string[] = [];

    const db = r
      .resource("db")
      .init(async () => {
        events.push("init");
        return { connected: true };
      })
      .dispose(async () => {
        events.push("dispose");
      })
      .build();

    const app = r.resource("app").register([db]).build();

    {
      await using runtime = await run(app);
      expect(runtime.getResourceValue(db)).toEqual({ connected: true });
      expect(events).toEqual(["init"]);
    }

    expect(events).toEqual(["init", "dispose"]);
  });

  it("disposes runtime when an error is thrown inside the await using block", async () => {
    let disposed = false;

    const app = r
      .resource("app")
      .init(async () => "ready")
      .dispose(async () => {
        disposed = true;
      })
      .build();

    await expect(async () => {
      await using runtime = await run(app);
      expect(runtime.value).toBe("ready");
      throw new Error("boom");
    }).rejects.toThrow("boom");

    expect(disposed).toBe(true);
  });

  it("delegates [Symbol.asyncDispose]() to dispose() and stays idempotent", async () => {
    let disposeCount = 0;

    const app = r
      .resource("app")
      .dispose(async () => {
        disposeCount += 1;
      })
      .build();

    const runtime = await run(app);
    await runtime[asyncDisposeSymbol]();
    await runtime.dispose();
    await runtime[asyncDisposeSymbol]();

    expect(disposeCount).toBe(1);
  });

  it("resolves native Symbol.asyncDispose and falls back when unavailable", () => {
    const customSymbol = Symbol("custom.asyncDispose");
    expect(
      getAsyncDisposeSymbol({
        asyncDispose: customSymbol,
      } as unknown as typeof Symbol),
    ).toBe(customSymbol);
    expect(getAsyncDisposeSymbol({} as unknown as typeof Symbol)).toBe(
      Symbol.for("Symbol.asyncDispose"),
    );
  });
});
