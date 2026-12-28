/**
 * Tests — the addresses the pending decisions had
 *
 * This suite pins where `/admin/decisions` and the addresses under it
 * lead, as emails sent before the decisions were tasks still name them:
 * a question's address to the task with its id, a pair's to the pair's
 * task whichever record comes first (the withdrawn one when there is no
 * open or done one), and everything else, the queue's
 * own address included, to the Work board. A task of another workspace,
 * one of another kind and one whose page the person may not open are
 * treated as tasks that do not exist. Where the work system is off
 * there is no board, and every address leads Home. The app's route
 * table is matched as the router matches it, so the pages that stay
 * under `/admin/decisions` are not taken by the redirect.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { matchRoutes, RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { seedAnsweredPair, seedHeadingTask, seedPairTask } from "../helpers/waiting-tasks";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { loader } from "../../app/routes/_auth.admin.decisions.$";
import routes from "../../app/routes";

let admin: User;

async function goes(rest: string, search = "", workSystemEnabled = true, as: User = admin): Promise<string | null> {
  const c: any = new RouterContextProvider();
  c.set(userContext, as);
  c.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled, authoritiesEnabled: true, volunteersEnabled: true }));
  c.set(grantContext, null);
  c.cloudflare = { env };
  const res = (await loader({
    request: new Request(`http://neogranadina.fisqua.test/admin/decisions${rest ? `/${rest}` : ""}${search}`),
    context: c,
    params: { "*": rest },
  } as any)) as Response;
  expect(res.status).toBe(302);
  return res.headers.get("Location");
}

describe("the addresses of the pending decisions", () => {
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true });
    for (const id of ["e1", "e2"]) await createTestEntity({ id, entityCode: `ne-old${id}` });
    for (const id of ["l1", "l2"]) await createTestPlace({ id, placeCode: `nl-old${id}` });
  });

  it("leads someone who may not open the task where an address with no task leads", async () => {
    await seedHeadingTask({ id: "h-1", name: "Encabezado de prueba" });
    await seedPairTask({ id: "p-open", pair: ["e1", "e2"] });
    const person = async (standing: "cataloguer" | "volunteer") => makeUserContext({ id: (await createTestUser({ name: standing })).id, standing });
    for (const other of [await person("cataloguer"), await person("volunteer")]) {
      expect(await goes("p-open", "", true, other)).toBe("/tablero");
      expect(await goes("pair", "?type=entities&a=e1&b=e2", true, other)).toBe("/tablero");
    }
    expect(await goes("h-1", "", true, await person("volunteer"))).toBe("/tablero");
    const holder = await person("cataloguer");
    await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE id = 'p-open'").bind(holder.id, admin.id).run();
    expect(await goes("p-open", "", true, holder)).toBe("/tareas/p-open");
  });

  it("leads to no task of another kind, nor to a pair with a record of another workspace", async () => {
    await seedPairTask({ id: "p-2", pair: ["e1", "e2"] });
    await env.DB.prepare(
      "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_label, state, write_id, created_at, updated_at) SELECT 's-1', tenant_id, project_id, 'authorities.split', 'entity', 'e1', 'program', 'test-fixture', 'backlog', 'w-s-1', 1, 1 FROM tasks WHERE id = 'p-2'",
    ).run();
    expect(await goes("s-1")).toBe("/tablero");
    expect(await goes("p-2")).toBe("/tareas/p-2");
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = 'e2'").bind(OTHER).run();
    expect(await goes("p-2")).toBe("/tablero");
  });

  it("the queue's address leads to the board, and a question's to the task with its id", async () => {
    await seedHeadingTask({ id: "h-1", name: "Encabezado de prueba" });
    expect(await goes("")).toBe("/tablero");
    expect(await goes("h-1")).toBe("/tareas/h-1");
    expect(await goes("h-none")).toBe("/tablero");
  });

  it("leads to no task of another workspace", async () => {
    await seedHeadingTask({ id: "h-other", name: "Encabezado ajeno", tenantId: OTHER });
    await seedPairTask({ id: "p-other", pair: ["e1", "e2"], tenantId: OTHER });
    expect(await goes("h-other")).toBe("/tablero");
    expect(await goes("pair", "?type=entities&a=e1&b=e2")).toBe("/tablero");
  });

  it("a pair's address leads to its task, open or closed, whichever record comes first", async () => {
    await seedPairTask({ id: "p-open", pair: ["e1", "e2"] });
    await seedAnsweredPair({ id: "p-closed", pair: ["l1", "l2"], recordType: "place", result: { answer: "apart", note: "" }, by: admin.id });
    expect(await goes("pair", "?type=entities&a=e2&b=e1")).toBe("/tareas/p-open");
    expect(await goes("pair", "?type=places&a=l1&b=l2")).toBe("/tareas/p-closed");
    expect(await goes("pair", "?type=entities&a=l1&b=l2")).toBe("/tablero");
    expect(await goes("pair")).toBe("/tablero");
  });

  it("a pair's address leads to the withdrawn task the question became, when no open or done one stands", async () => {
    await seedPairTask({ id: "p-moved", pair: ["e1", "e2"] });
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 9 WHERE id = 'p-moved'").run();
    const address = "?type=entities&a=e2&b=e1";
    expect(await goes("pair", address)).toBe("/tareas/p-moved");
    await env.DB.prepare("DELETE FROM entities WHERE id = 'e2'").run();
    expect(await goes("pair", address)).toBe("/tareas/p-moved");
    const cataloguer = makeUserContext({ id: (await createTestUser({ name: "cataloguer" })).id, standing: "cataloguer" });
    expect(await goes("pair", address, true, cataloguer)).toBe("/tablero");
    await seedAnsweredPair({ id: "p-done", pair: ["e1", "e2"], result: { answer: "apart", note: "" }, by: admin.id });
    expect(await goes("pair", address)).toBe("/tareas/p-done");
  });

  it("leads Home where the work system is off", async () => {
    await seedHeadingTask({ id: "h-1", name: "Encabezado de prueba" });
    expect(await goes("", "", false)).toBe("/");
    expect(await goes("h-1", "", false)).toBe("/");
  });

  it("the pages that stay under the address are matched before the redirect", () => {
    type Entry = { id?: string; file: string; path?: string; index?: boolean; children?: Entry[] };
    const tree = (entries: Entry[]): any[] => entries.map((e) => (e.index ? { id: e.file, index: true } : { id: e.file, path: e.path, children: e.children ? tree(e.children) : undefined }));
    const fileAt = (path: string) => matchRoutes(tree(routes as Entry[]), path)?.at(-1)?.route.id;
    for (const page of ["duplicates", "vocabulary", "evidence"]) {
      expect(fileAt(`/admin/decisions/${page}`)).toBe(`routes/_auth.admin.decisions.${page}.tsx`);
    }
    for (const old of ["", "/pair", "/0f9c"]) {
      expect(fileAt(`/admin/decisions${old}`)).toBe("routes/_auth.admin.decisions.$.tsx");
    }
  });
});

// @version v0.12.0
