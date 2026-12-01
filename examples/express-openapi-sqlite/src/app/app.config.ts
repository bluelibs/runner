import { randomBytes } from "node:crypto";
import { r } from "@bluelibs/runner";

const invalidJwtSecretError = r
  .error("invalidJwtSecret")
  .format(() => "Set JWT_SECRET to a private signing key.")
  .build();

export const appConfig = r
  .resource("config")
  .init(async () => {
    const isTest = process.env.NODE_ENV === "test";
    const listen = process.env.DISABLE_HTTP_LISTEN === "true" ? false : !isTest;
    const jwtSecret = process.env.JWT_SECRET;
    if (
      jwtSecret?.trim() === "your-secret-key" ||
      jwtSecret?.trim() === "" ||
      (jwtSecret === undefined && process.env.NODE_ENV === "production")
    ) {
      throw invalidJwtSecretError.new();
    }

    return {
      port: parseInt(process.env.PORT || "3000"),
      host: process.env.HOST || "127.0.0.1",
      listen,
      jwtSecret: jwtSecret ?? randomBytes(32).toString("hex"),
      adminUserId: process.env.ADMIN_USER_ID?.trim() || undefined,
    };
  })
  .build();
