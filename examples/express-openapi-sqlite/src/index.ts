import { run } from "@bluelibs/runner";
import { app } from "./app/app.resource";

/**
 * Start the application
 */
async function startApp() {
  const { value: appInstance } = await run(app, {
    debug: "normal",
    logs: {
      printThreshold: "info",
    },
  });
  return appInstance;
}

// Start the app if this file is run directly
// This is to allow the tests to run the app without having to run the startApp function.
if (require.main === module) {
  void startApp().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export { app, startApp };
