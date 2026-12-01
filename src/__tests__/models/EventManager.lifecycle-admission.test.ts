import { defineEvent } from "../../define";
import { EventManager } from "../../models/EventManager";
import { LifecycleAdmissionController } from "../../models/runtime/LifecycleAdmissionController";
import { runtimeSource } from "../../types/runtimeSource";

describe("EventManager lifecycle admission", () => {
  it("keeps lifecycle admission exclusive to the framework entry point", async () => {
    const admission = new LifecycleAdmissionController();
    const eventManager = new EventManager({
      lifecycleAdmissionController: admission,
    });
    const event = defineEvent({ id: "notice" });
    const listener = jest.fn();
    eventManager.addListener(event, listener);
    const options = { source: runtimeSource.runtime("caller") };

    admission.beginDisposing();
    await expect(eventManager.emit(event, undefined, options)).rejects.toThrow(
      /shutting down/i,
    );
    await expect(
      eventManager.emitWithResult(event, undefined, options),
    ).rejects.toThrow(/shutting down/i);
    await eventManager.emitLifecycle(event, undefined, options);

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
