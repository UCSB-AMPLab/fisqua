/**
 * Tests — from the duplicates list to tasks
 *
 * This suite drives the Possible duplicates tab's loader and action
 * (`app/lib/duplicates-page.server.ts`) against workerd's D1. It pins
 * that:
 *
 *   - an admin's chosen pairs become possible-duplicate tasks in the
 *     workspace's standing project, made on demand, in the backlog or
 *     given to a member, and pairs of places the same way;
 *   - fifty pairs are filed in one request with no statement binding more
 *     than a hundred parameters, and a pair with an open task is skipped
 *     and named;
 *   - a skipped pair whose records are outside the workspace's scope is
 *     named only as not found, never by the other records' codes;
 *   - "Take it" files one task given to the person, even one who may not
 *     assign (a staff grant), and opens its page;
 *   - a card whose pair has an open task carries the task, and a card
 *     whose latest task was approved "can't tell yet" carries its note;
 *   - with the work system off, the list makes no tasks;
 *   - the card in its task form has a tick box, Take in place of Keep
 *     both and Merge, a task line in place of the actions, and the
 *     "can't tell yet" note.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as FED, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createGrantUser, createTestUser, storeAccess } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { pairKey } from "../../app/lib/authority-duplicates.server";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import resources from "../../app/locales";
import { DuplicatePairCard } from "../../app/components/admin/duplicate-pair-card";

const tenant = (work = true) => makeTenantContext({ id: T, name: "Neogranadina", workSystemEnabled: work, authoritiesEnabled: true });

/** A D1 that records how many parameters each statement binds, batched ones included. */
function countingD1() {
  const binds: number[] = [];
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") return (...values: unknown[]) => (binds.push(values.length), wrap(target.bind(...values)));
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const db = new Proxy(env.DB, {
    get(target, prop, receiver) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") return (stmts: D1PreparedStatement[]) => target.batch(stmts);
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, binds };
}

function ctxFor(user: User, opts: { work?: boolean; d1?: D1Database } = {}) {
  const c: any = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, tenant(opts.work ?? true));
  c.cloudflare = { env: opts.d1 ? { ...env, DB: opts.d1 } : env };
  return c;
}

async function load(user: User, search = "") {
  const { loader } = await import("../../app/routes/_auth.admin.decisions.duplicates");
  return (await loader({ request: new Request(`http://neogranadina.fisqua.test/admin/decisions/duplicates${search}`), context: ctxFor(user), params: {} } as any)) as any;
}

