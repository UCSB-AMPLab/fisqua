/**
 * Tests — migration 0171: pending decisions become tasks
 *
 * This suite runs migration 0171
 * (`drizzle/0171_pending_decisions_to_tasks.sql`) under workerd's D1, on
 * a database built from the real files, over rows with the shapes the
 * table holds: headings a load filed, with and without each optional
 * key; headings ruled in every way; pairs open, merged and kept apart;
 * questions of a workspace and of the shared space. It pins that:
 *
 *   - on a database with no decision the file writes nothing;
 *   - a row that cannot be placed refuses the whole file, naming the row
 *     and the reason, and nothing is written;
 *   - every row ends as one task with its id, its date and its state, and
 *     every comment is on its task, in the task's workspace;
 *   - an open heading waits in the backlog of the workspace's project for
 *     headings, with what the load proposed and the description it cites;
 *   - a ruled row is a closed task with its answer, note, person and date,
 *     and a topic or a rejection names no record;
 *   - an open pair one of whose records was merged away is withdrawn, and
 *     so is one that a closed task of the federation has kept apart;
 *   - a pair with a record of one workspace is that workspace's, and one
 *     of two shared records the lead workspace's;
 *   - a task that has a decision's id is taken for it only when its
 *     workspace, kind, subject and date are the decision's, and for a
 *     heading its proposed type and cited reference too;
 *   - no notice about a decision is left to send;
 *   - the file run again changes nothing;
 *   - afterwards no decision, and no comment on one, can be written;
 *   - the triggers are word for word as the test mirror
 *     (`tests/helpers/db.ts`) has them;
 *   - `PRAGMA foreign_key_check` finds nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { DECISIONS_CLOSED_DDL } from "../helpers/db";
import { PROGRAM_USER_ID } from "../../app/lib/program-user";

type Row = Record<string, any>;
const M = "0171_pending_decisions_to_tasks.sql";

const rows = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Row>()).results;
const insert = (table: string, row: Row) => {
  const keys = Object.keys(row);
  return env.DB.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row));
};

const FED = "fed-t";
const tenant = (id: string, over: Row = {}) => insert("tenants", { id, slug: id, name: `Workspace ${id}`, descriptive_standard: "isadg", federation_id: null, created_at: 1, updated_at: 1, ...over });
const user = (id: string, tenantId: string) => insert("users", { id, tenant_id: tenantId, email: `${id}@example.test`, created_at: 1, updated_at: 1 });
const entity = (id: string, tenantId: string | null, federationId = FED) =>
  insert("entities", { id, federation_id: federationId, tenant_id: tenantId, entity_code: `ne-${id}`, display_name: `Test ${id}`, sort_name: `Test ${id}`, entity_type: "person", created_at: 1, updated_at: 1 });
const place = (id: string, tenantId: string | null) =>
  insert("places", { id, federation_id: FED, tenant_id: tenantId, place_code: `nl-${id}`, label: `Test ${id}`, display_name: `Test ${id}`, created_at: 1, updated_at: 1 });

/** A heading as the load wrote it. */
const heading = (id: string, payload: Row = {}, over: Row = {}): Row => ({
  id,
  federation_id: FED,
  tenant_id: "t-en",
  kind: "authority-proposal",
  payload: JSON.stringify({ heading: `Heading ${id}`, proposedType: "topic", proposedName: `Name ${id}`, action: "mint", ...payload }),
  source_module: "test load",
  source_ref: `row ${id}`,
  status: "open",
  created_at: 1000,
  ...over,
});
const pair = (id: string, recordType: string, ids: [string, string], over: Row = {}): Row => ({
  id,
  federation_id: FED,
  tenant_id: "t-en",
  kind: "duplicate-pair",
  payload: JSON.stringify({ recordType, pair: ids }),
  source_module: "duplicate-scan",
  source_ref: [...ids].sort().join("|"),
  status: "open",
  filed_by_user_id: "u-filer",
  created_at: 2000,
  ...over,
});
const ruled = (ruling: string, over: Row = {}): Row => ({ status: "ruled", ruling, ruled_by: "u-ruler", ruled_at: 5000, ...over });

const CANDIDATES = [
  { scheme: "geonames", id: "123", label: "Test place" },
  { scheme: "lcnaf", id: "n123", label: "Test name" },
  { scheme: "lcsh", id: "sh123", label: "Test subject" },
];

