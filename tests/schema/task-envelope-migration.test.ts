/**
 * Tests — migration 0140 under D1
 *
 * This suite runs migration 0140, the task envelope, under workerd's D1,
 * the engine production uses. It rebuilds `tenants`, `changelog` and the
 * three task tables as the test mirror had them before 0140 (`tenants`
 * without `volunteers_enabled`, `changelog` without `task_id` and
 * `reviewed_by`, no task tables), puts a tenant and a journal row in
 * place with 0063's triggers, runs the file, and pins that:
 *
 *   - the file runs, writes no row, and, with the triggers of migrations
 *     0145 and 0166 after it, leaves every table, index and trigger it touches word for
 *     word as the mirror in `tests/helpers/db.ts` creates it, so the
 *     mirror the other suites use cannot drift from the file;
 *   - a workspace cannot have volunteers without the work system;
 *   - the CHECKs on `tasks` refuse every combination they name, and the
 *     foreign keys refuse a task naming a project, tenant, user or volume
 *     description that does not exist;
 *   - tasks, task records and task events cannot be deleted, task events
 *     and task records cannot be changed, a closed task cannot be changed,
 *     and an open task keeps its kind, subject and origin;
 *   - `changelog.task_id` takes any id, and `changelog.reviewed_by` takes
 *     a user, refuses an unknown one, and keeps a reviewer from being
 *     deleted.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { runMigrationFile } from "../helpers/migration-file";

const TASK_TABLES = ["tasks", "task_records", "task_events"] as const;
const COMPARED = ["tenants", "changelog", ...TASK_TABLES] as const;
const CHANGELOG_COLUMNS = ", task_id TEXT, reviewed_by TEXT REFERENCES users(id)";
const CITED_COLUMN = ", cited_task_id TEXT";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const tableSql = async (t: string) =>
  norm((await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<{ sql: string }>())!.sql);
const dependents = async (t: string) =>
  (
    await env.DB.prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name",
    )
      .bind(t)
      .all<{ type: string; name: string; sql: string }>()
  ).results.map((d) => ({ ...d, sql: norm(d.sql) }));
const rows = async (t: string) => (await env.DB.prepare(`SELECT * FROM ${t} ORDER BY id`).all()).results;
const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;

type TaskValues = Record<string, string | number | null>;

describe("migration 0140 under D1", () => {
  const mirror = {} as Record<string, { sql: string; dependents: Awaited<ReturnType<typeof dependents>> }>;
  const before = {} as Record<"tenants" | "changelog", Record<string, unknown>[]>;
  let doer: string;
  let reviewer: string;
  let projectId: string;
  let volumeDescId: string;

  const base = (): TaskValues => ({
    id: crypto.randomUUID(),
    tenant_id: DEFAULT_TEST_TENANT_ID,
    project_id: projectId,
    kind: "records.fixture-note",
    subject_type: "description",
    subject_id: "d-1",
    origin_kind: "person",
    origin_user_id: doer,
    state: "backlog",
    write_id: "w-1",
    created_at: 1,
    updated_at: 1,
  });
  const assigned = (): TaskValues => ({ ...base(), state: "assigned", assignee_id: doer, assigned_by: doer, assigned_at: 1 });
  const insertTask = (values: TaskValues) => {
    const keys = Object.keys(values);
    return run(`INSERT INTO tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => values[k]));
  };

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    doer = (await createTestUser({ email: "doer-0140@example.test" })).id;
    reviewer = (await createTestUser({ email: "reviewer-0140@example.test" })).id;
    for (const t of COMPARED) mirror[t] = { sql: await tableSql(t), dependents: await dependents(t) };

    // The task tables, as before 0140: none.
    for (const t of [...TASK_TABLES].reverse()) await run(`DROP TABLE ${t}`);
    // changelog as the mirror had it before 0140, with its indexes and triggers.
    // The mirror also carries 0151's cited task column, last; it is added
    // back after 0140 runs, as 0151 adds it.
    if (!mirror.changelog.sql.endsWith(`${CHANGELOG_COLUMNS}${CITED_COLUMN})`)) throw new Error("The changelog mirror does not end with the task columns");
    await run("DROP TABLE changelog");
    await run(mirror.changelog.sql.replace(`${CHANGELOG_COLUMNS}${CITED_COLUMN}`, ""));
    for (const d of mirror.changelog.dependents) if (!["changelog_task_idx", "changelog_cited_task_idx", "changelog_no_replace"].includes(d.name)) await run(d.sql);
    // tenants as before 0140: the last column, volunteers_enabled, dropped.
    await run("ALTER TABLE tenants DROP COLUMN volunteers_enabled");

    await run("INSERT INTO changelog (id, record_id, record_type, user_id, note, diff, kind, created_at) VALUES ('c-0140', 'd-1', 'description', ?, 'A note', '{}', 'update', 1)", doer);
    before.tenants = await rows("tenants");
    before.changelog = await rows("changelog");
    await runMigrationFile("0140_task_envelope.sql");
    // 0145's triggers on changelog and the task tables follow 0140's in
    // the mirror; the file adds them again.
    await runMigrationFile("0145_append_only_no_replace.sql");
    // 0166 writes the closed task trigger again.
    await runMigrationFile("0166_closed_tasks_release_volume.sql");
    // 0174 adds a query's description to the records of a task.
    await runMigrationFile("0174_task_record_description.sql");
    await run("ALTER TABLE changelog ADD COLUMN cited_task_id TEXT");
    await run("CREATE INDEX changelog_cited_task_idx ON changelog(cited_task_id)");

    await createTestRepository({ id: "repo-test" });
    volumeDescId = (await createTestDescription({ repositoryId: "repo-test" })).id;
    projectId = crypto.randomUUID();
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Project', ?, 1, 1)", projectId, DEFAULT_TEST_TENANT_ID, doer);
  });

  it("runs on the tables as the mirror had them before 0140 and writes no row", async () => {
    expect(await rows("changelog")).toEqual(before.changelog.map((r) => ({ ...r, task_id: null, reviewed_by: null, cited_task_id: null })));
    expect(await rows("tenants")).toEqual(before.tenants.map((r) => ({ ...r, volunteers_enabled: 0 })));
    for (const t of TASK_TABLES) expect(await count(t)).toBe(0);
  });

  it("leaves every table, index and trigger as the mirror in tests/helpers/db.ts creates it", async () => {
    for (const t of COMPARED) {
      expect(await tableSql(t)).toBe(mirror[t].sql);
      expect(await dependents(t)).toEqual(mirror[t].dependents);
    }
    expect((await dependents("changelog")).map((d) => d.name)).toContain("changelog_task_idx");
  });

  it("refuses volunteers on a workspace without the work system", async () => {
    await expect(run("UPDATE tenants SET volunteers_enabled = 1, crowdsourcing_enabled = 0 WHERE id = ?", DEFAULT_TEST_TENANT_ID)).rejects.toThrow(/CHECK/);
    await run("UPDATE tenants SET volunteers_enabled = 1, crowdsourcing_enabled = 1 WHERE id = ?", DEFAULT_TEST_TENANT_ID);
    await run("UPDATE tenants SET volunteers_enabled = 0, crowdsourcing_enabled = 0 WHERE id = ?", DEFAULT_TEST_TENANT_ID);
  });

  it("takes a valid task, and refuses a task the CHECKs rule out", async () => {
    await insertTask(base());
    await insertTask(assigned());
    await insertTask({ ...base(), origin_kind: "program", origin_user_id: null, origin_label: "Fisqua (bot)" });
    const BAD_TASKS: Record<string, TaskValues> = {
      "assigned with no assignee": { ...base(), state: "assigned" },
      "backlog with an assignee": { ...assigned(), state: "backlog" },
      "an assignee with no assigner": { ...assigned(), assigned_by: null },
      "a reviewer who is the assignee": { ...assigned(), reviewer_id: doer },
      "a reviewer and a pool": { ...assigned(), reviewer_id: reviewer, reviewer_pool: "federation_stewards" },
      "an unknown pool": { ...assigned(), reviewer_pool: "stewards" },
      "a pool on a task that does not need a steward": { ...assigned(), reviewer_pool: "federation_stewards" },
      "steward_required neither 0 nor 1": { ...base(), steward_required: 2 },
      "in_review without review_required = 1": { ...assigned(), state: "in_review", review_required: 0 },
      "in_review with review_required NULL": { ...assigned(), state: "in_review" },
      "done with review_required = 1 and no outcome": { ...assigned(), state: "done", review_required: 1, closed_at: 2 },
      "done with review_required NULL": { ...assigned(), state: "done", closed_at: 2 },
      "done with no closed_at": { ...assigned(), state: "done", review_required: 0 },
      "sent_back with outcome approved": { ...assigned(), state: "sent_back", review_outcome: "approved" },
      "sent_back with no outcome": { ...assigned(), state: "sent_back" },
      "done with review_required = 1 and outcome sent_back": { ...assigned(), state: "done", review_required: 1, review_outcome: "sent_back", closed_at: 2 },
      "a program origin without a label": { ...base(), origin_kind: "program", origin_user_id: null },
      "a person origin with a label": { ...base(), origin_label: "Fisqua (bot)" },
      "a person origin without a user": { ...base(), origin_user_id: null },
      "a thread origin without origin_ref": { ...base(), origin_kind: "thread" },
      "a member proposal without origin_ref": { ...base(), origin_kind: "member_proposal" },
      "origin_kind send_back": { ...base(), origin_kind: "send_back" },
      "closed_at on an open task": { ...base(), closed_at: 2 },
      "a kind without a module prefix": { ...base(), kind: "segmentation" },
      "an unknown state": { ...base(), state: "open" },
      "a result that is not JSON": { ...base(), result: "{not json" },
    };
    for (const [why, bad] of Object.entries(BAD_TASKS)) {
      await expect(insertTask(bad), why).rejects.toThrow(/CHECK/);
    }
  });

  it("refuses a task whose project, tenant, user or volume description does not exist", async () => {
    await insertTask({ ...base(), volume_description_id: volumeDescId });
    for (const bad of [
      { ...base(), project_id: "no-such-project" },
      { ...base(), tenant_id: "no-such-tenant" },
      { ...base(), origin_user_id: "no-such-user" },
      { ...assigned(), assignee_id: "no-such-user" },
      { ...assigned(), reviewer_id: "no-such-user" },
      { ...base(), volume_description_id: "no-such-description" },
    ]) {
      await expect(insertTask(bad)).rejects.toThrow(/FOREIGN KEY/);
    }
  });

  it("keeps tasks, task records and task events", async () => {
    const task = base();
    await insertTask(task);
    await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'description', 'd-1', 'work')", task.id);
    await run("INSERT INTO task_events (id, task_id, event, actor_user_id, to_state, created_at) VALUES (?, ?, 'filed', ?, 'backlog', 1)", crypto.randomUUID(), task.id, doer);
    await expect(run("DELETE FROM tasks")).rejects.toThrow(/tasks are kept/);
    await expect(run("DELETE FROM task_events")).rejects.toThrow(/task_events is immutable/);
    await expect(run("UPDATE task_events SET note = 'x'")).rejects.toThrow(/task_events is append-only/);
    await expect(run("DELETE FROM task_records")).rejects.toThrow(/task_records is immutable/);
    await expect(run("UPDATE task_records SET access = 'read'")).rejects.toThrow(/task_records is append-only/);
  });

  it("refuses a task event the CHECKs rule out", async () => {
    const task = base();
    await insertTask(task);
    const event = (over: Record<string, string | null>) =>
      run(
        "INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, to_state, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
        crypto.randomUUID(),
        task.id,
        over.event ?? "filed",
        over.actor_user_id === undefined ? doer : over.actor_user_id,
        over.actor_label ?? null,
        "backlog",
        over.note ?? null,
      );
    await event({ actor_user_id: null, actor_label: "Fisqua (bot)" });
    await expect(event({ actor_user_id: null })).rejects.toThrow(/CHECK/);
    await expect(event({ actor_label: "Fisqua (bot)" })).rejects.toThrow(/CHECK/);
    for (const e of ["sent_back", "edited", "withdrawn"]) await expect(event({ event: e })).rejects.toThrow(/CHECK/);
    await expect(event({ event: "commented" })).rejects.toThrow(/CHECK/);
  });

  it("refuses any change to a closed task, and a change of kind, subject or origin on an open one", async () => {
    await insertTask({ ...assigned(), id: "done-1", state: "done", review_required: 0, closed_at: 2 });
    await insertTask({ ...base(), id: "open-1" });
    await expect(run("UPDATE tasks SET project_id = project_id WHERE id = 'done-1'")).rejects.toThrow(/closed task is final/);
    await expect(run("UPDATE tasks SET subject_id = 'other' WHERE id = 'open-1'")).rejects.toThrow(/keeps its kind/);
    await expect(run("UPDATE tasks SET kind = 'records.other' WHERE id = 'open-1'")).rejects.toThrow(/keeps its kind/);
    await expect(run("UPDATE tasks SET origin_user_id = ? WHERE id = 'open-1'", reviewer)).rejects.toThrow(/keeps its kind/);
    await run("UPDATE tasks SET write_id = 'w-2' WHERE id = 'open-1'");
  });

  it("a changelog row takes a task_id with no task behind it", async () => {
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, created_at, task_id) VALUES ('c-2', 'd-1', 'description', ?, '{}', 'update', 2, 'no-such-task')",
      doer,
    );
    expect(await env.DB.prepare("SELECT task_id FROM changelog WHERE id = 'c-2'").first()).toEqual({ task_id: "no-such-task" });
  });

  it("reviewed_by takes a user, refuses an unknown one, and keeps a reviewer from being deleted", async () => {
    const onlyReviewer = (await createTestUser({ email: "only-reviewer-0140@example.test" })).id;
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, created_at, reviewed_by) VALUES ('c-3', 'd-1', 'description', ?, '{}', 'update', 3, ?)",
      doer,
      onlyReviewer,
    );
    await expect(
      run(
        "INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, created_at, reviewed_by) VALUES ('c-4', 'd-1', 'description', ?, '{}', 'update', 4, 'no-such-user')",
        doer,
      ),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(run("DELETE FROM users WHERE id = ?", onlyReviewer)).rejects.toThrow(/FOREIGN KEY/);
    expect(await env.DB.prepare("SELECT reviewed_by FROM changelog WHERE id = 'c-3'").first()).toEqual({ reviewed_by: onlyReviewer });
  });
});

// @version v0.12.0