async function act(user: User, fields: Array<[string, string]>, opts: { work?: boolean; d1?: D1Database } = {}) {
  const { action } = await import("../../app/routes/_auth.admin.decisions.duplicates");
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  try {
    return (await action({ request: new Request("http://neogranadina.fisqua.test/admin/decisions/duplicates", { method: "POST", body }), context: ctxFor(user, opts), params: {} } as any)) as any;
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
}

async function store(a: string, b: string, weight = 1) {
  const [x, y] = a < b ? [a, b] : [b, a];
  await env.DB.prepare(
    "INSERT INTO duplicate_candidates (id_a, id_b, federation_id, tenant_id, facts, weight, computed_at) VALUES (?, ?, ?, ?, ?, ?, 1)",
  )
    .bind(x, y, FED, T, JSON.stringify({ warning: null, offices: [], associates: [], documents: [], dates: { a: null, b: null, overlap: false }, places: [], more: { associates: 0, documents: 0, places: 0 } }), weight)
    .run();
}

let seq = 0;
const person = async (name = "Juan Pérez") => (await createTestEntity({ displayName: name, sortName: name, entityCode: `ne-dt${String(++seq).padStart(4, "0")}` })).id;
const tasksOf = async () => (await env.DB.prepare("SELECT kind, subject_type, subject_id, state, assignee_id, project_id FROM tasks ORDER BY created_at").all<Record<string, string>>()).results;
const standingId = async () => (await env.DB.prepare("SELECT id FROM projects WHERE json_extract(settings, '$.standing') = 'authorities'").first<{ id: string }>())?.id ?? null;

describe("possible duplicates become tasks from the list", () => {
  let admin: User;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    admin = await storeAccess(makeUserContext({ id: (await createTestUser({ name: "admin" })).id, isAuthoritiesAdmin: true, standing: "cataloguer" }));
  });

  it("files the chosen pairs into the standing project, made on demand", async () => {
    const [a, b, c, d] = [await person(), await person(), await person("Ana Gómez"), await person("Ana Gomez")];
    const out = await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ["pair", pairKey(a, b)], ["pair", pairKey(c, d)]]);
    expect(out).toMatchObject({ ok: true, filed: 2, skipped: [] });
    const project = await standingId();
    expect(project).not.toBeNull();
    expect(await tasksOf()).toEqual([
      expect.objectContaining({ kind: "authorities.duplicate-pair", subject_type: "entity-pair", state: "backlog", project_id: project }),
      expect.objectContaining({ kind: "authorities.duplicate-pair", subject_type: "entity-pair", state: "backlog", project_id: project }),
    ]);
  });

  it("gives the tasks to a member of the project chosen, and files place pairs the same way", async () => {
    const cat = (await storeAccess(makeUserContext({ id: (await createTestUser({ name: "cat" })).id, standing: "cataloguer" }))).id;
    const [p, q] = [(await createTestPlace({ placeCode: "nl-dt0001", label: "Tunja", displayName: "Tunja" })).id, (await createTestPlace({ placeCode: "nl-dt0002", label: "Tunja", displayName: "Tunja" })).id];
    await act(admin, [["_action", "makeTasks"], ["recordKind", "places"], ["pair", pairKey(p, q)]]);
    const project = (await standingId())!;
    await seedMember(project, cat, "member", "cataloguer");
    const [a, b] = [await person(), await person()];
    const out = await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ["projectId", project], ["assigneeId", cat], ["pair", pairKey(a, b)]]);
    expect(out).toMatchObject({ ok: true, filed: 1 });
    const rows = await tasksOf();
    expect(rows[0]).toMatchObject({ subject_type: "place-pair", state: "backlog" });
    expect(rows[1]).toMatchObject({ subject_type: "entity-pair", state: "assigned", assignee_id: cat });
  });

  it("files fifty pairs binding no statement over a hundred parameters, and names a pair skipped", async () => {
    const keys: string[] = [];
    for (let i = 0; i < 50; i++) keys.push(pairKey(await person(), await person()));
    const first = await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ["pair", keys[7]]]);
    expect(first).toMatchObject({ ok: true, filed: 1 });
    const d1 = countingD1();
    const out = await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ...keys.map((k): [string, string] => ["pair", k])], { d1: d1.db });
    expect(out.filed).toBe(49);
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0]).toMatch(/^ne-dt\d{4} · ne-dt\d{4}$/);
    expect(Math.max(...d1.binds)).toBeLessThanOrEqual(100);
    expect((await tasksOf()).length).toBe(50);
  });

  it("names a skipped pair outside the workspace's scope only as not found", async () => {
    const { SECOND_TEST_FEDERATION_ID } = await import("../helpers/db");
    await env.DB.prepare("INSERT OR IGNORE INTO federations (id, slug, name, status, created_at, updated_at) VALUES (?, 'far', 'Far', 'active', 1, 1)").bind(SECOND_TEST_FEDERATION_ID).run().catch(() => undefined);
    const far = (await createTestEntity({ entityCode: "zz-secret1", displayName: "Secret", federationId: SECOND_TEST_FEDERATION_ID })).id;
    const mine = await person();
    const out = await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ["pair", pairKey(mine, far)]]);
    expect(out).toMatchObject({ ok: true, filed: 0 });
    expect(out.skipped).toEqual([null]);
    expect(JSON.stringify(out)).not.toContain("zz-secret1");
    expect(JSON.stringify(out)).not.toContain(far);
  });

  it("files one task given to the person on Take it, even under a staff grant, and opens it", async () => {
    const [a, b] = [await person(), await person()];
    const staff: User = { ...(await createGrantUser("staff")), standing: "cataloguer" };
    const res = await act(staff, [["_action", "takeIt"], ["recordKind", "entities"], ["pair", pairKey(a, b)]]);
    expect(res).toBeInstanceOf(Response);
    const [t] = await tasksOf();
    expect(t).toMatchObject({ subject_id: pairKey(a, b), state: "assigned", assignee_id: staff.id, project_id: await standingId() });
    const id = (await env.DB.prepare("SELECT id FROM tasks").first<{ id: string }>())!.id;
    expect((res as Response).headers.get("Location")).toBe(`/tareas/${id}`);
  });

  it("shows a card's open task, and the note of an approved 'can't tell yet'", async () => {
    const [a, b, c, d] = [await person(), await person(), await person("Ana Gómez"), await person("Ana Gomez")];
    await store(a, b, 9);
    await store(c, d, 5);
    await act(admin, [["_action", "takeIt"], ["recordKind", "entities"], ["pair", pairKey(a, b)]]);
    await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ["pair", pairKey(c, d)]]);
    // The second task is answered "can't tell yet" and approved.
    await env.DB.prepare("UPDATE tasks SET state = 'done', assignee_id = ?, assigned_by = ?, assigned_at = 1, review_required = 1, review_outcome = 'approved', closed_at = 2, result = ? WHERE subject_id = ?")
      .bind(admin.id, admin.id, JSON.stringify({ answer: "unsure", note: "A will of 1612 would settle it" }), pairKey(c, d))
      .run();
    const data = await load(admin);
    expect(data.tasks).toMatchObject({ enabled: true, mayMake: true });
    const ab = data.pairs.find((p: any) => p.key === pairKey(a, b));
    const cd = data.pairs.find((p: any) => p.key === pairKey(c, d));
    expect(ab.task).toMatchObject({ state: "assigned" });
    expect(ab.task.id).toBeTruthy();
    expect(cd.task).toBeUndefined();
    expect(cd.unsureNote).toBe("A will of 1612 would settle it");
  });

  it("makes no tasks with the work system off", async () => {
    const [a, b] = [await person(), await person()];
    const res = await act(admin, [["_action", "makeTasks"], ["recordKind", "entities"], ["pair", pairKey(a, b)]], { work: false });
    expect(res).toMatchObject({ ok: false });
    expect(await tasksOf()).toEqual([]);
  });
});