const DECISIONS: Row[] = [
  heading("h-topic", { evidenceRef: " co-a-1 " }),
  heading("h-person", { proposedType: "person", sortName: "Sort, Name", proposedRole: "author", evidenceRef: "co-a-9", uncertain: true, externalCandidates: CANDIDATES }),
  heading("h-place", { proposedType: "place" }),
  heading("h-corporate", { proposedType: "corporate" }),
  heading("h-family", { proposedType: "family" }),
  heading("h-bare", { proposedName: undefined }),
  heading("h-null", { externalCandidates: null, sortName: null, uncertain: null }),
  heading("h-other", { evidenceRef: "co-a-1" }, { tenant_id: "t-es", filed_by_user_id: "u-filer" }),
  heading("h-rejected", {}, ruled("rejected", { ruling_note: "Not in the volume" })),
  heading("h-rejected-bare", {}, ruled("rejected")),
  heading("h-topic-ruled", {}, ruled("accepted", { ruling_note: "Agreed" })),
  heading("h-minted", { proposedType: "person" }, ruled("amended", { result_id: "e-1" })),
  heading("h-minted-place", { proposedType: "place" }, ruled("accepted", { result_id: "p-1" })),
  heading("h-linked", { proposedType: "person", action: "link", linkTargetType: "entity", linkTargetId: "e-1" }, ruled("accepted", { result_id: "e-1" })),
  pair("p-open", "entity", ["e-2", "e-1"]),
  pair("p-merged", "place", ["p-1", "p-2"], ruled("merged", { result_id: "p-1", created_at: 5000 })),
  pair("p-kept", "entity", ["e-1", "e-3"], ruled("kept_both", { ruling_note: "Two people" })),
  pair("p-shared", "entity", ["e-s1", "e-s2"], ruled("kept_both", { tenant_id: null })),
  pair("p-gone", "entity", ["e-1", "e-gone"], { filed_by_user_id: null }),
  pair("p-mixed", "entity", ["e-s1", "e-1"], { tenant_id: null }),
  pair("p-mixed-kept", "entity", ["e-2", "e-s1"], ruled("kept_both", { tenant_id: null })),
  pair("p-now-shared", "entity", ["e-s2", "e-s3"]),
  pair("p-answered", "entity", ["e-3", "e-2"]),
  pair("p-alone", "entity", ["e-none", "e-none-2"], { federation_id: "fed-s", tenant_id: null }),
];
/** The workspace of each question that is not the one its row names. */
const WORKSPACES: Record<string, string> = { "p-shared": "t-es", "p-mixed": "t-en", "p-mixed-kept": "t-en", "p-now-shared": "t-es", "p-alone": "t-s" };

const comment = (id: string, decisionId: string, over: Row = {}) =>
  insert("comments", { id, tenant_id: "t-en", decision_id: decisionId, author_label: "Test load", text: `Text ${id}`, quote: "A passage", quote_ref: "co-a-1", note: "A note", created_at: 1000, updated_at: 1000, ...over });

/** Rows no task can hold, each with what the refusal says of it. */
const UNPLACEABLE: [string, Row, RegExp][] = [
  ["a payload that is not JSON", heading("x", {}, { payload: "{" }), /payload is not JSON/],
  ["a kind nobody knows", heading("x", {}, { kind: "test-kind" }), /kind/],
  ["a blank heading", heading("x", { heading: " " }), /heading/],
  ["a type nobody knows", heading("x", { proposedType: "event" }), /proposed type/],
  ["a key the task has no place for", heading("x", { testKey: 1 }), /key/],
  ["a candidate of another scheme", heading("x", { externalCandidates: [{ scheme: "viaf", id: "1", label: "L" }] }), /candidate/],
  ["an open proposal to link a record", heading("x", { action: "link", linkTargetType: "entity", linkTargetId: "e-1" }), /link/],
  ["an acceptance that names no record", heading("x", { proposedType: "person" }, ruled("accepted")), /record/],
  ["a ruling with nobody's name", heading("x", {}, ruled("rejected", { ruled_by: null })), /who ruled/],
  ["a ruling of the other kind", heading("x", {}, ruled("merged", { result_id: "e-1" })), /ruling/],
  ["a pair of one record", pair("x", "entity", ["e-1", "e-1"]), /pair/],
  ["a pair of an unknown record type", pair("x", "volume", ["e-1", "e-2"]), /pair/],
  ["a pair of records of two workspaces", pair("x", "entity", ["e-1", "e-foreign"], { tenant_id: null }), /two workspaces/],
  ["a pair with a record of another federation", pair("x", "entity", ["e-away", "e-s1"]), /another federation/],
  ["a ruled pair of two records of another federation", pair("x", "entity", ["e-away", "e-away-2"], ruled("kept_both")), /another federation/],
  ["a pair with a deleted record that nothing says the workspace of", pair("x", "entity", ["e-s1", "e-none"], { tenant_id: null }), /which workspace/],
  ["an open heading of a federation that shares its records, with no workspace", heading("x", {}, { tenant_id: null, federation_id: "fed-s" }), /no workspace/],
  ["a merge whose survivor is not of the pair", pair("x", "entity", ["e-1", "e-2"], ruled("merged", { result_id: "e-3" })), /survivor/],
];

