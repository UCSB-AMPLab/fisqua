/**
 * Tests — migrations 0167 and 0168 under D1
 *
 * This suite runs migrations 0167, which lets a comment be on a record
 * or a task, and 0168, which lets a notification name a comment, on a
 * database built from the real files and filled with a comment on every
 * target there was: an entry, a page, a page flag, and a decision of a
 * workspace and of the federation, with replies, a deleted comment, a
 * resolved one and an agency's. It pins that each file rolls back whole
 * when a statement after its last fails; that every row keeps every
 * value; that the page flag's dead reference to a comment is the one
 * thing lost; that each of the nine targets is taken alone and no two
 * together, with the workspace and the volume each requires; that the
 * inserts of the code before them still go through; that a record's
 * comments, and the notifications of them, are deleted with it, and a
 * task's are not; that the foreign keys are intact; and that the test
 * mirror (`tests/helpers/db.ts`) has both tables and their indexes word
 * for word.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { COMMENTS_DDL, NOTIFICATION_OUTBOX_DDL } from "../helpers/db";
import { insertRow } from "../helpers/media-pipeline";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

type Row = Record<string, unknown>;

const COMMENTS = "0167_record_comment_threads.sql";
const OUTBOX = "0168_notification_outbox_comments.sql";
const T = "t-1";

const rows = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Row>()).results;
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const columns = async (table: string) => (await rows(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)).map((r) => String(r.name));
// SQLite quotes a table's name in the stored SQL once the table is renamed.
const norm = (s: string) => s.replace(/"/g, "").replace(/ IF NOT EXISTS/, "").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
const stored = async (table: string) =>
  (await rows("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('table', 'index') AND sql IS NOT NULL", table)).map((r) => norm(String(r.sql))).sort();

let seq = 0;
const comment = async (over: Row) => {
  const id = (over.id as string) ?? `c-new-${++seq}`;
  await insertRow("comments", { tenant_id: T, author_id: "u-1", text: "A test comment", created_at: 9, updated_at: 9, ...over, id });
  return id;
};

const NEW_TARGETS = { description_id: "d-1", entity_id: "ent-1", place_id: "pl-1", repository_id: "r-1", task_id: "t-task" };
const OLD_TARGETS = { entry_id: "e-1", page_id: "p-1", qc_flag_id: "q-1" };

async function seed() {
  await insertRow("tenants", { id: T, slug: "alpha", name: "Alpha", descriptive_standard: "isadg", created_at: 1, updated_at: 1 });
  await insertRow("federations", { id: "f-1", slug: "fed", name: "Fed", lead_tenant_id: T, created_at: 1 });
  for (const id of ["u-1", "u-2"]) await insertRow("users", { id, tenant_id: T, email: `${id}@example.test`, created_at: 1, updated_at: 1 });
  await insertRow("repositories", { id: "r-1", tenant_id: T, code: "R1", name: "Repository", country_code: "COL", created_at: 1, updated_at: 1 });
  await insertRow("descriptions", { id: "d-1", tenant_id: T, repository_id: "r-1", description_level: "file", reference_code: "co-test-1", title: "Description", created_at: 1, updated_at: 1 });
  await insertRow("entities", { id: "ent-1", federation_id: "f-1", entity_code: "ne-a00001", display_name: "Person", sort_name: "Person", entity_type: "person", name_variants: "[]", created_at: 1, updated_at: 1 });
  await insertRow("places", { id: "pl-1", federation_id: "f-1", place_code: "nl-a00001", label: "Place", display_name: "Place", name_variants: "[]", created_at: 1, updated_at: 1 });
  await insertRow("projects", { id: "pr-1", tenant_id: T, name: "Project", created_by: "u-2", created_at: 1, updated_at: 1 });
  await insertRow("volumes", { id: "v-1", tenant_id: T, project_id: "pr-1", name: "Volume", reference_code: "co-test-v", manifest_url: "https://example.test/m.json", page_count: 1, created_at: 1, updated_at: 1 });
  await insertRow("volume_pages", { id: "p-1", tenant_id: T, volume_id: "v-1", position: 1, image_url: "https://example.test/1.jpg", width: 1, height: 1, created_at: 1 });
  await insertRow("entries", { id: "e-1", tenant_id: T, volume_id: "v-1", position: 0, start_page: 1, created_at: 1, updated_at: 1 });
  await insertRow("qc_flags", { id: "q-1", tenant_id: T, volume_id: "v-1", page_id: "p-1", reported_by: "u-1", problem_type: "damaged", description: "Torn", created_at: 1 });
  const decision = { federation_id: "f-1", kind: "authority-proposal", payload: "{}", source_module: "import", status: "open", created_at: 2, filed_by_user_id: "u-1" };
  await insertRow("pending_decisions", { id: "pd-1", tenant_id: T, ...decision });
  await insertRow("pending_decisions", { id: "pd-2", tenant_id: null, ...decision });
  await insertRow("tasks", {
    id: "t-task", tenant_id: T, project_id: "pr-1", kind: "records.note", subject_type: "description", subject_id: "d-1", origin_kind: "person", origin_user_id: "u-2",
    assignee_id: "u-1", assigned_by: "u-2", assigned_at: 3, state: "assigned", write_id: "w-1", created_at: 3, updated_at: 3,
  });

  const at = { created_at: 4, updated_at: 5 };
  await comment({ id: "c-entry", volume_id: "v-1", entry_id: "e-1", author_role: "cataloguer", ...at, resolved_at: 6, resolved_by: "u-2" });
  await comment({ id: "c-reply", volume_id: "v-1", entry_id: "e-1", parent_id: "c-entry", ...at, edited_at: 7 });
  await comment({ id: "c-page", volume_id: "v-1", page_id: "p-1", region_x: 0.1, region_y: 0.2, region_w: 0.3, region_h: 0.4, ...at, deleted_at: 8, deleted_by: "u-2" });
  await comment({ id: "c-flag", volume_id: "v-1", qc_flag_id: "q-1", ...at });
  await comment({ id: "c-decision", decision_id: "pd-1", quote: "Quoted", quote_ref: "CMD 134", note: "probable", ...at });
  await comment({ id: "c-federation", tenant_id: null, decision_id: "pd-2", author_id: null, author_label: "Fisqua", ...at });
  await run("UPDATE qc_flags SET region_comment_id = 'c-page' WHERE id = 'q-1'");
  await insertRow("notification_outbox", { id: "o-1", user_id: "u-1", kind: "decision_comment", decision_id: "pd-1", actor_user_id: "u-2", created_at: 4 });
  await insertRow("notification_outbox", { id: "o-2", user_id: "u-1", kind: "proposal_ruled", task_id: "t-task", created_at: 5, sent_at: 6, detail: '{"outcome":"approved"}' });
}

describe("migrations 0167 and 0168 under D1", () => {
  let commentsBefore: Row[], outboxBefore: Row[], flagsBefore: Row[];

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toEqual(expect.arrayContaining([COMMENTS, OUTBOX]));
    for (const f of files.filter((f) => f < "0167")) await env.DB.batch(migrationBatch(f));
    await seed();
    commentsBefore = await rows("SELECT * FROM comments ORDER BY id");
    outboxBefore = await rows("SELECT * FROM notification_outbox ORDER BY id");
    flagsBefore = await rows("SELECT * FROM qc_flags ORDER BY id");
    for (const [file, table] of [[COMMENTS, "comments"], [OUTBOX, "notification_outbox"]] as const) {
      const before = await stored(table);
      await expect(env.DB.batch(migrationBatch(file, ["INSERT INTO no_such_table_0167 VALUES (1)"]))).rejects.toThrow(/no_such_table_0167/);
      expect(await stored(table)).toEqual(before);
      expect(await rows("SELECT * FROM comments ORDER BY id")).toHaveLength(commentsBefore.length);
      await env.DB.batch(migrationBatch(file));
    }
  });

  it("keep every row with its values, but for the flag's dead reference to a comment", async () => {
    expect(commentsBefore).toHaveLength(6);
    const added = Object.fromEntries(Object.keys(NEW_TARGETS).map((c) => [c, null]));
    expect(await rows("SELECT * FROM comments ORDER BY id")).toEqual(commentsBefore.map((c) => ({ ...c, ...added })));
    expect(await rows("SELECT * FROM notification_outbox ORDER BY id")).toEqual(outboxBefore.map((o) => ({ ...o, comment_id: null })));
    expect(flagsBefore[0].region_comment_id).toBe("c-page");
    expect(await rows("SELECT * FROM qc_flags ORDER BY id")).toEqual(flagsBefore.map((f) => ({ ...f, region_comment_id: null })));
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("make both tables and their indexes word for word as the test mirror has them", async () => {
    const withoutDefault = (s: string) => s.replace(/ DEFAULT '[^']+'/, "");
    expect(await stored("comments")).toEqual(COMMENTS_DDL.map((s) => withoutDefault(norm(s))).sort());
    expect(await stored("notification_outbox")).toEqual(NOTIFICATION_OUTBOX_DDL.map(norm).sort());
    expect(await columns("notification_outbox")).toContain("detail");
  });

  it("take each target alone, with the workspace and the volume it requires", async () => {
    const targets: Row = { ...OLD_TARGETS, ...NEW_TARGETS, decision_id: "pd-1" };
    const volumeOf = (c: string) => (c in OLD_TARGETS ? { volume_id: "v-1" } : {});
    for (const [column, value] of Object.entries(targets)) {
      await comment({ [column]: value, ...volumeOf(column) });
      for (const [other, otherValue] of Object.entries(targets)) {
        if (other === column) continue;
        await expect(comment({ [column]: value, [other]: otherValue, ...volumeOf(column), ...volumeOf(other) }), `${column} + ${other}`).rejects.toThrow(/CHECK/);
      }
      if (column in OLD_TARGETS) await expect(comment({ [column]: value }), column).rejects.toThrow(/CHECK/);
      if (column in NEW_TARGETS && column !== "task_id") await expect(comment({ [column]: value, volume_id: "v-1" }), column).rejects.toThrow(/CHECK/);
      const withoutWorkspace = comment({ [column]: value, ...volumeOf(column), tenant_id: null });
      if (column === "decision_id") await withoutWorkspace;
      else await expect(withoutWorkspace, column).rejects.toThrow(/CHECK/);
    }
    await expect(comment({})).rejects.toThrow(/CHECK/);
    await expect(comment({ entity_id: "no-such-entity" })).rejects.toThrow(/FOREIGN KEY/);
    await expect(comment({ entity_id: "ent-1", author_label: "Fisqua" })).rejects.toThrow(/CHECK/);
  });

  it("take a notification of exactly one decision, task or comment", async () => {
    const notify = (over: Row) => insertRow("notification_outbox", { id: `o-new-${++seq}`, user_id: "u-1", kind: "task_assigned", created_at: 9, ...over });
    const targets: Row = { decision_id: "pd-1", task_id: "t-task", comment_id: "c-decision" };
    for (const [column, value] of Object.entries(targets)) {
      await notify({ [column]: value });
      for (const [other, otherValue] of Object.entries(targets)) if (other !== column) await expect(notify({ [column]: value, [other]: otherValue })).rejects.toThrow(/CHECK/);
    }
    await expect(notify({})).rejects.toThrow(/CHECK/);
    await expect(notify({ comment_id: "no-such-comment" })).rejects.toThrow(/FOREIGN KEY/);
  });

  it("delete a record's comments with it, and the notifications of them, and keep a task's", async () => {
    for (const [table, column, id, row] of [
      ["entities", "entity_id", "ent-x", { federation_id: "f-1", entity_code: "ne-x00001", display_name: "X", sort_name: "X", entity_type: "person", name_variants: "[]" }],
      ["places", "place_id", "pl-x", { federation_id: "f-1", place_code: "nl-x00001", label: "X", display_name: "X", name_variants: "[]" }],
      ["repositories", "repository_id", "r-x", { tenant_id: T, code: "RX", name: "X", country_code: "COL" }],
      ["descriptions", "description_id", "d-x", { tenant_id: T, repository_id: "r-1", description_level: "file", reference_code: "co-test-x", title: "X" }],
    ] as const) {
      await insertRow(table, { id, created_at: 1, updated_at: 1, ...row });
      const first = await comment({ [column]: id });
      await comment({ [column]: id, parent_id: first });
      const notification = `o-${id}`;
      await insertRow("notification_outbox", { id: notification, user_id: "u-1", kind: "thread_reply", comment_id: first, created_at: 9 });
      await run(`DELETE FROM ${table} WHERE id = ?`, id);
      expect(await rows(`SELECT id FROM comments WHERE ${column} = ?`, id), table).toEqual([]);
      expect(await rows("SELECT id FROM notification_outbox WHERE id = ?", notification), table).toEqual([]);
    }
    await run("DROP TRIGGER tasks_no_delete");
    await comment({ task_id: "t-task" });
    await run("DELETE FROM notification_outbox WHERE task_id = 't-task'");
    await expect(run("DELETE FROM tasks WHERE id = 't-task'")).rejects.toThrow(/FOREIGN KEY/);
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
