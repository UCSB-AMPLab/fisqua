/**
 * The program's own user, made where it is missing
 *
 * This module deals with making sure the program's own user
 * (`./program-user.ts`) exists before something names it. Migration
 * 0153 writes it; `ensureProgramUser` writes it again, homed in the
 * platform workspace, only when it is missing (a database built before
 * the migration ran, or one a test suite set up by hand), and returns
 * its id.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { PROGRAM_USER_EMAIL, PROGRAM_USER_ID } from "./program-user";

export async function ensureProgramUser(db: DrizzleD1Database<any>): Promise<string> {
  await db.run(sql`INSERT INTO users (id, tenant_id, email, name, digest_frequency, created_at, updated_at)
    SELECT ${PROGRAM_USER_ID}, id, ${PROGRAM_USER_EMAIL}, 'Fisqua', 'off', 1765584000000, 1765584000000
    FROM tenants WHERE kind = 'platform' AND NOT EXISTS (SELECT 1 FROM users WHERE id = ${PROGRAM_USER_ID}) LIMIT 1`);
  return PROGRAM_USER_ID;
}

// @version v0.12.0
