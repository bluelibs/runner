import { r, resources } from "../../node";
import { createDurableTestRuntime } from "../../durable/test-runtime";
import { asyncDisposeSymbol } from "../../../runtime/asyncDispose";

describe("createDurableTestRuntime Symbol.asyncDispose support", () => {
  it("disposes the durable test runtime automatically with await using", async () => {
    let disposed = false;

    {
      await using test = createDurableTestRuntime();

      const app = r
        .resource("app")
        .register([resources.durable, test.durableRegistration])
        .dispose(async () => {
          disposed = true;
        })
        .build();

      await test.run(app);
      expect(disposed).toBe(false);
    }

    expect(disposed).toBe(true);
  });

  it("supports direct [Symbol.asyncDispose]() safely even before run()", async () => {
    const test = createDurableTestRuntime();
    await expect(test[asyncDisposeSymbol]()).resolves.toBeUndefined();
  });
});