describe("the duplicates card as the task flow shows it", () => {
  async function render(node: React.ReactElement) {
    const inst = i18next.createInstance();
    await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
    const Stub = createRoutesStub([{ path: "/", Component: () => node }]);
    return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/"] })));
  }
  const pane = { code: "ne-aaaa01", typeLabel: "Person", provenance: "No provenance recorded.", descriptionCount: 3, to: "/admin/entities/x" };
  const base = { object: "Diego Holguín", contextLine: "Two records answer to this name", left: pane, right: { ...pane, code: "ne-bbbb01" }, question: "Are these the same person?" };

  it("offers a tick box and Take in place of Keep both and Merge, with the can't-tell note", async () => {
    const html = await render(
      React.createElement(DuplicatePairCard, {
        ...base,
        selection: { checked: true, label: "Diego Holguín", onChange: () => {} },
        onTakeIt: () => {},
        takeItLabel: "Take",
        note: "Can't tell yet — A will of 1612 would settle it",
      }),
    );
    expect(html).toContain('type="checkbox"');
    expect(html).toContain(">Take<");
    expect(html).toContain("A will of 1612 would settle it");
    expect(html).not.toContain("Keep both");
    expect(html).not.toContain("Merge into one record");
  });

  it("shows a task line in place of the actions", async () => {
    const html = await render(React.createElement(DuplicatePairCard, { ...base, taskLine: React.createElement("a", { href: "/tareas/t-1" }, "Open the task") }));
    expect(html).toContain('href="/tareas/t-1"');
    expect(html).not.toContain("Keep both");
  });
});

// @version v0.12.0
