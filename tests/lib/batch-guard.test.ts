/**
 * Tests — a guard that stops a batch
 *
 * This suite pins `composeBatchGuard` and `isBatchGuardError` from
 * `app/lib/batch-guard.server.ts` against workerd's D1: a guard whose
 * condition holds lets the batch write; one whose condition does not
 * hold makes D1 roll the whole batch back, statements before the guard
 * included; and the error it raises is recognised by its code and by no
 * other.
 *
 * `probe` is a scratch table the suite creates.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";
import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { composeBatchGuard, isBatchGuardError } from "../../app/lib/batch-guard.server";

const probe = sqliteTable("probe", { id: text("id").primaryKey() });
const db = () => drizzle(env.DB);
const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM probe").first<{ n: number }>())!.n;

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the batch to fail");
}

describe("composeBatchGuard", () => {
  beforeAll(async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS probe (id TEXT PRIMARY KEY NOT NULL)").run();
  });
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM probe").run();
  });

  it("a guard whose condition holds lets the batch write", async () => {
    await db().batch([db().insert(probe).values({ id: "a" }), composeBatchGuard(db(), sql`1 = 1`, "probe")]);
    expect(await count()).toBe(1);
  });

  it("a guard whose condition does not hold makes D1 roll back the whole batch, statements before it included", async () => {
    const error = await failure(
      db().batch([db().insert(probe).values({ id: "b" }), composeBatchGuard(db(), sql`1 = 0`, "probe"), db().insert(probe).values({ id: "c" })]),
    );
    expect(isBatchGuardError(error, "probe")).toBe(true);
    expect(await count()).toBe(0);
  });

  it("reads the condition at its point in the batch", async () => {
    const error = await failure(
      db().batch([
        db().insert(probe).values({ id: "d" }),
        composeBatchGuard(db(), sql`NOT EXISTS (SELECT 1 FROM probe WHERE id = ${"d"})`, "probe_absent"),
      ]),
    );
    expect(isBatchGuardError(error, "probe_absent")).toBe(true);
    expect(await count()).toBe(0);
  });

  it("isBatchGuardError does not match another code or another error", async () => {
    const guarded = await failure(db().batch([composeBatchGuard(db(), sql`1 = 0`, "probe_two")]));
    expect(isBatchGuardError(guarded, "probe")).toBe(false);
    expect(isBatchGuardError(guarded, "probe_two")).toBe(true);
    await db().insert(probe).values({ id: "e" });
    const duplicate = await failure(db().batch([db().insert(probe).values({ id: "e" })]));
    expect(isBatchGuardError(duplicate, "probe")).toBe(false);
    expect(isBatchGuardError(new Error("ABORT: probe"), "probe")).toBe(false);
    expect(isBatchGuardError("ABORT: probe", "probe")).toBe(false);
  });

  it("refuses a code that is not a plain identifier", () => {
    expect(() => composeBatchGuard(db(), sql`1 = 1`, "it's")).toThrow(/code/);
  });
});

// @version v0.10.0
