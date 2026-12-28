/**
 * Tests — migration 0150 under D1
 *
 * This suite runs migration 0150, which turns volume and entry
 * assignments into segmentation and description tasks and narrows the
 * two status sets, under workerd's D1. It rebuilds `volumes` and
 * `entries` as production has them (no CHECK on either status column,
 * so the removed statuses can be written), puts volumes and entries in
 * place in every status, across two workspaces, with assignees,
 * reviewers, a reviewer equal to the assignee, a reviewer with no
 * assignee and assignment activity rows, runs the file, and pins that:
 *
 *   - each assignment becomes one task in the
 *     state its status maps to, filed by `Fisqua (migration)` in the
 *     subject's workspace and the volume's project, assigned by the
 *     person of the latest assignment activity row or else the
 *     assignee;
 *   - approved and promoted work files a done task, approved, closed
 *     when its subject last changed, so its people keep their credit;
 *   - a reviewer equal to the assignee is dropped, and a reviewer with
 *     no assignee files no task;
 *   - a sent-back task carries the volume's review comment, or "Sent
 *     back before tasks", as its send-back note; a task in review keeps
 *     its subject's `updated_at`;
 *   - each task covers its records as its kind does and has the events
 *     its state implies;
 *   - no volume or entry is left in a removed status, and no assignment
 *     is left without its task;
 *   - the staging table is gone and the task tables end word for word
 *     as the mirror in `tests/helpers/db.ts` creates them.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { runMigrationFile } from "../helpers/migration-file";

const T1 = DEFAULT_TEST_TENANT_ID;
const T2 = SECOND_TEST_TENANT_ID;
const TASK_TABLES = ["tasks", "task_records", "task_events"] as const;
const OLD = 1_000;

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const norm = (s: string) => s.replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").replace(/"(\w+)"/g, "$1").replace(/IF NOT EXISTS /g, "").trim();
const tableSql = async (t: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<{ sql: string }>())?.sql ?? null;
const dependents = async (t: string) =>
  (
    await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name")
      .bind(t)
      .all<{ name: string; sql: string }>()
  ).results;
type TaskRow = Record<string, unknown> & { id: string };
const taskOn = async (subjectId: string) =>
  (await env.DB.prepare("SELECT * FROM tasks WHERE subject_id = ?").bind(subjectId).all<TaskRow>()).results;
const eventsOf = async (taskId: string) =>
  (
    await env.DB.prepare("SELECT event, actor_user_id, actor_label, named_user_id, from_state, to_state, note FROM task_events WHERE task_id = ? ORDER BY rowid")
      .bind(taskId)
      .all<Record<string, unknown>>()
  ).results;
const recordsOf = async (taskId: string) =>
  (await env.DB.prepare("SELECT record_type, record_id, access FROM task_records WHERE task_id = ? ORDER BY record_type").bind(taskId).all()).results;
const volumeStatus = async (id: string) => (await env.DB.prepare("SELECT status FROM volumes WHERE id = ?").bind(id).first<{ status: string }>())!.status;
const entryStatus = async (id: string) =>
  (await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(id).first<{ s: string | null }>())!.s;

describe("migration 0150 under D1", () => {
  const mirror = {} as Record<string, { sql: string; dependents: { name: string; sql: string }[] }>;
  const u = { cat: "u-cat", rev: "u-rev", lead: "u-lead", cat2: "u-cat2" };
  const P1 = "p-1";
  const P2 = "p-2";

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    for (const t of TASK_TABLES) mirror[t] = { sql: norm((await tableSql(t))!), dependents: (await dependents(t)).map((d) => ({ ...d, sql: norm(d.sql) })) };

    // `volumes` and `entries` as production has them: no CHECK on the
    // status columns, which the mirror carries.
    for (const [t, check] of [
      ["volumes", "CHECK(status IN ('unstarted', 'in_progress', 'segmented', 'approved'))"],
      ["entries", "CHECK(description_status IN ('unassigned', 'in_progress', 'described', 'approved', 'promoted'))"],
    ] as const) {
      const sql = (await tableSql(t))!;
      if (!sql.includes(check)) throw new Error(`The ${t} mirror does not carry ${check}`);
      const deps = await dependents(t);
      await run(`DROP TABLE ${t}`);
      await run(sql.replace(check, ""));
      for (const d of deps) await run(d.sql);
    }

    const user = (id: string, tenantId: string) =>
      run("INSERT INTO users (id, tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)", id, tenantId, `${id}@example.test`, id);
    await user(u.cat, T1);
    await user(u.rev, T1);
    await user(u.lead, T1);
    await user(u.cat2, T2);
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'P1', ?, 1, 1)", P1, T1, u.lead);
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'P2', ?, 1, 1)", P2, T2, u.cat2);

    const volume = (id: string, status: string, to: string | null, reviewer: string | null, opts: { tenantId?: string; projectId?: string; comment?: string } = {}) =>
      run(
        "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, status, assigned_to, assigned_reviewer, review_comment, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?)",
        id, opts.tenantId ?? T1, opts.projectId ?? P1, id, `ref-${id}`, `https://example.test/${id}`, status, to, reviewer, opts.comment ?? null, OLD,
      );
    await volume("vU", "unstarted", u.cat, null);
    await volume("vI", "in_progress", u.cat, null);
    await volume("vS", "segmented", u.cat, u.rev);
    await volume("vR", "reviewed", u.cat, u.rev);
    await volume("vB", "sent_back", u.cat, u.rev, { comment: "Faltan folios" });
    await volume("vB2", "sent_back", u.cat, null);
    await volume("vA", "approved", u.cat, u.rev);
    await volume("vSame", "segmented", u.cat, u.cat);
    await volume("vRevOnly", "segmented", null, u.rev);
    await volume("vNone", "unstarted", null, null);
    await volume("v2", "in_progress", u.cat2, null, { tenantId: T2, projectId: P2 });

    const entry = (id: string, status: string | null, describer: string | null, reviewer: string | null) =>
      run(
        "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, description_status, assigned_describer, assigned_description_reviewer, created_at, updated_at) VALUES (?, ?, 'vA', 0, 1, ?, ?, ?, 1, ?)",
        id, T1, status, describer, reviewer, OLD,
      );
    await entry("eA", "assigned", u.cat, null);
    await entry("eI", "in_progress", u.cat, null);
    await entry("eD", "described", u.cat, u.rev);
    await entry("eR", "reviewed", u.cat, u.rev);
    await entry("eB", "sent_back", u.cat, u.rev);
    await entry("eAp", "approved", u.cat, u.rev);
    await entry("eP", "promoted", u.cat, null);
    await entry("eRevOnly", "described", null, u.rev);
    await entry("eNull", null, null, null);

    // Who assigned: the latest assignment row names the lead.
    const activity = (event: string, volumeId: string, userId: string, at: number, detail: Record<string, unknown>) =>
      run(
        "INSERT INTO activity_log (id, tenant_id, user_id, project_id, volume_id, event, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        crypto.randomUUID(), T1, userId, P1, volumeId, event, JSON.stringify(detail), at,
      );
    await activity("assignment_changed", "vI", u.rev, 1, { cataloguerId: u.cat });
    await activity("assignment_changed", "vI", u.lead, 2, { cataloguerId: u.cat });
    await activity("description_assignment_changed", "vA", u.lead, 3, { entryId: "eI" });

    await runMigrationFile("0150_cataloguing_tasks.sql");
  });

  it("files one task per assignment, in the state its status maps to", async () => {
    const expected: Record<string, string> = {
      vU: "assigned",
      vI: "in_progress",
      vS: "in_review",
      vR: "in_review",
      vB: "sent_back",
      vB2: "sent_back",
      vSame: "in_review",
      v2: "in_progress",
      eA: "assigned",
      eI: "in_progress",
      eD: "in_review",
      eR: "in_review",
      eB: "sent_back",
      vA: "done",
      eAp: "done",
      eP: "done",
    };
    for (const [subject, state] of Object.entries(expected)) {
      const tasks = await taskOn(subject);
      expect(tasks.map((t) => t.state), subject).toEqual([state]);
    }
    // A reviewer with no assignee files no task: no such rows are known
    // in production, and a lead moves such a volume by a direct move.
    for (const none of ["vRevOnly", "vNone", "eRevOnly", "eNull"]) expect(await taskOn(none), none).toEqual([]);
  });

  it("files them as Fisqua, in the subject's workspace and the volume's project, assigned by the latest assigner", async () => {
    const [vI] = await taskOn("vI");
    expect(vI).toMatchObject({
      tenant_id: T1,
      project_id: P1,
      kind: "cataloguing.segmentation",
      subject_type: "volume",
      origin_kind: "program",
      origin_user_id: null,
      origin_label: "Fisqua (migration)",
      assignee_id: u.cat,
      assigned_by: u.lead,
      closed_at: null,
    });
    expect((await taskOn("vU"))[0].assigned_by).toBe(u.cat);
    expect((await taskOn("eI"))[0]).toMatchObject({ kind: "cataloguing.description", subject_type: "entry", project_id: P1, assigned_by: u.lead });
    expect((await taskOn("eA"))[0].assigned_by).toBe(u.cat);
    expect((await taskOn("v2"))[0]).toMatchObject({ tenant_id: T2, project_id: P2, assignee_id: u.cat2 });
  });

  it("names the reviewer, drops one equal to the assignee, and marks review", async () => {
    expect((await taskOn("vS"))[0]).toMatchObject({ reviewer_id: u.rev, review_required: 1, review_outcome: null, updated_at: OLD });
    expect((await taskOn("vSame"))[0]).toMatchObject({ reviewer_id: null, review_required: 1 });
    expect((await taskOn("vB"))[0]).toMatchObject({ reviewer_id: u.rev, review_required: 1, review_outcome: "sent_back" });
    expect((await taskOn("vU"))[0]).toMatchObject({ reviewer_id: null, review_required: null });
  });

  it("files approved and promoted work as done, reviewed and approved, closed when the subject last changed", async () => {
    expect((await taskOn("vA"))[0]).toMatchObject({ state: "done", assignee_id: u.cat, reviewer_id: u.rev, review_required: 1, review_outcome: "approved", closed_at: OLD, updated_at: OLD });
    expect((await taskOn("eP"))[0]).toMatchObject({ state: "done", assignee_id: u.cat, reviewer_id: null, review_outcome: "approved", closed_at: OLD });
    const events = await eventsOf((await taskOn("eAp"))[0].id);
    expect(events.map((e) => [e.event, e.from_state, e.to_state])).toEqual([
      ["filed", null, "backlog"],
      ["assigned", "backlog", "assigned"],
      ["submitted", "assigned", "in_review"],
      ["approved", "in_review", "done"],
    ]);
    expect(await volumeStatus("vA")).toBe("approved");
    expect(await entryStatus("eP")).toBe("promoted");
  });

  it("writes the covered records as each kind covers them", async () => {
    expect(await recordsOf((await taskOn("vS"))[0].id)).toEqual([{ record_type: "volume", record_id: "vS", access: "work" }]);
    expect(await recordsOf((await taskOn("eD"))[0].id)).toEqual([
      { record_type: "entry", record_id: "eD", access: "work" },
      { record_type: "volume", record_id: "vA", access: "read" },
    ]);
  });

  it("writes the events each state implies, with the send-back's note", async () => {
    const label = { actor_user_id: null, actor_label: "Fisqua (migration)" };
    const [vB] = await taskOn("vB");
    expect(await eventsOf(vB.id)).toEqual([
      { event: "filed", ...label, named_user_id: null, from_state: null, to_state: "backlog", note: null },
      { event: "assigned", ...label, named_user_id: u.cat, from_state: "backlog", to_state: "assigned", note: null },
      { event: "reviewer_set", ...label, named_user_id: u.rev, from_state: "assigned", to_state: "assigned", note: null },
      { event: "submitted", ...label, named_user_id: null, from_state: "assigned", to_state: "in_review", note: null },
      { event: "sent_back", ...label, named_user_id: null, from_state: "in_review", to_state: "sent_back", note: "Faltan folios" },
    ]);
    expect((await eventsOf((await taskOn("vB2"))[0].id)).at(-1)).toMatchObject({ event: "sent_back", note: "Sent back before tasks" });
    expect((await eventsOf((await taskOn("eB"))[0].id)).at(-1)).toMatchObject({ event: "sent_back", note: "Sent back before tasks" });
    expect((await eventsOf((await taskOn("vI"))[0].id)).map((e) => e.event)).toEqual(["filed", "assigned", "started"]);
    expect((await eventsOf((await taskOn("vU"))[0].id)).map((e) => e.event)).toEqual(["filed", "assigned"]);
  });

  it("narrows the statuses and leaves none in a removed one", async () => {
    expect(await volumeStatus("vR")).toBe("segmented");
    expect(await volumeStatus("vB")).toBe("in_progress");
    expect(await volumeStatus("vS")).toBe("segmented");
    expect(await entryStatus("eA")).toBe("unassigned");
    expect(await entryStatus("eR")).toBe("described");
    expect(await entryStatus("eB")).toBe("in_progress");
    expect(await entryStatus("eNull")).toBeNull();
    const removedVolumes = await env.DB.prepare("SELECT COUNT(*) AS n FROM volumes WHERE status NOT IN ('unstarted', 'in_progress', 'segmented', 'approved')").first<{ n: number }>();
    const removedEntries = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM entries WHERE description_status IS NOT NULL AND description_status NOT IN ('unassigned', 'in_progress', 'described', 'approved', 'promoted')",
    ).first<{ n: number }>();
    expect([removedVolumes!.n, removedEntries!.n]).toEqual([0, 0]);
  });

  it("leaves no assignment without its task", async () => {
    const orphans = await env.DB.prepare(
      `SELECT v.id FROM volumes v WHERE v.assigned_to IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.subject_id = v.id AND t.kind = 'cataloguing.segmentation')
       UNION ALL
       SELECT e.id FROM entries e WHERE e.assigned_describer IS NOT NULL AND e.description_status IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.subject_id = e.id AND t.kind = 'cataloguing.description')`,
    ).all();
    expect(orphans.results).toEqual([]);
  });

  it("drops the staging table and leaves the task tables as the mirror has them", async () => {
    expect(await tableSql("migration_0150_tasks")).toBeNull();
    for (const t of TASK_TABLES) {
      expect(norm((await tableSql(t))!), t).toBe(mirror[t].sql);
      expect((await dependents(t)).map((d) => ({ ...d, sql: norm(d.sql) })), t).toEqual(mirror[t].dependents);
    }
  });
});

// @version v0.12.0
