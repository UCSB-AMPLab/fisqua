/**
 * Tests — the work system and volunteers capabilities
 *
 * This suite pins the switch that was named crowdsourcing and is now
 * the work system. The work system keeps the column
 * `tenants.crowdsourcing_enabled`; only the code's names change, to
 * `workSystemEnabled` and the capability `"work_system"`. It pins that
 * `hasCapability` reads the work system from that column, that every
 * route module that was gated on crowdsourcing is gated on the work
 * system: called on a seeded project, volume and entry by someone who
 * holds every role they need, each one answers with the work system on
 * and answers 404 with it off, so a gate removed cannot hide behind a
 * missing record. It also pins that the operator's capability
 * diff names `work_system`, and that no source file names the old
 * capability.
 *
 * It also pins the volunteers switch, which needs the work system: it
 * reads as on only when both are on, the operator forms turn it off
 * whenever the work system is off, so the stored row meets migration
 * 0140's CHECK, and the audit row records each change.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import {
  applyMigrations,
  cleanDatabase,
  seedOperatorUser,
  DEFAULT_TEST_TENANT_ID,
  OPERATOR_TEST_USER_ID,
  OPERATOR_TEST_EMAIL,
} from "../helpers/db";
import { grantContext, impersonationContext, tenantContext, userContext } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import routeConfig from "../../app/routes";
import { hasCapability, PLATFORM_TENANT_ID } from "../../app/lib/tenant";
import { diffCapabilities, normalizeCapabilities } from "../../app/lib/operator-actions.server";
import { createTestDescription } from "../helpers/descriptions";
import { createTestRepository } from "../helpers/repositories";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { backfillProjectVolumes } from "../helpers/project-volumes";

/**
 * Every handler gated on the work system, as route module and handler:
 * those gated on crowdsourcing before the rename, and every loader and
 * action under the two gated layouts (cataloguing admin and project),
 * each of which carries its own gate, since a client can ask for a
 * child route's loader alone and its layout's loader then does not run.
 * The list is fixed here, not read from the source, so a gate removed
 * from a handler fails the test instead of dropping the handler out of
 * it.
 * The Create descriptions page is not on it: without a task it opens
 * only while the work system is off (its own suite pins both ways).
 */
const GATED: readonly (readonly [string, "loader" | "action", Record<string, string>?])[] = [
  ["_auth.admin.cataloguing._index.tsx", "loader"],
  ["_auth.admin.cataloguing.projects.tsx", "loader"],
  ["_auth.admin.cataloguing.projects.tsx", "action"],
  ["_auth.admin.cataloguing.team.tsx", "loader"],
  ["_auth.admin.cataloguing.team.tsx", "action"],
  ["_auth.admin.cataloguing.tsx", "loader"],
  ["_auth.admin.promote.tsx", "loader"],
  ["_auth.description.$projectId.$entryId.tsx", "loader"],
  ["_auth.projects.$id._index.tsx", "loader"],
  ["_auth.projects.$id.assignments.description.$volumeId.tsx", "loader"],
  ["_auth.projects.$id.assignments.tsx", "loader"],
  ["_auth.projects.$id.pendientes.tsx", "loader"],
  ["_auth.projects.$id.pendientes.tsx", "action"],
  ["_auth.projects.$id.members.tsx", "loader"],
  ["_auth.projects.$id.members.tsx", "action"],
  ["_auth.projects.$id.overview.tsx", "loader"],
  ["_auth.projects.$id.settings.tsx", "loader"],
  ["_auth.projects.$id.settings.tsx", "action"],
  ["_auth.projects.$id.tsx", "loader"],
  ["_auth.projects.$id.volumes.$volumeId.manage.tsx", "loader"],
  ["_auth.projects.$id.volumes.$volumeId.manage.tsx", "action"],
  ["_auth.projects.$id.volumes.tsx", "loader"],
  ["_auth.projects.$id.volumes.tsx", "action"],
  ["_auth.projects.new.tsx", "loader"],
  ["_auth.projects.new.tsx", "action"],
  ["_auth.proyectos.tsx", "loader"],
  ["_auth.tablero.tsx", "loader"],
  ["_auth.volumenes.tsx", "loader"],
  ["_auth.comentarios.tsx", "loader"],
  ["_auth.admin.descriptions.$id.comments.tsx", "loader"],
  ["_auth.admin.descriptions.$id.comments.tsx", "action"],
  ["_auth.admin.repositories.$id.comments.tsx", "loader"],
  ["_auth.admin.repositories.$id.comments.tsx", "action"],
  ["_auth.admin.entities.$id.comments.tsx", "loader"],
  ["_auth.admin.entities.$id.comments.tsx", "action"],
  ["_auth.admin.places.$id.comments.tsx", "loader"],
  ["_auth.admin.places.$id.comments.tsx", "action"],
  ["_auth.por-revisar.tsx", "loader"],
  ["_auth.mi-trabajo.tsx", "loader"],
  ["_auth.users.$userId.activity.tsx", "loader"],
  ["_auth.viewer.$projectId.$volumeId.tsx", "loader"],
  ["api.comments.$id.resolve.tsx", "action"],
  ["api.comments.$id.tsx", "action"],
  ["api.comments.tsx", "loader"],
  ["api.comments.tsx", "action"],
  ["api.description.save.tsx", "action"],
  ["api.entries.save.tsx", "action"],
  ["api.qc-flags.tsx", "loader"],
  ["api.qc-flags.tsx", "action"],
  ["api.resegmentation.tsx", "loader"],
  ["api.resegmentation.tsx", "action"],
  ["api.workflow.tsx", "action"],
  // The user page's standing intent.
  ["_auth.admin.users.$id.tsx", "action", { _action: "setStanding", standing: "reviewer", standingShown: "unset" }],
];

