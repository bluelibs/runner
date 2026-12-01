import { buildTestRunner } from "../../general/test/utils";
import { auth } from "./auth.resource";

const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
});

it.each([undefined, "dev-secret-change-me", "   "])(
  "rejects an unusable production signing key",
  async (secret) => {
    process.env = { ...originalEnv, NODE_ENV: "production" };
    if (secret === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = secret;

    await expect(
      buildTestRunner({ register: [auth.with({})] }),
    ).rejects.toThrow("Set AUTH_SECRET");
  },
);

it("keeps unconfigured development signing keys local to one runtime", async () => {
  process.env = { ...originalEnv, NODE_ENV: "development" };
  delete process.env.AUTH_SECRET;
  const first = await buildTestRunner({ register: [auth.with({})] });
  const second = await buildTestRunner({ register: [auth.with({})] });
  try {
    const firstAuth = first.getResourceValue(auth);
    const secondAuth = second.getResourceValue(auth);
    const token = firstAuth.createSessionToken("test-user");
    expect(firstAuth.verifyToken(token)?.sub).toBe("test-user");
    expect(secondAuth.verifyToken(token)).toBeNull();
  } finally {
    await second.dispose();
    await first.dispose();
  }
});
