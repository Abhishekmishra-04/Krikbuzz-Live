import { type Role } from "@krikbuzz/shared";
import type pg from "pg";
import { hashPassword } from "./password.js";

export interface AdminSeedParams {
  email: string;
  password: string;
  name: string;
}

/**
 * Idempotently seeds the admin user from environment variables.
 * Never hardcodes credentials; skips cleanly if ADMIN_EMAIL or ADMIN_PASSWORD is unset.
 */
export async function seedAdminFromEnv(
  pool: pg.Pool,
  params: Partial<AdminSeedParams>,
): Promise<{ seeded: boolean; email?: string; role?: Role }> {
  if (!params.email || !params.password) {
    return { seeded: false };
  }
  const email = params.email.trim().toLowerCase();
  const name = (params.name ?? "Krikbuzz Admin").trim();
  const passwordHash = await hashPassword(params.password);

  await pool.query(
    `INSERT INTO users (email, name, password_hash, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (lower(email))
     DO UPDATE SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [email, name, passwordHash],
  );
  return { seeded: true, email, role: "admin" };
}