const COUNTED = ["tasks", "task_events", "task_records", "heading_tasks", "projects", "users"];
const counts = async () => Object.fromEntries(await Promise.all(COUNTED.map(async (t) => [t, (await rows(`SELECT count(*) AS n FROM ${t}`))[0].n])));
const refusal = async () => {
  try {
    await env.DB.batch(migrationBatch(M));
    return "";
  } catch (e) {
    return String(e);
  }
};

/** What the file says of the rows there are, with whatever it wrote undone. */
const tried = async () => {
  try {
    await env.DB.batch([...migrationBatch(M), env.DB.prepare("SELECT json_extract('{}', 'nothing refused')")]);
    return "";
  } catch (e) {
    return String(e);
  }
};
const reopen = async () => {
  for (const { name } of await rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%decisions are tasks%'")) await env.DB.prepare(`DROP TRIGGER ${name}`).run();
};

describe("migration 0171 under D1", () => {
  let before: Row;
  let afterEmpty: Row;
  const refusals: Record<string, string> = {};
  let afterRefusals: Row;
  let once: Row[];

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0171")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("PRAGMA defer_foreign_keys = on"),
      tenant("t-en", { federation_id: FED, default_locale: "en" }),
      tenant("t-es", { federation_id: FED, default_locale: "es" }),
      insert("federations", { id: FED, slug: "fed-t", name: "Test federation", lead_tenant_id: "t-es", status: "active", created_at: 1 }),
      tenant("t-s", { federation_id: "fed-s" }),
      insert("federations", { id: "fed-s", slug: "fed-s", name: "Sharing federation", lead_tenant_id: "t-s", status: "active", shared_authorities_enabled: 1, created_at: 1 }),
      user("u-filer", "t-en"),
      user("u-ruler", "t-en"),
      insert("repositories", { id: "r-1", tenant_id: "t-en", code: "co-a", name: "A", created_at: 1, updated_at: 1 }),
      insert("descriptions", { id: "d-1", tenant_id: "t-en", repository_id: "r-1", description_level: "item", reference_code: "co-a-1", local_identifier: "1", title: "Test", created_at: 1, updated_at: 1 }),
      ...["e-1", "e-2", "e-3", "e-gone"].map((id) => entity(id, "t-en")),
      ...["e-s1", "e-s2", "e-s3"].map((id) => entity(id, null)),
      entity("e-foreign", "t-es"),
      ...["e-away", "e-away-2"].map((id) => entity(id, "t-s", "fed-s")),
      ...["p-1", "p-2"].map((id) => place(id, "t-en")),
      env.DB.prepare("UPDATE entities SET merged_into = 'e-3' WHERE id = 'e-gone'"),
      // A task of another workspace of the federation has kept e-2 and e-3 apart.
      insert("projects", { id: "pr-other", tenant_id: "t-es", name: "Other project", created_by: "u-ruler", created_at: 1, updated_at: 1 }),
      insert("tasks", {
        id: "t-apart", tenant_id: "t-es", project_id: "pr-other", kind: "authorities.duplicate-pair", subject_type: "entity-pair", subject_id: "e-2|e-3", origin_kind: "program", origin_label: "test",
        assignee_id: "u-ruler", assigned_by: "u-ruler", assigned_at: 1, review_required: 0, state: "done", result: JSON.stringify({ answer: "apart", note: "" }), write_id: "w-apart", created_at: 1, updated_at: 1, closed_at: 1,
      }),
    ]);

    before = await counts();
    const closing = migrationBatch(M);
    await env.DB.batch(closing);
    afterEmpty = await counts();
    // The file closes the table; the rows below stand for those written before it.
    const triggers = (await rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%decisions are tasks%'")).map((t) => t.name);
    const open = () => env.DB.batch(triggers.map((t) => env.DB.prepare(`DROP TRIGGER IF EXISTS ${t}`)));
    await open();

    for (const [name, row] of UNPLACEABLE) {
      await insert("pending_decisions", row).run();
      refusals[name] = await tried();
      await env.DB.prepare("DELETE FROM pending_decisions").run();
    }
    afterRefusals = await counts();

    await env.DB.batch([
      ...DECISIONS.map((d) => insert("pending_decisions", d)),
      comment("c-1", "h-topic"),
      comment("c-2", "h-topic", { tenant_id: null, author_label: null, author_id: "u-filer", author_role: "admin", quote: null, quote_ref: null, note: null }),
      comment("c-3", "h-rejected"),
      comment("c-4", "p-open", { author_label: null, author_id: "u-filer", deleted_at: 1500, deleted_by: "u-filer" }),
      comment("c-5", "p-shared", { tenant_id: null }),
      comment("c-6", "p-mixed", { tenant_id: null }),
      insert("notification_outbox", { id: "n-1", user_id: "u-filer", kind: "decision_comment", decision_id: "h-topic", created_at: 1000 }),
      insert("notification_outbox", { id: "n-2", user_id: "u-filer", kind: "decision_ruled", decision_id: "h-rejected", created_at: 1000, sent_at: 1100 }),
    ]);
    await env.DB.batch(migrationBatch(M));
    once = await rows("SELECT * FROM tasks ORDER BY id");
    await open();
    await env.DB.batch(migrationBatch(M));
  });

  const task = async (id: string) => (await rows("SELECT * FROM tasks WHERE id = ?", id))[0];
  const headingRow = async (id: string) => (await rows("SELECT * FROM heading_tasks WHERE task_id = ?", id))[0];
  const events = (id: string) => rows("SELECT event, actor_user_id, actor_label, from_state, to_state, note, created_at FROM task_events WHERE task_id = ? ORDER BY created_at, rowid", id);

  it("writes nothing on a database with no decision", () => {
    expect(afterEmpty).toEqual(before);
  });

  it.each(UNPLACEABLE.map(([name, , why]) => [name, why] as const))("refuses %s, naming the row", (name, why) => {
    expect(refusals[name]).toMatch(/decision x cannot be placed/);
    expect(refusals[name]).toMatch(why);
  });

  it("writes nothing when it refuses", () => {
    expect(afterRefusals).toEqual(before);
  });

  it("makes one task of every row, with its id, its date and its workspace", async () => {
    expect((await rows("SELECT id FROM tasks WHERE id <> 't-apart' ORDER BY id")).map((t) => t.id)).toEqual(DECISIONS.map((d) => d.id).sort());
    for (const d of DECISIONS) {
      const t = await task(d.id);
      expect(t.created_at, d.id).toBe(d.created_at);
      expect(t.tenant_id, d.id).toBe(WORKSPACES[d.id] ?? d.tenant_id);
      expect(t.origin_ref, d.id).toBe(d.source_ref);
      expect(t.kind).toBe(d.kind === "duplicate-pair" ? "authorities.duplicate-pair" : "authorities.heading");
      const p = (await rows("SELECT tenant_id, name, settings, created_by FROM projects WHERE id = ?", t.project_id))[0];
      expect(p).toMatchObject({ tenant_id: t.tenant_id, created_by: PROGRAM_USER_ID });
      expect(JSON.parse(p.settings)).toEqual({ standing: d.kind === "duplicate-pair" ? "authorities" : "headings" });
    }
    expect((await rows("SELECT name FROM projects WHERE id <> 'pr-other' ORDER BY name")).map((p) => p.name)).toEqual([
      "Authorities: Workspace t-en",
      "Autoridades: Workspace t-es",
      "Autoridades: Workspace t-s",
      "Encabezados del índice de materias",
      "Subject index headings",
    ]);
  });

  it("puts an open heading in the backlog, with what the load proposed", async () => {
    expect(await task("h-topic")).toMatchObject({ state: "backlog", assignee_id: null, origin_kind: "program", origin_label: "test load", subject_type: "heading", subject_id: "h-topic", result: null, updated_at: 1000, closed_at: null });
    expect(await headingRow("h-topic")).toEqual({
      task_id: "h-topic", tenant_id: "t-en", heading: "Heading h-topic", proposed_type: "topic", proposed_name: "Name h-topic", sort_name: null, proposed_role: null,
      cited_ref: "co-a-1", cited_description_id: "d-1", external_candidates: "[]", uncertain: 0, record_type: null, record_id: null, created_at: 1000,
    });
    expect(await rows("SELECT record_type, record_id, access FROM task_records WHERE task_id = 'h-topic'")).toEqual([{ record_type: "description", record_id: "d-1", access: "read" }]);
    expect(await events("h-topic")).toEqual([{ event: "filed", actor_user_id: null, actor_label: "test load", from_state: null, to_state: "backlog", note: null, created_at: 1000 }]);
    const person = await headingRow("h-person");
    expect(person).toMatchObject({ proposed_type: "person", sort_name: "Sort, Name", proposed_role: "author", cited_ref: "co-a-9", cited_description_id: null, uncertain: 1 });
    expect(JSON.parse(person.external_candidates)).toEqual(CANDIDATES);
    expect(await headingRow("h-null")).toMatchObject({ external_candidates: "[]", sort_name: null, uncertain: 0 });
    expect(await headingRow("h-bare")).toMatchObject({ proposed_name: "Heading h-bare" });
    for (const type of ["place", "corporate", "family"]) expect(await headingRow(`h-${type}`)).toMatchObject({ proposed_type: type });
  });

  it("cites a description of the heading's own workspace only", async () => {
    expect(await headingRow("h-other")).toMatchObject({ cited_ref: "co-a-1", cited_description_id: null });
    expect(await task("h-other")).toMatchObject({ origin_kind: "program", origin_user_id: "u-filer" });
  });

  it("closes a ruled heading with its answer, its note, who ruled it and when", async () => {
    expect(await task("h-rejected")).toMatchObject({ state: "done", assignee_id: "u-ruler", assigned_by: "u-ruler", assigned_at: 5000, closed_at: 5000, updated_at: 5000, review_required: 0, review_outcome: null });
    const answer = async (id: string) => {
      const [t, h] = [await task(id), await headingRow(id)];
      return [JSON.parse(t.result), h.record_type, h.record_id];
    };
    expect(await answer("h-rejected")).toEqual([{ answer: "not_needed", reason: "Not in the volume" }, null, null]);
    expect(await answer("h-rejected-bare")).toEqual([{ answer: "not_needed" }, null, null]);
    expect(await answer("h-topic-ruled")).toEqual([{ answer: "topic", name: "Name h-topic-ruled" }, null, null]);
    expect(await answer("h-minted")).toEqual([{ answer: "create" }, "entity", "e-1"]);
    expect(await answer("h-minted-place")).toEqual([{ answer: "create" }, "place", "p-1"]);
    expect(await answer("h-linked")).toEqual([{ answer: "link", recordType: "entity", recordId: "e-1" }, "entity", "e-1"]);
    expect((await events("h-topic-ruled")).map((e) => [e.event, e.actor_user_id, e.from_state, e.to_state, e.note, e.created_at])).toEqual([
      ["filed", null, null, "backlog", null, 1000],
      ["assigned", "u-ruler", "backlog", "assigned", null, 5000],
      ["submitted", "u-ruler", "assigned", "done", "Agreed", 5000],
    ]);
    // The note of a rejection is its reason, told once.
    expect((await events("h-rejected")).map((e) => e.note)).toEqual([null, null, null]);
  });

  it("makes a pair the task the Duplicates list would, with both records", async () => {
    expect(await task("p-open")).toMatchObject({ state: "backlog", subject_type: "entity-pair", subject_id: "e-1|e-2", origin_kind: "person", origin_user_id: "u-filer", origin_label: null });
    expect(await rows("SELECT record_type, record_id, access FROM task_records WHERE task_id = 'p-open' ORDER BY record_id")).toEqual(["e-1", "e-2"].map((id) => ({ record_type: "entity", record_id: id, access: "work" })));
    expect((await events("p-open"))[0]).toMatchObject({ event: "filed", actor_user_id: "u-filer", actor_label: null });
    expect(await task("p-merged")).toMatchObject({ state: "done", subject_type: "place-pair", subject_id: "p-1|p-2", assignee_id: "u-ruler", closed_at: 5000 });
    expect(JSON.parse((await task("p-merged")).result)).toEqual({ answer: "merge", survivorId: "p-1", note: "" });
    expect(JSON.parse((await task("p-kept")).result)).toEqual({ answer: "apart", note: "Two people" });
    expect(JSON.parse((await task("p-shared")).result)).toEqual({ answer: "apart", note: "" });
    expect((await events("p-merged")).map((e) => e.event)).toEqual(["filed", "assigned", "submitted"]);
  });

  it("withdraws an open pair with a record merged away", async () => {
    expect(await task("p-gone")).toMatchObject({ state: "withdrawn", assignee_id: null, origin_kind: "program", origin_label: "duplicate-scan" });
    expect((await task("p-gone")).closed_at).toBeGreaterThan(5000);
    expect((await events("p-gone")).map((e) => [e.event, e.actor_label, e.from_state, e.to_state, e.note])).toEqual([
      ["filed", "duplicate-scan", null, "backlog", null],
      ["withdrawn", "Fisqua", "backlog", "withdrawn", "Record merged"],
    ]);
  });

  it("withdraws an open pair that a closed task of the federation has kept apart", async () => {
    expect(await task("p-answered")).toMatchObject({ state: "withdrawn", assignee_id: null, result: null });
    expect((await events("p-answered")).map((e) => [e.event, e.actor_label, e.to_state, e.note])).toEqual([
      ["filed", null, "backlog", null],
      ["withdrawn", "Fisqua", "withdrawn", "Ruled keep both elsewhere"],
    ]);
  });

  it("gives a pair with one record of a workspace to that workspace, open or answered", async () => {
    expect(await task("p-mixed")).toMatchObject({ tenant_id: "t-en", state: "backlog" });
    expect(await task("p-mixed-kept")).toMatchObject({ tenant_id: "t-en", state: "done" });
  });

  it("gives a pair of deleted records to the only workspace of its federation", async () => {
    expect(await task("p-alone")).toMatchObject({ tenant_id: "t-s", state: "withdrawn" });
  });

  it("moves every comment to its task as it was, in the task's workspace", async () => {
    expect(await rows("SELECT id, task_id, decision_id, tenant_id, text, quote, quote_ref, note, author_id, author_label, deleted_at, created_at, updated_at FROM comments ORDER BY id")).toEqual([
      { id: "c-1", task_id: "h-topic", tenant_id: "t-en", author_id: null, author_label: "Test load", quote: "A passage", quote_ref: "co-a-1", note: "A note", deleted_at: null },
      { id: "c-2", task_id: "h-topic", tenant_id: "t-en", author_id: "u-filer", author_label: null, quote: null, quote_ref: null, note: null, deleted_at: null },
      { id: "c-3", task_id: "h-rejected", tenant_id: "t-en", author_id: null, author_label: "Test load", quote: "A passage", quote_ref: "co-a-1", note: "A note", deleted_at: null },
      { id: "c-4", task_id: "p-open", tenant_id: "t-en", author_id: "u-filer", author_label: null, quote: "A passage", quote_ref: "co-a-1", note: "A note", deleted_at: 1500 },
      { id: "c-5", task_id: "p-shared", tenant_id: "t-es", author_id: null, author_label: "Test load", quote: "A passage", quote_ref: "co-a-1", note: "A note", deleted_at: null },
      { id: "c-6", task_id: "p-mixed", tenant_id: "t-en", author_id: null, author_label: "Test load", quote: "A passage", quote_ref: "co-a-1", note: "A note", deleted_at: null },
    ].map((c) => ({ ...c, decision_id: null, text: `Text ${c.id}`, created_at: 1000, updated_at: 1000 })));
  });

  it("leaves no notice about a decision to send", async () => {
    const [n1, n2] = await rows("SELECT id, sent_at FROM notification_outbox ORDER BY id");
    expect(n1.sent_at).toBeGreaterThan(0);
    expect(n2.sent_at).toBe(1100);
  });

  it("changes nothing when it runs again, and keeps the rows it read", async () => {
    expect(await rows("SELECT * FROM tasks ORDER BY id")).toEqual(once);
    expect((await rows("SELECT count(*) AS n FROM task_events"))[0].n).toBe(DECISIONS.length + 2 * DECISIONS.filter((d) => d.status === "ruled").length + 3);
    expect((await rows("SELECT id, status, ruling FROM pending_decisions ORDER BY id")).length).toBe(DECISIONS.length);
  });

  it("refuses a decision whose id is a task of another workspace, on another subject or of another question, and writes nothing", async () => {
    await reopen();
    await comment("c-7", "h-place").run();
    const held = async (id: string) => (await rows("SELECT * FROM pending_decisions WHERE id = ?", id))[0];
    const changed: [string, Row][] = [
      ["h-place", { tenant_id: "t-es" }],
      ["h-place", { payload: JSON.stringify({ heading: "Another heading", proposedType: "place" }) }],
      ["h-place", { payload: JSON.stringify({ heading: "Heading h-place", proposedType: "person", proposedName: "Name h-place", action: "mint" }) }],
      ["h-place", { payload: JSON.stringify({ heading: "Heading h-place", proposedType: "place", proposedName: "Name h-place", action: "mint", evidenceRef: "co-a-1" }) }],
      ["h-place", { created_at: 1001 }],
      ["p-open", { created_at: 2001 }],
      ["p-open", { payload: JSON.stringify({ recordType: "entity", pair: ["e-2", "e-gone"] }) }],
      ["p-open", { payload: JSON.stringify({ recordType: "place", pair: ["e-1", "e-2"] }) }],
    ];
    const before = await counts();
    for (const [id, over] of changed) {
      const row = await held(id);
      const set = (to: Row) => env.DB.prepare("UPDATE pending_decisions SET tenant_id = ?, payload = ?, created_at = ? WHERE id = ?").bind(to.tenant_id, to.payload, to.created_at, id).run();
      await set({ ...row, ...over });
      expect.soft(await tried(), JSON.stringify(over)).toMatch(new RegExp(`decision ${id} cannot be placed: another task has its id`));
      await set(row);
    }
    expect(await counts()).toEqual(before);
    expect(await rows("SELECT task_id, decision_id FROM comments WHERE id = 'c-7'")).toEqual([{ task_id: null, decision_id: "h-place" }]);
    await env.DB.prepare("DELETE FROM comments WHERE id = 'c-7'").run();
    expect(await refusal()).toBe("");
  });

  it("refuses an open pair that has an open task already", async () => {
    await reopen();
    await insert("pending_decisions", pair("x", "entity", ["e-1", "e-2"], { source_ref: null })).run();
    expect(await refusal()).toMatch(/decision x cannot be placed: its pair has an open task already/);
    await env.DB.prepare("DELETE FROM pending_decisions WHERE id = 'x'").run();
    expect(await refusal()).toBe("");
  });

  it("refuses an open pair that has an open task in another workspace of the federation", async () => {
    await reopen();
    await insert("tasks", {
      id: "t-elsewhere", tenant_id: "t-en", project_id: (await task("p-open")).project_id, kind: "authorities.duplicate-pair", subject_type: "entity-pair", subject_id: "e-s1|e-s3",
      origin_kind: "program", origin_label: "test", state: "backlog", write_id: "w-elsewhere", created_at: 1, updated_at: 1,
    }).run();
    await insert("pending_decisions", pair("x", "entity", ["e-s1", "e-s3"], { tenant_id: "t-es" })).run();
    expect(await tried()).toMatch(/decision x cannot be placed: its pair has an open task already/);
    await env.DB.prepare("DELETE FROM pending_decisions WHERE id = 'x'").run();
    expect(await refusal()).toBe("");
  });

  it("lets no decision, nor a comment on one, be written afterwards", async () => {
    await expect(insert("pending_decisions", heading("late")).run()).rejects.toThrow(/decisions are tasks/);
    await expect(env.DB.prepare("UPDATE pending_decisions SET status = 'ruled' WHERE id = 'h-topic'").run()).rejects.toThrow(/decisions are tasks/);
    await expect(comment("c-late", "h-topic").run()).rejects.toThrow(/decisions are tasks/);
  });

  it("creates its triggers word for word as the test mirror has them", async () => {
    const norm = (sql: string) => sql.replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").trim();
    const held = (await rows("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%decisions are tasks%' ORDER BY name")).map((r) => norm(r.sql));
    expect(held).toEqual([...DECISIONS_CLOSED_DDL].map(norm).sort());
  });

  it("PRAGMA foreign_key_check finds nothing", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