type RouteFn = (args: { request: Request; params: Record<string, string>; context: unknown }) => unknown;
const ROUTES = import.meta.glob(["../../app/routes/*.{ts,tsx}", "!../../app/routes/*.test.ts"], { eager: true }) as Record<string, { loader?: RouteFn; action?: RouteFn }>;
const SOURCES = import.meta.glob(["../../app/**/*.{ts,tsx}", "../../scripts/**/*.ts", "!../../app/locales/**"], {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

/** The layouts gated on the work system, whose every route below must gate itself. */
const GATED_LAYOUTS = ["_auth.admin.cataloguing.tsx", "_auth.projects.$id.tsx"] as const;

interface RouteEntry {
  file: string;
  children?: readonly RouteEntry[];
}

/** Every module of a route entry and the entries below it, at any depth, without the `routes/` prefix. */
function filesOf(entry: RouteEntry): string[] {
  return [entry.file.replace(/^routes\//, ""), ...(entry.children ?? []).flatMap(filesOf)];
}

/** The modules under a layout in a route config, the layout included, walking nested layouts and routes. */
function filesUnder(config: readonly RouteEntry[], layoutFile: string): string[] {
  return config.flatMap((entry) => (entry.file === `routes/${layoutFile}` ? filesOf(entry) : filesUnder(entry.children ?? [], layoutFile)));
}

/** The workspace the pinned handlers are called on: real rows, so a gate removed shows as a handler that answers. */
interface World {
  adminId: string;
  targetId: string;
  projectId: string;
  volumeId: string;
  entryId: string;
  membershipId: string;
}

async function seedWorld(): Promise<World> {
  const run = (q: string, ...binds: unknown[]) => env.DB.prepare(q).bind(...binds).run();
  const adminId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  await run(
    "INSERT INTO users (id, tenant_id, email, name, is_admin, is_super_admin, is_collab_admin, is_user_manager, is_cataloguer, created_at, updated_at) VALUES (?, ?, 'admin-gates@example.test', 'Admin', 1, 1, 1, 1, 1, 1, 1)",
    adminId,
    DEFAULT_TEST_TENANT_ID,
  );
  await run("INSERT INTO users (id, tenant_id, email, name, created_at, updated_at) VALUES (?, ?, 'target-gates@example.test', 'Target', 1, 1)", targetId, DEFAULT_TEST_TENANT_ID);
  const projectId = crypto.randomUUID();
  const volumeId = crypto.randomUUID();
  const entryId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Proyecto', ?, 1, 1)", projectId, DEFAULT_TEST_TENANT_ID, adminId);
  await run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', 1)", crypto.randomUUID(), projectId, adminId);
  await run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', 1)", membershipId, projectId, targetId);
  await run(
    "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, status, assigned_to, created_at, updated_at) VALUES (?, ?, ?, 'Tomo 1', 'co-test-gates-1', 'https://example.test/m.json', 2, 'segmented', ?, 1, 1)",
    volumeId,
    DEFAULT_TEST_TENANT_ID,
    projectId,
    adminId,
  );
  for (const position of [1, 2]) {
    await run("INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, created_at) VALUES (?, ?, ?, ?, 'https://example.test/i.jpg', 100, 100, 1)", crypto.randomUUID(), DEFAULT_TEST_TENANT_ID, volumeId, position);
  }
  await run(
    "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, type, title, description_status, assigned_describer, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 'item', 'Escritura', 'in_progress', ?, 1, 1)",
    entryId,
    DEFAULT_TEST_TENANT_ID,
    volumeId,
    adminId,
  );
  // A comment, under the project's id, for the handlers at `/api/comments/:id`.
  await run("INSERT INTO comments (id, tenant_id, volume_id, entry_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'x', 1, 1)", projectId, DEFAULT_TEST_TENANT_ID, volumeId, entryId, adminId);
  // One record of each type, under the project's id, for the pages at `/admin/<type>/:id`.
  const repository = await createTestRepository({ id: projectId });
  await createTestDescription({ id: projectId, repositoryId: repository.id });
  await createTestEntity({ id: projectId });
  await createTestPlace({ id: projectId });
  // Hold the volume in its project, as migration 0139's backfill does.
  await backfillProjectVolumes();
  return { adminId, targetId, projectId, volumeId, entryId, membershipId };
}

async function contextFor(w: World, workSystem: boolean): Promise<RouterContextProvider> {
  const ctx = new RouterContextProvider();
  ctx.set(
    userContext,
    makeUserContext({ id: w.adminId, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true, isSuperAdmin: true, isCollabAdmin: true, isUserManager: true, standing: "cataloguer" }),
  );
  ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: workSystem }));
  ctx.set(impersonationContext, null);
  ctx.set(grantContext, null);
  (ctx as any).cloudflare = { env };
  await (i18nextMiddleware as any)({ request: new Request("http://localhost/"), params: {}, context: ctx }, async () => new Response(null));
  return ctx;
}

/** What a handler answered: an HTTP status, "data" for a plain value, or the error it threw. */
async function answerOf(fn: RouteFn, w: World, workSystem: boolean, method: string, params: Record<string, string>, fields: Record<string, string> = {}): Promise<number | string> {
  const init: RequestInit = method === "GET" ? { method } : { method, body: new URLSearchParams(fields) };
  try {
    const out = await fn({ request: new Request("http://localhost/x", init), params, context: await contextFor(w, workSystem) });
    return out instanceof Response ? out.status : "data";
  } catch (e) {
    return e instanceof Response ? e.status : `error: ${String(e).slice(0, 160)}`;
  }
}

/** Whether an answer shows the handler did its work: data, a redirect or a validation answer, never a refusal or a crash. */
const answered = (a: number | string) => a === "data" || (typeof a === "number" && a !== 403 && a !== 404 && a < 500);

describe("the work system", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
  });

  it("hasCapability reads the work system from crowdsourcing_enabled", async () => {
    const read = async () => drizzle(env.DB, { schema }).select().from(schema.tenants).where(eq(schema.tenants.id, DEFAULT_TEST_TENANT_ID)).get();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    expect(hasCapability((await read())!, "work_system")).toBe(true);
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 0 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    expect(hasCapability((await read())!, "work_system")).toBe(false);
  });

  it("every pinned handler answers with the work system on and refuses with it off", async () => {
    const w = await seedWorld();
    const params = { id: w.projectId, projectId: w.projectId, volumeId: w.volumeId, entryId: w.entryId, userId: w.adminId };
    const outcomes: string[] = [];
    for (const [file, name, fields] of GATED) {
      const fn = ROUTES[`../../app/routes/${file}`]?.[name];
      expect(fn, `${file} ${name}`).toBeTypeOf("function");
      const p = file === "_auth.admin.users.$id.tsx" ? { ...params, id: w.targetId } : params;
      const f = { ...fields, membershipId: w.membershipId, projectId: w.projectId, role: "reviewer", shown_role: "cataloguer" };
      // An action may answer 405 to a method it does not take: use the one it takes.
      let method = name === "loader" ? "GET" : "POST";
      for (const other of ["PATCH", "DELETE", "PUT"]) {
        if ((await answerOf(fn!, w, true, method, p, fields ? f : undefined)) === 405) method = other;
      }
      const label = `${file} ${name} ${fields?._action ?? ""}`.trim();
      const off = await answerOf(fn!, w, false, method, p, fields ? f : undefined);
      const on = await answerOf(fn!, w, true, method, p, fields ? f : undefined);
      outcomes.push(`${label}: on=${on} off=${off}`);
      expect(answered(on), `${label} answers with the work system on (${on})`).toBe(true);
      expect(off, `${label} refuses with the work system off`).toBe(404);
    }
    expect(outcomes).toHaveLength(GATED.length);
  });

  it("collects every module under a layout, through nested layouts and .ts modules", () => {
    const config = [
      { file: "routes/other.tsx" },
      {
        file: "routes/parent.tsx",
        children: [
          { file: "routes/a.tsx", path: "a" },
          { file: "routes/nested.tsx", children: [{ file: "routes/b.tsx", path: "b" }] },
          { file: "routes/c.ts", path: "c" },
        ],
      },
      { file: "routes/d.tsx", path: "d" },
    ];
    expect(filesUnder(config, "parent.tsx")).toEqual(["parent.tsx", "a.tsx", "nested.tsx", "b.tsx", "c.ts"]);
  });

  it("every loader and action under a gated layout is on the pinned list", () => {
    const expected = GATED_LAYOUTS.flatMap((layout) => filesUnder(routeConfig as readonly RouteEntry[], layout)).flatMap((file) => {
      const mod = ROUTES[`../../app/routes/${file}`];
      expect(mod, file).toBeDefined();
      return (["loader", "action"] as const).filter((name) => mod[name]).map((name) => `${file} ${name}`);
    });
    expect(expected.length).toBeGreaterThan(GATED_LAYOUTS.length);
    const pinned = new Set(GATED.map(([file, name]) => `${file} ${name}`));
    expect(expected.filter((pair) => !pinned.has(pair))).toEqual([]);
  });

  it("the operator capability diff names work_system", () => {
    const off = {
      workSystemEnabled: false,
      vocabularyHubEnabled: false,
      publishPipelineEnabled: false,
      multiRepositoryEnabled: false,
      authoritiesEnabled: false,
      importsEnabled: false,
      mediaPipelineEnabled: false,
      digitizationEnabled: false,
      volunteersEnabled: false,
    };
    expect(diffCapabilities({ ...off }, { ...off, workSystemEnabled: true })).toEqual([{ capability: "work_system", from: false, to: true }]);
  });

  it("no source file names the crowdsourcing capability", () => {
    const hits = Object.entries(SOURCES)
      .filter(([, text]) => /["']crowdsourcing["']|crowdsourcingEnabled/.test(text))
      .map(([path]) => path);
    expect(hits).toEqual([]);
  });
});

