/**
 * Tests — headings from a subject index as tasks
 *
 * This suite drives `authorities.heading`
 * (`app/lib/tasks/kinds/heading.server.ts`) and its filing
 * (`app/lib/tasks/headings.server.ts`) against workerd's D1. It pins
 * that:
 *
 *   - a load files a heading in the backlog of the workspace's project
 *     for headings, made once, with the manuscript found by its code in
 *     the workspace only, and its quotations; a repeated id files
 *     nothing; no person files one, and no volunteer is given one;
 *   - "create" makes the record from the same minimum as every new one,
 *     linked to the manuscript, with the ticked outside matches and no
 *     others, and refuses a name that exists unless it is confirmed;
 *   - "link" links the manuscript, leaves a link that exists alone, and
 *     without a manuscript names the record and links nothing;
 *   - "topic" and "not needed" make no record, and the latter needs its
 *     reason;
 *   - an authorities admin finishes their own; another's answer waits
 *     for one, and a Reviewer who is no admin cannot approve it; a new
 *     shared record waits for a steward, and a topic does not;
 *   - what changes between the checks and the batch refuses the answer
 *     and leaves nothing written;
 *   - a record's owner is the one its review was decided for, whatever
 *     the federation shares meanwhile;
 *   - the record an answer names is there when the answer is submitted,
 *     whoever reviews it;
 *   - the name is compared with every record's, case and accents aside;
 *   - a person who is now a volunteer neither submits nor reviews;
 *   - two filings at once make one project, and one task of an id;
 *   - another workspace cannot read a heading or answer it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { storeAccess } from "../helpers/auth";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestEntity } from "../helpers/entities";
import { racingAfter, racingDb } from "../helpers/racing-d1";
import { db, envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { seedRoleLists } from "../helpers/vocabulary";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, fileTask, readTask, submitTask } from "../../app/lib/tasks/envelope.server";
import { ensureStandingProject, STANDING_HEADINGS } from "../../app/lib/projects.server";
import { fileHeadingTask } from "../../app/lib/tasks/headings.server";
import { candidatesOf, HEADING_KIND, headingKind } from "../../app/lib/tasks/kinds/heading.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

const rows = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).all<Record<string, unknown>>()).results;
const count = async (q: string, ...binds: unknown[]) => Number((await rows(q, ...binds))[0].n);
const LCSH = { scheme: "lcsh" as const, id: "sh-test-1", label: "Fasting" };
const NAF = { scheme: "lcnaf" as const, id: "n-test-1", label: "Test, Ana" };

describe("the outside matches of a heading", () => {
  it("keeps each match that is whole when another is not", () => {
    const whole = { scheme: "lcnaf", id: "n1", label: "Test name" };
    const row = (list: unknown) => ({ externalCandidates: JSON.stringify(list) });
    expect(candidatesOf(row([{ ...whole, label: "" }, whole, { ...whole, label: "x".repeat(501) }, { ...whole, scheme: "viaf" }, null]))).toEqual([whole]);
    expect(candidatesOf(row({}))).toEqual([]);
  });
});

describe("headings from a subject index", () => {
  let w: TaskWorld;
  let admin: TaskActor;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 0").run();
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = 'qa', place_code_prefix = 'qb' WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    admin = await storeAccess({ ...w.rev, areaAdmin: new Set(["authorities"]) });
    await env.DB.prepare("UPDATE descriptions SET reference_code = 'TEST 1' WHERE id IN (?, ?)").bind(w.descId, w.otherDescId).run();
    await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [
      { list: "entity_role", code: "mentioned", position: 1 },
      { list: "place_role", code: "mentioned", position: 1 },
    ]);
  });

  const ctx = (a: TaskActor | null, d?: D1Database) => ({ ...envCtx(a, { kinds: TASK_KINDS }), ...(d ? { db: drizzle(d) as never } : {}) });
  const file = async (heading: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => {
    const out = await fileHeadingTask(ctx(null), {
      heading: { heading: "Test, Ana", proposedType: "person", proposedRole: "mentioned", evidenceRef: " TEST 1 ", externalCandidates: [NAF, LCSH], ...heading } as never,
      load: "Test index",
      ...over,
    });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const give = async (taskId: string, to: TaskActor) => {
    const out = await assignTask(ctx(w.memberAdminReviewer), { taskId, to: { userId: to.userId, standing: to.standing }, expectedWriteId: await writeIdOf(taskId) } as never);
    expect(out).toMatchObject({ ok: true });
  };
  const answer = async (taskId: string, by: TaskActor, result: unknown, d?: D1Database) => submitTask(ctx(by, d), { taskId, result, expectedWriteId: await writeIdOf(taskId) });
  const given = async (to: TaskActor, heading?: Record<string, unknown>) => {
    const id = await file(heading);
    await give(id, to);
    return id;
  };
  const task = (id: string) => readTask(db(), DEFAULT_TEST_TENANT_ID, id);
  const person = (over: Record<string, unknown> = {}, answerOver: Record<string, unknown> = {}) => ({
    answer: "create",
    record: { type: "person", name: "Ana Test", surname: "Test", givenName: "Ana", office: "test office", cited: { descriptionId: w.descId, nameAsWritten: "Test, Ana", role: "mentioned" }, ...over },
    ...answerOver,
  });
  const linkTo = (recordId: string, over: Record<string, unknown> = {}) => ({ answer: "link", recordType: "entity", recordId, cited: { descriptionId: w.descId, role: "mentioned" }, ...over });
  const nothingWritten = async (taskId: string) => {
    expect((await task(taskId))!.state).toBe("assigned");
    expect(await count("SELECT COUNT(*) AS n FROM description_entities")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM external_authority_links")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM changelog")).toBe(0);
    expect(await rows("SELECT record_id FROM heading_tasks WHERE task_id = ?", taskId)).toEqual([{ record_id: null }]);
  };

  it("files headings in one project of the workspace, with the manuscript of its code and the index's quotation", async () => {
    const id = await file({ uncertain: true }, { quotations: [{ text: "See Test, A.", quote: "Test, Ana, 12", quoteRef: "TEST 1" }] });
    await file({ heading: "Fasting", proposedType: "topic", evidenceRef: "TEST 99" });
    expect(await task(id)).toMatchObject({ kind: HEADING_KIND, state: "backlog", assigneeId: null, originKind: "program", originLabel: "Test index", subjectType: "heading", subjectId: id });
    expect(await rows("SELECT name FROM projects WHERE json_extract(settings, '$.standing') = 'headings'")).toEqual([{ name: "Encabezados del índice de materias" }]);
    expect(await rows("SELECT heading, proposed_name, cited_ref, cited_description_id, uncertain FROM heading_tasks ORDER BY uncertain DESC")).toEqual([
      { heading: "Test, Ana", proposed_name: "Test, Ana", cited_ref: "TEST 1", cited_description_id: w.descId, uncertain: 1 },
      { heading: "Fasting", proposed_name: "Fasting", cited_ref: "TEST 99", cited_description_id: null, uncertain: 0 },
    ]);
    expect(await rows("SELECT tenant_id, author_label, author_id, text, quote FROM comments WHERE task_id = ?", id)).toEqual([
      { tenant_id: DEFAULT_TEST_TENANT_ID, author_label: "Test index", author_id: null, text: "See Test, A.", quote: "Test, Ana, 12" },
    ]);
  });

  it("files nothing twice under one id, takes the date given, and refuses a workspace without authorities before it makes a project", async () => {
    const id = crypto.randomUUID();
    const c = { ...ctx(null), now: 1234 };
    const heading = { heading: "Fasting", proposedType: "topic" as const };
    expect(await fileHeadingTask(c, { heading, load: "Test index", id })).toEqual({ ok: true, taskId: id });
    expect(await fileHeadingTask(c, { heading, load: "Test index", id })).toEqual({ ok: true, taskId: id, existing: true });
    expect((await task(id))!.createdAt).toBe(1234);
    const off = envCtx(null, { kinds: TASK_KINDS, tenant: { id: SECOND_TEST_TENANT_ID, authoritiesEnabled: false } });
    expect(await fileHeadingTask(off, { heading, load: "Test index" })).toMatchObject({ ok: false, reason: "kind_unavailable" });
    expect(await count("SELECT COUNT(*) AS n FROM projects WHERE tenant_id = ? AND json_extract(settings, '$.standing') = 'headings'", SECOND_TEST_TENANT_ID)).toBe(0);
  });

  it("makes no record while the workspace has no prefix for codes, and says so", async () => {
    const id = await given(admin);
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = NULL WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    expect(await answer(id, admin, person())).toEqual({ ok: false, reason: "no_code_prefix" });
    await nothingWritten(id);
  });

  it("is filed by no person and given to no volunteer", async () => {
    const id = crypto.randomUUID();
    const out = await fileTask(ctx(w.memberAdminReviewer), { kind: HEADING_KIND, projectId: w.projectId, subject: { type: "heading", id }, origin: { kind: "person" }, id, payload: { heading: "X", citedDescriptionId: null } } as never);
    expect(out).toMatchObject({ ok: false, reason: "not_allowed" });
    const filed = await file();
    const give = await assignTask(ctx(w.memberAdminReviewer), { taskId: filed, to: { userId: w.vol.userId, standing: "volunteer" }, expectedWriteId: await writeIdOf(filed) } as never);
    expect(give).toMatchObject({ ok: false, reason: "not_for_volunteers" });
  });

  it("creates a record linked to the manuscript, with the ticked matches only, and journals it under the task", async () => {
    const id = await given(admin);
    expect(await answer(id, admin, person({}, { external: [{ scheme: "lcnaf", id: "n-test-1" }] }))).toEqual({ ok: true });
    const [made] = await rows("SELECT id, display_name, sort_name, tenant_id, entity_code FROM entities");
    expect(made).toMatchObject({ display_name: "Ana Test", sort_name: "Test, Ana", tenant_id: DEFAULT_TEST_TENANT_ID });
    expect(await rows("SELECT description_id, entity_id, role FROM description_entities")).toEqual([{ description_id: w.descId, entity_id: made.id, role: "mentioned" }]);
    expect(await rows("SELECT record_id, scheme, external_id, matched_label, decision_id FROM external_authority_links")).toEqual([
      { record_id: made.id, scheme: "lcnaf", external_id: "n-test-1", matched_label: "Test, Ana", decision_id: null },
    ]);
    expect(await rows("SELECT record_type, record_id FROM heading_tasks")).toEqual([{ record_type: "entity", record_id: made.id }]);
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE task_id = ? AND user_id = ? AND reviewed_by IS NULL", id, admin.userId)).toBeGreaterThan(0);
    expect((await task(id))!.state).toBe("done");
  });

  it("creates a place", async () => {
    const id = await given(admin, { heading: "Testville", proposedType: "place" });
    const record = { type: "place", name: "Testville", placeType: "city", coordinatesUnknown: true, locationText: "Near the river", cited: { descriptionId: w.descId, nameAsWritten: "Testville", role: "mentioned" } };
    expect(await answer(id, admin, { answer: "create", record })).toEqual({ ok: true });
    expect(await rows("SELECT p.label, l.description_id FROM places p JOIN description_places l ON l.place_id = p.id")).toEqual([{ label: "Testville", description_id: w.descId }]);
  });

  it("refuses a name that exists, however old the record, unless it is confirmed", async () => {
    await createTestEntity({ displayName: "ana test" });
    await env.DB.prepare("UPDATE entities SET created_at = 1, tenant_id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    const id = await given(admin);
    expect(await answer(id, admin, person())).toMatchObject({ ok: false, reason: "record_exists" });
    await nothingWritten(id);
    expect(await answer(id, admin, person({}, { confirmNew: true }))).toEqual({ ok: true });
  });

  it("refuses another manuscript, a match the index did not suggest and a role that is not approved", async () => {
    const id = await given(admin);
    expect(await answer(id, admin, person({ cited: { descriptionId: w.descB, nameAsWritten: "X", role: "mentioned" } }))).toMatchObject({ reason: "invalid_result" });
    expect(await answer(id, admin, person({}, { external: [{ scheme: "lcnaf", id: "n-other" }] }))).toMatchObject({ reason: "invalid_result" });
    expect(await answer(id, admin, person({ cited: { descriptionId: w.descId, nameAsWritten: "X", role: "unknown-role" } }))).toMatchObject({ ok: false });
    await nothingWritten(id);
    const loose = await given(admin, { evidenceRef: "TEST 99" });
    expect(await answer(loose, admin, person({ cited: { descriptionId: w.otherDescId, nameAsWritten: "X", role: "mentioned" } }))).toMatchObject({ reason: "invalid_result" });
  });

  it("links an existing record, leaves a link that exists alone, and links nothing without a manuscript", async () => {
    const e = await createTestEntity({ displayName: "Ana Test" });
    const stored = async (id: string) => JSON.parse((await task(id))!.result!).link;
    const first = await given(admin);
    expect(await answer(first, admin, linkTo(e.id))).toEqual({ ok: true });
    expect(await stored(first)).toBe("made");
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE task_id = ?", first)).toBe(1);

    const second = await given(admin);
    expect(await answer(second, admin, linkTo(e.id))).toEqual({ ok: true });
    expect(await stored(second)).toBe("present");
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE task_id = ?", second)).toBe(0);

    const third = await given(admin, { evidenceRef: null });
    expect(await answer(third, admin, linkTo(e.id, { cited: undefined }))).toEqual({ ok: true });
    expect(await stored(third)).toBe("none");
    expect(await count("SELECT COUNT(*) AS n FROM description_entities")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM heading_tasks WHERE record_id = ?", e.id)).toBe(3);

    const fourth = await given(admin);
    expect(await answer(fourth, admin, linkTo(e.id, { cited: undefined }))).toMatchObject({ reason: "invalid_result" });
    expect(await answer(fourth, admin, linkTo("no-such-record"))).toMatchObject({ reason: "record_changed" });
  });

  it("a topic keeps its form of the name and makes no record; not needed gives a reason", async () => {
    const id = await given(admin, { heading: "Fasting", proposedType: "topic" });
    expect(await answer(id, admin, { answer: "topic", name: " Fasting (test) " })).toEqual({ ok: true });
    expect(JSON.parse((await task(id))!.result!)).toEqual({ answer: "topic", name: "Fasting (test)" });
    const other = await given(admin);
    expect(await answer(other, admin, { answer: "not_needed", reason: " " })).toMatchObject({ reason: "invalid_result" });
    expect(await answer(other, admin, { answer: "not_needed", reason: "A cross-reference." })).toEqual({ ok: true });
    for (const table of ["entities", "places", "description_entities", "description_places", "changelog"]) expect(await count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM heading_tasks WHERE record_id IS NOT NULL")).toBe(0);
  });

  it("anyone else's answer waits for an authorities admin, who is not its doer", async () => {
    for (const doer of [w.cat, w.rev2]) {
      const id = await given(doer);
      expect(await answer(id, doer, { answer: "topic", name: "Fasting" })).toEqual({ ok: true });
      expect((await task(id))!.state).toBe("in_review");
      const approve = async (by: TaskActor) => approveTask(ctx(by), { taskId: id, expectedWriteId: await writeIdOf(id) });
      expect(await approve(doer)).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await approve(w.rev)).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await approve(admin)).toEqual({ ok: true });
      expect((await task(id))!.state).toBe("done");
    }
  });

  it("where the federation shares its records, a new record waits for a steward and is shared; a topic does not wait", async () => {
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    const topic = await given(admin);
    expect(await answer(topic, admin, { answer: "topic", name: "Fasting" })).toEqual({ ok: true });
    expect((await task(topic))!.state).toBe("done");

    const id = await given(admin);
    expect(await answer(id, admin, person())).toEqual({ ok: true });
    expect(await task(id)).toMatchObject({ state: "in_review", reviewerPool: "federation_stewards", stewardRequired: true });
    expect(await approveTask(ctx(w.memberAdminReviewer), { taskId: id, expectedWriteId: await writeIdOf(id) })).toMatchObject({ ok: false, reason: "steward_required" });
    expect(await approveTask(ctx(w.steward), { taskId: id, expectedWriteId: await writeIdOf(id) })).toEqual({ ok: true });
    expect(await rows("SELECT tenant_id, created_by FROM entities")).toEqual([{ tenant_id: null, created_by: admin.userId }]);
  });

  it("what changes between the checks and the batch refuses the answer, and nothing is written", async () => {
    const e = await createTestEntity({ displayName: "Another" });
    const sql = (q: string, ...b: unknown[]) => async () => void (await env.DB.prepare(q).bind(...b).run());
    const id = await given(admin);
    const race = (result: unknown, hook: () => Promise<void>) => answer(id, admin, result, racingDb(hook));

    expect(await race(linkTo(e.id), sql("UPDATE entities SET merged_into = id WHERE id = ?", e.id))).toMatchObject({ reason: "record_changed" });
    await nothingWritten(id);
    await sql("UPDATE entities SET merged_into = NULL")();
    expect(await race(person(), sql("INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, created_at, updated_at) VALUES ('e-race', ?, ?, 'ne-race1', 'Ana Test', 'Test, Ana', 'person', 1, 1)", DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID))).toMatchObject({ reason: "record_exists" });
    await nothingWritten(id);
    await sql("DELETE FROM entities WHERE id = 'e-race'")();
    expect(await race(person(), sql("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?", DEFAULT_TEST_FEDERATION_ID))).toMatchObject({ reason: "record_changed" });
    await nothingWritten(id);
    await sql("UPDATE federations SET shared_authorities_enabled = 0")();
    const link = "INSERT INTO description_entities (id, description_id, entity_id, role, created_at) VALUES ('l-race', ?, ?, 'mentioned', 1)";
    expect(await race(linkTo(e.id), sql(link, w.descId, e.id))).toMatchObject({ reason: "record_changed" });
    expect((await task(id))!.state).toBe("assigned");
    await sql("DELETE FROM description_entities")();
    expect(await race({ answer: "topic", name: "Fasting" }, sql("UPDATE tasks SET write_id = 'moved' WHERE id = ?", id))).toMatchObject({ reason: "changed" });
    await nothingWritten(id);
    expect(await race(person(), sql("DELETE FROM descriptions WHERE id = ?", w.descId))).toMatchObject({ reason: "subject_not_found" });
    await nothingWritten(id);
  });

  it("makes no shared record for an answer whose review was decided as the workspace's own", async () => {
    const id = await given(admin);
    const race = racingAfter((q) => q.includes("shared_authorities_enabled"), async () => void (await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1").run()));
    expect(await answer(id, admin, person(), race.db)).toMatchObject({ ok: false, reason: "record_changed" });
    expect(race.fired()).toBe(true);
    await nothingWritten(id);
  });

  it("refuses to submit for review a record that is gone, or another workspace's", async () => {
    const [gone, foreign, here] = [await createTestEntity({ displayName: "Gone", entityCode: "ne-gone01" }), await createTestEntity({ displayName: "Foreign", entityCode: "ne-other1" }), await createTestEntity({ displayName: "Here", entityCode: "ne-here01" })];
    await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(here.id, gone.id).run();
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(SECOND_TEST_TENANT_ID, foreign.id).run();
    const id = await given(w.cat);
    for (const e of [gone, foreign]) expect(await answer(id, w.cat, linkTo(e.id))).toMatchObject({ ok: false, reason: "record_changed" });
    const merge = racingDb(async () => void (await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(gone.id, here.id).run()));
    expect(await answer(id, w.cat, linkTo(here.id), merge)).toMatchObject({ ok: false, reason: "record_changed" });
    await nothingWritten(id);
  });

  it("finds an old record of the name with its accents, among many", async () => {
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100) INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, created_at, updated_at) SELECT 'many-' || i, ?, ?, 'qa-m' || i, CASE i WHEN 2100 THEN 'José Pérez' ELSE 'Person ' || i END, 'x', 'person', 1, 1 FROM n",
    ).bind(DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID).run();
    const id = await given(admin);
    expect(await answer(id, admin, person({ name: "JOSE PEREZ" }))).toMatchObject({ ok: false, reason: "record_exists" });
    expect(await answer(id, admin, person({ name: "Jose Peres" }))).toEqual({ ok: true });
  });

  it("makes no second record when one of the name, with its accents in another case, is made as the answer is applied", async () => {
    const id = await given(admin);
    const insert = (name: string, code: string) => async () =>
      void (await env.DB.prepare("INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'x', 'person', 1, 1)").bind(code, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, code, name).run());
    expect(await answer(id, admin, person({ name: "JOSÉ PÉREZ" }), racingDb(insert("José Pérez", "ne-acc001")))).toMatchObject({ ok: false, reason: "record_exists" });
    await env.DB.prepare("DELETE FROM entities").run();
    // A name SQLite cannot fold, made meanwhile: the answer is asked for again.
    expect(await answer(id, admin, person({ name: "JOSÉ PÉREZ" }), racingDb(insert("Someone őlse", "ne-acc002")))).toMatchObject({ ok: false, reason: "record_changed" });
    expect((await task(id))!.state).toBe("assigned");
    // One renamed to it is seen too.
    const rename = racingDb(async () => void (await env.DB.prepare("UPDATE entities SET display_name = 'josé pérez', updated_at = 2").run()));
    expect(await answer(id, admin, person({ name: "JOSÉ PÉREZ" }), rename)).toMatchObject({ ok: false, reason: "record_exists" });
    await env.DB.prepare("UPDATE entities SET display_name = 'Someone else'").run();
    // Another person with accents in the name, made meanwhile, does not stop it.
    expect(await answer(id, admin, person({ name: "JOSÉ PÉREZ" }), racingDb(insert("Íñigo Núñez", "ne-acc003")))).toEqual({ ok: true });
  });

  it("is not held back by the person changed last, whose name SQLite cannot fold", async () => {
    const insert = (name: string, code: string, at: number) =>
      env.DB.prepare("INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'x', 'person', 1, ?)").bind(code, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, code, name, at).run();
    await insert("Another person", "ne-acc001", 5);
    await insert("O’Neill", "ne-acc002", 9);
    await insert("O’Brien", "ne-acc003", 9);
    // One renamed meanwhile, to the version of those two, is still compared.
    const id = await given(admin);
    const rename = racingDb(async () => void (await env.DB.prepare("UPDATE entities SET display_name = 'José', updated_at = 9 WHERE id = 'ne-acc001'").run()));
    expect(await answer(id, admin, person({ name: "JOSÉ" }), rename)).toMatchObject({ ok: false, reason: "record_exists" });
    await env.DB.prepare("UPDATE entities SET display_name = 'Another person' WHERE id = 'ne-acc001'").run();
    expect(await answer(id, admin, person({ name: "José" }))).toEqual({ ok: true });
  });

  it("is neither submitted nor reviewed by someone who has become a volunteer", async () => {
    const id = await given(w.cat);
    const now = { ...w.cat, standing: "volunteer" as const };
    expect(await answer(id, now, { answer: "topic", name: "Fasting" })).toMatchObject({ ok: false, reason: "not_for_volunteers" });
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(w.vol.userId, id).run();
    expect(await answer(id, w.cat, { answer: "topic", name: "Fasting" })).toEqual({ ok: true });
    expect(await task(id)).toMatchObject({ state: "in_review", reviewerId: null });
    const reviewer = { ...w.vol, leadOf: new Set([(await task(id))!.projectId]) };
    expect(await approveTask(ctx(reviewer), { taskId: id, expectedWriteId: await writeIdOf(id) })).toMatchObject({ ok: false });
  });

  it("has one project in a workspace, however many ask for it at once", async () => {
    const made = await Promise.all([1, 2, 3].map(() => ensureStandingProject(db(), { id: DEFAULT_TEST_TENANT_ID, name: "X" }, w.memberAdminReviewer.userId, { mark: STANDING_HEADINGS })));
    expect(new Set(made.map((p) => p.id)).size).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM projects WHERE json_extract(settings, '$.standing') = 'headings'")).toBe(1);
  });

  it("filed twice at the same moment under one id, is one task", async () => {
    const id = crypto.randomUUID();
    const input = { heading: { heading: "Fasting", proposedType: "topic" as const }, load: "Test index", id, quotations: [{ text: "Fasting, 12" }] };
    const race = racingDb(async () => void (await fileHeadingTask(ctx(null), input)));
    expect(await fileHeadingTask(ctx(null, race), input)).toEqual({ ok: true, taskId: id, existing: true });
    expect(await count("SELECT COUNT(*) AS n FROM comments WHERE task_id = ?", id)).toBe(1);
  });

  it("another workspace reads neither the heading nor its label, and cannot answer it", async () => {
    const id = await given(admin);
    const other = envCtx({ ...admin, tenantId: SECOND_TEST_TENANT_ID }, { kinds: TASK_KINDS, tenant: { id: SECOND_TEST_TENANT_ID } });
    expect((await headingKind.labelSubjects!(db(), SECOND_TEST_TENANT_ID, [id])).size).toBe(0);
    expect((await headingKind.labelSubjects!(db(), DEFAULT_TEST_TENANT_ID, [id])).get(id)).toEqual({ label: "Test, Ana", code: "TEST 1" });
    expect(await headingKind.readSubject(db(), other.tenant, { type: "heading", id })).toBeNull();
    expect(await submitTask(other, { taskId: id, result: { answer: "topic", name: "X" }, expectedWriteId: await writeIdOf(id) })).toMatchObject({ ok: false });
    // The id of another workspace's heading is not taken for one of this workspace's.
    expect(await fileHeadingTask(other, { heading: { heading: "X", proposedType: "topic" }, load: "Test index", id }).catch(() => ({ ok: false }))).toMatchObject({ ok: false });
    expect(await count("SELECT COUNT(*) AS n FROM heading_tasks")).toBe(1);
  });
});

// @version v0.12.0
