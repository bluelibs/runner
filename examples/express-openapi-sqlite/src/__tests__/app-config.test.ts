import { r, run } from "@bluelibs/runner";
import { appConfig } from "../app/app.config";

const app = r.resource("configHarness").register([appConfig]).build();
const originalEnv = process.env;
const startConfig = () => run(app, { logs: { printThreshold: null } });

afterEach(() => {
  process.env = originalEnv;
});

it.each([undefined, "your-secret-key", "   "])(
  "rejects an unusable production signing key",
  async (secret) => {
    process.env = { ...originalEnv, NODE_ENV: "production" };
    if (secret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = secret;

    await expect(startConfig()).rejects.toThrow("Set JWT_SECRET");
  },
);

it("preserves a configured signing key", async () => {
  const secret = "test-explicit-signing-key";
  process.env = { ...originalEnv, NODE_ENV: "production", JWT_SECRET: secret };
  const runtime = await startConfig();
  try {
    expect(runtime.getResourceValue(appConfig).jwtSecret).toBe(secret);
  } finally {
    await runtime.dispose();
  }
});

it("uses separate signing keys for unconfigured development runtimes", async () => {
  process.env = { ...originalEnv, NODE_ENV: "development" };
  delete process.env.JWT_SECRET;
  const first = await startConfig();
  const second = await startConfig();
  try {
    const firstSecret = first.getResourceValue(appConfig).jwtSecret;
    const secondSecret = second.getResourceValue(appConfig).jwtSecret;
    expect(firstSecret).toMatch(/^[a-f0-9]{64}$/);
    expect(secondSecret).not.toBe(firstSecret);
  } finally {
    await second.dispose();
    await first.dispose();
  }
});
