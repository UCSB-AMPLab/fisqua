/**
 * Tests — a revert does not delete a description that is a volume
 *
 * This suite pins the import revert's refusal of a run whose created
 * descriptions include one a cataloguing volume is anchored to
 * (`volumes.description_id`). The run page shows the refusal before the
 * revert is asked for, listing the reference codes; the revert action
 * refuses with the same codes and mints no revert run; and the revert's
 * own first step refuses before any write, for a revert minted another
 * way. The foreign key stays the backstop: the description cannot be
 * deleted while the volume is anchored to it.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedRepository, seedDescription, seedProject, seedVolume, count } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { ImportRevertConfigError, loadRevertConfig } from "../../app/lib/import/revert.server";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

async function buildContext(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, importsEnabled: true, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env, ctx: { waitUntil: () => undefined } };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  return ctx;
}

describe("reverting a run that created a volume's description", () => {
  let admin: User, importRun: string, anchored: string, plain: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const u = await createTestUser({ isAdmin: true });
    admin = makeUserContext({ id: u.id, isAdmin: true });
    const repo = await seedRepository();
    anchored = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-REV-1" });
    plain = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-REV-2" });
    importRun = crypto.randomUUID();
    await run(
      "INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, created_at) VALUES (?, ?, 'import', 'A test import', ?, 'complete', 1)",
      importRun, T, u.id,
    );
    for (const id of [anchored, plain]) {
      await run(
        "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, ?, 'description', ?, '{}', ?, 'create', 1)",
        crypto.randomUUID(), id, u.id, importRun,
      );
    }
    const p = await seedProject(u.id);
    await seedVolume({ projectId: p, referenceCode: "CO-VA-REV-1", descriptionId: anchored });
  });

  it("the run page shows the refusal, with the codes, before the revert is asked for", async () => {
    const { loader } = await import("../../app/routes/_auth.admin.imports.runs.$runId");
    const data = (await loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await buildContext(admin), params: { runId: importRun } } as any)) as any;
    expect(data.anchoredCodes).toEqual(["CO-VA-REV-1"]);
  });

  it("the revert action refuses with the codes, mints no revert run and writes nothing", async () => {
    const { action } = await import("../../app/routes/_auth.admin.imports.runs.$runId");
    const journal = await count("changelog");
    const out = (await action({
      request: new Request("http://neogranadina.fisqua.test/", {
        method: "POST",
        body: new URLSearchParams({ intent: "revert", message: "Undo the test import" }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: await buildContext(admin),
      params: { runId: importRun },
    } as any)) as any;
    expect(out).toEqual({ ok: false, error: "hasVolumes", codes: ["CO-VA-REV-1"] });
    expect(await count("stewardship_runs", "kind = 'revert'")).toBe(0);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id IS NULL`)).toBe(1);
    expect(await count("descriptions", `id IN ('${anchored}', '${plain}')`)).toBe(2);
    expect(await count("changelog")).toBe(journal);
  });

  it("the revert's first step refuses a revert minted another way, before any write", async () => {
    const revertRun = crypto.randomUUID();
    await run(
      "INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, reverts_run_id, created_at) VALUES (?, ?, 'revert', 'Undo', ?, 'pending', ?, 2)",
      revertRun, T, admin.id, importRun,
    );
    await expect(loadRevertConfig(drizzle(env.DB), { runId: revertRun })).rejects.toThrow(ImportRevertConfigError);
    await expect(loadRevertConfig(drizzle(env.DB), { runId: revertRun })).rejects.toThrow(/CO-VA-REV-1/);
    expect(await count("descriptions", `id IN ('${anchored}', '${plain}')`)).toBe(2);
  });

  it("the foreign key stays the backstop", async () => {
    await expect(run("DELETE FROM descriptions WHERE id = ?", anchored)).rejects.toThrow(/FOREIGN KEY/);
  });
});

// @version v0.10.0