describe("the volunteers switch", () => {
  const t = (over: { workSystemEnabled: boolean; volunteersEnabled: boolean }) => makeTenantContext(over);

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  function operatorContext(): RouterContextProvider {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: OPERATOR_TEST_USER_ID, tenantId: PLATFORM_TENANT_ID, isSuperAdmin: true, email: OPERATOR_TEST_EMAIL }));
    ctx.set(tenantContext, makeTenantContext({ id: PLATFORM_TENANT_ID, slug: "platform", name: "Platform", kind: "platform", descriptiveStandard: null }));
    (ctx as any).cloudflare = { env };
    return ctx;
  }
  const form = (url: string, payload: Record<string, string>) =>
    new Request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(payload).toString() });
  const tenantRow = (where: ReturnType<typeof eq>) => drizzle(env.DB, { schema }).select().from(schema.tenants).where(where).get();
  const lastAudit = async (tenantId: string) =>
    JSON.parse(
      (await env.DB.prepare("SELECT details FROM audit_log WHERE target_tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(tenantId).first<{ details: string }>())!.details,
    );
  const ALL_ON = { workSystemEnabled: "true", vocabularyHubEnabled: "true", publishPipelineEnabled: "true", multiRepositoryEnabled: "true", authoritiesEnabled: "true" };

  it("volunteers is on only with the work system", () => {
    expect(hasCapability(t({ workSystemEnabled: true, volunteersEnabled: true }), "volunteers")).toBe(true);
    expect(hasCapability(t({ workSystemEnabled: false, volunteersEnabled: true }), "volunteers")).toBe(false);
    expect(hasCapability(t({ workSystemEnabled: true, volunteersEnabled: false }), "volunteers")).toBe(false);
  });

  it("normalizeCapabilities turns volunteers off with the work system", () => {
    expect(normalizeCapabilities({ workSystemEnabled: false, volunteersEnabled: true })).toEqual({ workSystemEnabled: false, volunteersEnabled: false });
    expect(normalizeCapabilities({ workSystemEnabled: true, volunteersEnabled: true })).toEqual({ workSystemEnabled: true, volunteersEnabled: true });
  });

  it("the tenant form saves volunteers, and saving the work system off turns volunteers off with one audit row per change", async () => {
    const { action } = await import("../../app/routes/_operator.tenants.$slug");
    const post = (payload: Record<string, string>) =>
      action({ request: form("https://platform.fisqua.test/operator/tenants/neogranadina", { intent: "set_capability", ...payload }), context: operatorContext(), params: { slug: "neogranadina" } } as any);
    await post({ ...ALL_ON, volunteersEnabled: "true" });
    expect(await tenantRow(eq(schema.tenants.id, DEFAULT_TEST_TENANT_ID))).toMatchObject({ workSystemEnabled: true, volunteersEnabled: true });
    expect((await lastAudit(DEFAULT_TEST_TENANT_ID)).changes.map((c: { capability: string }) => c.capability)).toEqual(["volunteers"]);

    const { workSystemEnabled: _off, ...rest } = ALL_ON;
    await post({ ...rest, volunteersEnabled: "true" });
    expect(await tenantRow(eq(schema.tenants.id, DEFAULT_TEST_TENANT_ID))).toMatchObject({ workSystemEnabled: false, volunteersEnabled: false });
    expect((await lastAudit(DEFAULT_TEST_TENANT_ID)).changes).toEqual([
      { capability: "work_system", from: true, to: false },
      { capability: "volunteers", from: true, to: false },
    ]);
  });

  it("a new tenant can be created with volunteers only when the work system is chosen", async () => {
    const { action } = await import("../../app/routes/_operator.tenants.new");
    const create = (slug: string, payload: Record<string, string>) =>
      action({
        request: form("https://platform.fisqua.test/operator/tenants/new", { slug, name: `Archivo ${slug}`, descriptiveStandard: "isadg", bootstrapEmail: `boot-${slug}@example.test`, ...payload }),
        context: operatorContext(),
        params: {},
      } as any);
    await create("con-trabajo", { workSystemEnabled: "true", volunteersEnabled: "true" });
    await create("sin-trabajo", { volunteersEnabled: "true" });
    expect(await tenantRow(eq(schema.tenants.slug, "con-trabajo"))).toMatchObject({ workSystemEnabled: true, volunteersEnabled: true });
    expect(await tenantRow(eq(schema.tenants.slug, "sin-trabajo"))).toMatchObject({ workSystemEnabled: false, volunteersEnabled: false });
    const sin = await tenantRow(eq(schema.tenants.slug, "sin-trabajo"));
    expect((await lastAudit(sin!.id)).capabilities).toMatchObject({ work_system: false, volunteers: false });
  });
});

// @version v0.12.0
