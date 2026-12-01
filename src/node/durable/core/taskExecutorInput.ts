import { ValidationHelper } from "../../../models/middleware/ValidationHelper";
import type { ITaskExecutor } from "./interfaces/service";

/** Hands custom executors the schema output while durable storage keeps source input. */
export function withExecutorInputValidation(
  executor: ITaskExecutor | undefined,
): ITaskExecutor | undefined {
  if (!executor || executor.validatesTaskInput === true) return executor;

  return {
    run(task, input, options) {
      const validated = ValidationHelper.validateInput(
        input,
        task.inputSchema,
        task.id,
        "Task",
      );
      return executor.run(task, validated, options);
    },
  };
}
