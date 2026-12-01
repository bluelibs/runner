import { r } from "@bluelibs/runner";
import { User } from "../types";
import { db } from "../../db/resources/database";
import { appConfig } from "../../app.config";

const invalidAdministratorError = r
  .error("invalidAdministrator")
  .format(
    () =>
      "ADMIN_USER_ID must match an existing user. Register the account before enabling administrator access.",
  )
  .build();

export const usersRepository = r
  .resource("userService")
  .dependencies({ database: db, appConfig })
  .init(async (_, { database, appConfig }) => {
    const { adminUserId } = appConfig;
    if (adminUserId !== undefined) {
      const administrator = await database.get<{ id: string }>(
        "SELECT CAST(id AS TEXT) AS id FROM users WHERE id = ?",
        [adminUserId],
      );
      if (administrator?.id !== adminUserId) {
        throw invalidAdministratorError.new();
      }
    }

    return {
      adminUserId,
      async getUserByEmail(email: string): Promise<User | null> {
        const user = await database.get<User>(
          "SELECT id, email, name, password_hash, created_at FROM users WHERE email = ?",
          [email],
        );

        if (!user) return null;

        return {
          ...user,
          id: user.id.toString(),
          createdAt: new Date(user.createdAt),
        };
      },

      async getUserById(id: string): Promise<User | null> {
        const user = await database.get<User>(
          "SELECT id, email, name, created_at FROM users WHERE id = ?",
          [id],
        );

        if (!user) return null;

        return {
          ...user,
          id: user.id.toString(),
          createdAt: new Date(user.createdAt),
        };
      },

      async getAllUsers(): Promise<User[]> {
        const users = await database.all<User>(
          "SELECT id, email, name, created_at FROM users ORDER BY created_at DESC",
        );

        return users.map((user: any) => ({
          ...user,
          id: user.id.toString(),
          createdAt: new Date(user.createdAt),
        }));
      },
    };
  })
  .build();
