import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { r, run } from "@bluelibs/runner";
import type { Express } from "express";
import request from "supertest";
import { db } from "../app/db/resources/database";
import { expressServerResource } from "../app/http/resources/express.resource";
import { appConfig } from "../app/app.config";
import { http } from "../app/http";
import { users } from "../app/users";

function startTestApp(filename: string) {
  const testApp = r
    .resource("expressHarness")
    .register([appConfig, db.with({ filename }), http, users])
    .build();
  return run(testApp, { logs: { printThreshold: null } });
}

describe("Express OpenAPI SQLite Integration", () => {
  let dispose: () => Promise<void>;
  let server: Express;
  let temporaryDirectory: string;
  const savedAdminId = process.env.ADMIN_USER_ID;
  const savedJwtSecret = process.env.JWT_SECRET;
  const adminUser = {
    email: "admin@example.com",
    password: "admin-test-password",
    name: "Test Administrator",
  };

  // Test user data - email will be randomized for each test
  const testUser = {
    email: "test@example.com",
    password: "password123",
    name: "Test User",
  };

  beforeAll(async () => {
    delete process.env.ADMIN_USER_ID;
    delete process.env.JWT_SECRET;
    temporaryDirectory = await mkdtemp(join(tmpdir(), "runner-express-"));
    const databasePath = join(temporaryDirectory, "test.db");
    const provisioningRuntime = await startTestApp(databasePath);
    try {
      const provisioned = await request(
        provisioningRuntime.getResourceValue(expressServerResource).app,
      )
        .post("/api/auth/register")
        .send(adminUser)
        .expect(200);
      expect(provisioned.body.success).toBe(true);
      process.env.ADMIN_USER_ID = provisioned.body.data.user.id;
    } finally {
      await provisioningRuntime.dispose();
    }

    const rr = await startTestApp(databasePath);
    dispose = rr.dispose;
    server = rr.getResourceValue(expressServerResource).app;
  });

  afterAll(async () => {
    if (savedAdminId === undefined) delete process.env.ADMIN_USER_ID;
    else process.env.ADMIN_USER_ID = savedAdminId;
    if (savedJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedJwtSecret;
    try {
      await dispose?.();
    } finally {
      if (temporaryDirectory) {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    }
  });

  beforeEach(() => {
    // Use unique email for each test run to avoid conflicts
    testUser.email = `test-${Date.now()}-${Math.random()
      .toString(36)
      .substring(2)}@example.com`;
  });

  describe("Health Check", () => {
    it("should return health status", async () => {
      const response = await request(server).get("/health").expect(200);

      expect(response.body).toHaveProperty("status", "ok");
      expect(response.body).toHaveProperty("timestamp");
    });
  });

  describe("User Registration and Authentication Flow", () => {
    let authToken: string;
    const uniqueEmail = `test-${Date.now()}-${Math.random()
      .toString(36)
      .substring(2)}@example.com`;

    it("refuses to start with an administrator ID absent from the database", async () => {
      await expect(startTestApp(":memory:")).rejects.toThrow(
        "ADMIN_USER_ID must match an existing user",
      );
    });

    it("should register a new user", async () => {
      const userData = {
        email: uniqueEmail,
        password: testUser.password,
        name: testUser.name,
      };

      const response = await request(server)
        .post("/api/auth/register")
        .send(userData)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.data).toHaveProperty("token");
      expect(response.body.data.user).toMatchObject({
        email: uniqueEmail,
        name: testUser.name,
      });
      expect(response.body.data.user).toHaveProperty("id");
      expect(response.body.data.user).not.toHaveProperty("passwordHash");

      authToken = response.body.data.token;
    });

    it("should not register user with duplicate email", async () => {
      const userData = {
        email: uniqueEmail, // Same email as above
        password: testUser.password,
        name: testUser.name,
      };

      const response = await request(server)
        .post("/api/auth/register")
        .send(userData)
        .expect(200);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toContain("already exists");
    });

    it("should login with valid credentials", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .send({
          email: uniqueEmail,
          password: testUser.password,
        })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.data).toHaveProperty("token");
      expect(response.body.data.user).toMatchObject({
        email: uniqueEmail,
        name: testUser.name,
      });
    });

    it("should not login with invalid credentials", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .send({
          email: uniqueEmail,
          password: "wrongpassword",
        })
        .expect(200);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toContain("Invalid email or password");
    });

    it("should get user profile with valid token", async () => {
      const response = await request(server)
        .get("/api/auth/profile")
        .set("Authorization", `Bearer ${authToken}`)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.data).toMatchObject({
        email: uniqueEmail,
        name: testUser.name,
      });
    });

    it("should not get profile without token", async () => {
      const response = await request(server)
        .get("/api/auth/profile")
        .expect(401);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toMatch(
        /Authentication required|Authentication/,
      );
    });

    it("should not get profile with invalid token", async () => {
      const response = await request(server)
        .get("/api/auth/profile")
        .set("Authorization", "Bearer invalid-token")
        .expect(401);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toMatch(/Invalid|expired|token/);
    });

    it("requires authentication for the user listing", async () => {
      await request(server).get("/api/users").expect(401);
    });

    it("denies registered users access to the administrator listing", async () => {
      const response = await request(server)
        .get("/api/users")
        .set("Authorization", `Bearer ${authToken}`)
        .expect(403);

      expect(response.body).toEqual({
        success: false,
        error: "Administrator access required",
      });
    });

    it("lists users for the configured administrator", async () => {
      const login = await request(server)
        .post("/api/auth/login")
        .send({ email: adminUser.email, password: adminUser.password })
        .expect(200);
      expect(login.body.success).toBe(true);

      const response = await request(server)
        .get("/api/users")
        .set("Authorization", `Bearer ${login.body.data.token}`)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(Array.isArray(response.body.data)).toBe(true);
      expect(response.body.data.length).toBeGreaterThan(0);
      expect(response.body.data[0]).toHaveProperty("email");
      expect(response.body.data[0]).toHaveProperty("name");
      expect(response.body.data[0]).not.toHaveProperty("passwordHash");
    });
  });

  describe("Input Validation", () => {
    it("should validate registration input", async () => {
      const response = await request(server)
        .post("/api/auth/register")
        .send({
          email: "invalid-email",
          password: "123", // too short
          name: "A", // too short
        })
        .expect(400);

      expect(response.body.success).toBe(false);
    });

    it("should validate login input", async () => {
      const response = await request(server)
        .post("/api/auth/login")
        .send({
          email: "invalid-email",
          password: "",
        })
        .expect(400);

      expect(response.body.success).toBe(false);
    });
  });

  describe("API Documentation", () => {
    it("should serve Swagger documentation", async () => {
      const response = await request(server).get("/api-docs/").expect(200);

      expect(response.text).toContain("swagger");
    });
  });
});
