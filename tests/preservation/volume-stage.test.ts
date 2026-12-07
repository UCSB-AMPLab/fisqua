/**
 * Tests — the preservation stage of a volume
 *
 * This suite pins `preservationStageOf`, the rule that says whether a
 * description's OCFL object is registered or preserved, and
 * `readPreservationStages`, the batch read keyed by description id that
 * the volume board runs. A description with no object, or whose object
 * is withdrawn, is `none`, with neither mark. A present copy counts
 * toward `preserved` when its latest full fixity check passed and it is
 * not behind the object's head, whether the ledger now calls it ok, due
 * or overdue; the object is `preserved` when
 * such copies meet the federation's copy policy and no present copy is
 * failing or never checked. A stale copy does not count and does not
 * hold the object back. `overdue` is any present copy the ledger calls
 * overdue; `failing` any present copy it calls failing. Copies that are
 * missing or retired are not read into either.
 *
 * The read sees only the object linked to an asked description in that
 * description's workspace, takes the federation's stored policy, reads
 * objects and copies in a fixed number of statements whatever the
 * number of descriptions, each on an index led by the ids it is given,
 * takes each copy's latest check from the copy's row and never reads the
 * events, and writes nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_FEDERATION_ID as F,
  DEFAULT_TEST_TENANT_ID as T,
  SECOND_TEST_TENANT_ID as OTHER_T,
} from "../helpers/db";
import { seedRepository, seedDescription } from "../helpers/project-volumes";
import { recordingD1, isWrite } from "../helpers/recording-d1";
import { DAY_MS, type LedgerCopy, type LedgerEvent, type LedgerObject } from "../../app/lib/preservation/ledger";
import { DEFAULT_PRESERVATION_POLICY } from "../../app/lib/preservation/policy";
import { recordLatestCheckSql } from "../../app/lib/preservation/copy-status-sql";
import {
  CHECK_PAGE,
  preservationStageOf,
  readPreservationStages,
} from "../../app/lib/preservation/volume-stage.server";

const NOW = 1_800_000_000_000;
const policy = DEFAULT_PRESERVATION_POLICY;

const object: LedgerObject = { id: "o1", headVersion: 2, state: "active" };
const copy = (
  id: string,
  locationType: LedgerCopy["locationType"],
  role: LedgerCopy["role"] = "offsite",
  extra: Partial<LedgerCopy> = {},
): LedgerCopy => ({ id, objectId: "o1", locationType, role, state: "present", headVersionSeen: 2, ...extra });
const check = (copyId: string, result: "pass" | "fail" | "partial", at = NOW - DAY_MS, extra: Partial<LedgerEvent> = {}): LedgerEvent => ({
  id: crypto.randomUUID(),
  copyId,
  kind: "fixity-check",
  result,
  method: "ocfl-validate",
  origin: "run",
  occurredAt: at,
  recordedAt: at,
  ...extra,
});

const three = [copy("c1", "b2", "canonical"), copy("c2", "dropbox"), copy("c3", "nas", "local")];
const allPassed = [check("c1", "pass"), check("c2", "pass"), check("c3", "pass")];

describe("preservationStageOf", () => {
  it("is none for a description with no object", () => {
    expect(preservationStageOf(null, [], [], policy, NOW)).toEqual({ stage: "none", overdue: false, failing: false });
  });

  it("is none, with neither mark, for a withdrawn object", () => {
    const withdrawn: LedgerObject = { ...object, state: "withdrawn" };
    const events = [check("c1", "fail"), check("c2", "pass", NOW - 200 * DAY_MS), check("c3", "pass")];
    expect(preservationStageOf(withdrawn, three, events, policy, NOW)).toEqual({ stage: "none", overdue: false, failing: false });
  });

  it("is preserved when the passed copies meet the policy", () => {
    expect(preservationStageOf(object, three, allPassed, policy, NOW)).toEqual({ stage: "preserved", overdue: false, failing: false });
  });

  it("is registered with only the canonical copy, or with two copies under a policy of three", () => {
    expect(preservationStageOf(object, three.slice(0, 1), allPassed, policy, NOW).stage).toBe("registered");
    expect(preservationStageOf(object, three.slice(0, 2), allPassed, policy, NOW).stage).toBe("registered");
  });

  it("is registered when three copies share one location type", () => {
    const sameType = [copy("c1", "b2", "canonical"), copy("c2", "b2"), copy("c3", "b2", "local")];
    expect(preservationStageOf(object, sameType, allPassed, policy, NOW).stage).toBe("registered");
  });

  it("is registered while a present copy is never checked, even when the others meet the policy", () => {
    const four = [...three, copy("c4", "glacier", "offline")];
    expect(preservationStageOf(object, four, allPassed, policy, NOW)).toEqual({ stage: "registered", overdue: false, failing: false });
  });

  it("is registered and failing when a present copy's latest check failed or was partial", () => {
    for (const result of ["fail", "partial"] as const) {
      const four = [...three, copy("c4", "glacier", "offline")];
      const events = [...allPassed, check("c4", "pass", NOW - 2 * DAY_MS), check("c4", result)];
      expect(preservationStageOf(object, four, events, policy, NOW)).toEqual({ stage: "registered", overdue: false, failing: true });
    }
  });

  it("does not count a stale copy, and a stale copy does not hold the object back", () => {
    const staleThird = [copy("c1", "b2", "canonical"), copy("c2", "dropbox"), copy("c3", "nas", "local", { headVersionSeen: 1 })];
    expect(preservationStageOf(object, staleThird, allPassed, policy, NOW).stage).toBe("registered");
    const withFourth = [...staleThird, copy("c4", "glacier", "offline")];
    expect(preservationStageOf(object, withFourth, [...allPassed, check("c4", "pass")], policy, NOW).stage).toBe("preserved");
  });

  it("counts a copy that has verified no version yet when its latest check passed", () => {
    const unseen = [copy("c1", "b2", "canonical", { headVersionSeen: null }), copy("c2", "dropbox"), copy("c3", "nas", "local")];
    expect(preservationStageOf(object, unseen, allPassed, policy, NOW).stage).toBe("preserved");
  });

  it("counts a due copy without marking it overdue", () => {
    // The Dropbox copy's interval is 90 days; its pass is 100 days old.
    const events = [check("c1", "pass"), check("c2", "pass", NOW - 100 * DAY_MS), check("c3", "pass")];
    expect(preservationStageOf(object, three, events, policy, NOW)).toEqual({ stage: "preserved", overdue: false, failing: false });
  });

  it("counts an overdue copy and marks the object overdue", () => {
    // The Dropbox copy's pass is more than two intervals of 90 days old.
    const events = [check("c1", "pass"), check("c2", "pass", NOW - 200 * DAY_MS), check("c3", "pass")];
    expect(preservationStageOf(object, three, events, policy, NOW)).toEqual({ stage: "preserved", overdue: true, failing: false });
  });

  it("marks overdue on a registered object too", () => {
    const events = [check("c1", "pass", NOW - 800 * DAY_MS)];
    expect(preservationStageOf(object, three.slice(0, 1), events, policy, NOW)).toEqual({ stage: "registered", overdue: true, failing: false });
  });

  it("leaves missing and retired copies out of the stage and both marks", () => {
    const gone = [copy("c4", "glacier", "offline", { state: "missing" }), copy("c5", "other", "offline", { state: "retired" })];
    const events = [...allPassed, check("c4", "fail"), check("c5", "pass", NOW - 2000 * DAY_MS)];
    expect(preservationStageOf(object, [...three, ...gone], events, policy, NOW)).toEqual({ stage: "preserved", overdue: false, failing: false });
    expect(preservationStageOf(object, [three[0], ...gone], events, policy, NOW).stage).toBe("registered");
  });

  it("does not take a check that hashed only the head version of v2 as the copy's pass", () => {
    const events = [check("c1", "pass"), check("c2", "pass"), check("c3", "pass", NOW - DAY_MS, { hashedScope: "head_version", version: 2 })];
    expect(preservationStageOf(object, three, events, policy, NOW).stage).toBe("registered");
  });

  it("follows the policy it is given", () => {
    const two = { ...policy, minCopies: 2, minLocationTypes: 2 };
    expect(preservationStageOf(object, three.slice(0, 2), allPassed, two, NOW).stage).toBe("preserved");
  });
});

describe("readPreservationStages", () => {
  let repo: string, desc: string, bare: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  const run = (sqlText: string, ...binds: unknown[]) => env.DB.prepare(sqlText).bind(...binds).run();
  const SHA = "a".repeat(64);
  let serial = 0;

  /** An OCFL object of `versions` versions in `tenantId`, linked to `descriptionId`. */
  async function objectRow(tenantId: string, code: string, descriptionId: string | null, versions = 1): Promise<string> {
    const id = `o-${++serial}`;
    await run(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, description_id, unit_kind, head_version, inventory_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'tomo', ?, ?, 1, 1)",
      id, F, tenantId, `co-test/${code}-${serial}`, code, descriptionId, versions, SHA,
    );
    for (let n = 1; n <= versions; n++) {
      await run(
        "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) VALUES (?, ?, ?, '2026-11-01T00:00:00Z', 'v', 1, 1, ?, 1)",
        tenantId, id, n, SHA,
      );
    }
    return id;
  }
  /** A present copy of the object that saw `seen`, with one check of `result` a day ago unless null. */
  async function copyRow(
    tenantId: string,
    objectId: string,
    locationType: string,
    role: string,
    seen: number,
    result: "pass" | "fail" | null = "pass",
  ): Promise<string> {
    const id = `c-${++serial}`;
    await run(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, head_version_seen, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)",
      id, tenantId, objectId, locationType, `loc-${id}`, role, seen,
    );
    if (result) await checkRow(tenantId, objectId, id, result, NOW - DAY_MS);
    return id;
  }
  async function checkRow(tenantId: string, objectId: string, copyId: string, result: "pass" | "fail", at: number, id: string = crypto.randomUUID()) {
    await run(
      "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, copy_id, kind, result, method, origin, occurred_at, recorded_at) VALUES (?, ?, ?, ?, ?, 'fixity-check', ?, 'ocfl-validate', 'run', ?, ?)",
      id, F, tenantId, objectId, copyId, result, at, at,
    );
    // As every writer does, in the check's own batch.
    await env.DB.prepare(recordLatestCheckSql(id)).run();
  }
  async function preservedObject(tenantId: string, code: string, descriptionId: string | null): Promise<string> {
    const o = await objectRow(tenantId, code, descriptionId);
    await copyRow(tenantId, o, "b2", "canonical", 1);
    await copyRow(tenantId, o, "dropbox", "offsite", 1);
    await copyRow(tenantId, o, "nas", "local", 1);
    return o;
  }

  beforeEach(async () => {
    await cleanDatabase();
    repo = await seedRepository();
    desc = await seedDescription({ repositoryId: repo, referenceCode: "co-test-t001" });
    bare = await seedDescription({ repositoryId: repo, referenceCode: "co-test-t002" });
  });

  it("reads the asked description's object, its copies and their checks", async () => {
    const o = await preservedObject(T, "co-test-t001", desc);
    const m = await readPreservationStages(drizzle(env.DB), T, [desc, bare], NOW);
    expect(m.get(desc)).toEqual({ stage: "preserved", overdue: false, failing: false, objectId: o });
    expect(m.get(bare)).toEqual({ stage: "none", overdue: false, failing: false, objectId: null });
  });

  it("reads a withdrawn object as none, naming the object", async () => {
    const o = await preservedObject(T, "co-test-t001", desc);
    await run("UPDATE preservation_objects SET state = 'withdrawn' WHERE id = ?", o);
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toEqual({
      stage: "none", overdue: false, failing: false, objectId: o,
    });
  });

  it("reads an object with only its canonical copy as registered, and a failed copy as failing", async () => {
    const o = await objectRow(T, "co-test-t001", desc);
    await copyRow(T, o, "b2", "canonical", 1);
    await copyRow(T, o, "dropbox", "offsite", 1, "fail");
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toEqual({
      stage: "registered", overdue: false, failing: true, objectId: o,
    });
  });

  it("does not count a copy behind the object's head", async () => {
    const o = await objectRow(T, "co-test-t001", desc, 2);
    await copyRow(T, o, "b2", "canonical", 2);
    await copyRow(T, o, "dropbox", "offsite", 2);
    await copyRow(T, o, "nas", "local", 1);
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toMatchObject({ stage: "registered", failing: false });
  });

  it("takes the federation's stored policy", async () => {
    const o = await objectRow(T, "co-test-t001", desc);
    await copyRow(T, o, "b2", "canonical", 1);
    await copyRow(T, o, "dropbox", "offsite", 1);
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toMatchObject({ stage: "registered" });
    await run("UPDATE federations SET preservation_policy = ? WHERE id = ?", JSON.stringify({ ...policy, minCopies: 2 }), F);
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toMatchObject({ stage: "preserved" });
  });

  it("does not reach an unlinked object or another workspace's, and leaves out another workspace's description", async () => {
    await preservedObject(T, "co-test-t001", null);
    const otherDesc = await seedDescription({ tenantId: OTHER_T, repositoryId: await seedRepository(OTHER_T), referenceCode: "co-test-t001" });
    await preservedObject(OTHER_T, "co-test-t001", otherDesc);
    const m = await readPreservationStages(drizzle(env.DB), T, [desc, otherDesc], NOW);
    expect(m.get(desc)).toEqual({ stage: "none", overdue: false, failing: false, objectId: null });
    expect(m.has(otherDesc)).toBe(false);
  });

  it("takes a copy's latest check however many checks it has", async () => {
    const o = await objectRow(T, "co-test-t001", desc);
    await copyRow(T, o, "b2", "canonical", 1, null);
    const dropbox = await copyRow(T, o, "dropbox", "offsite", 1);
    await copyRow(T, o, "nas", "local", 1);
    // Older failed checks fill the first page by id; the latest check, a
    // pass, sorts last by id.
    const canonical = `c-${serial - 2}`;
    const stmts = [];
    for (let i = 0; i < CHECK_PAGE; i++) {
      stmts.push(
        env.DB.prepare(
          "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, copy_id, kind, result, method, origin, occurred_at, recorded_at) VALUES (?, ?, ?, ?, ?, 'fixity-check', 'fail', 'ocfl-validate', 'run', ?, ?)",
        ).bind(`e-${String(i).padStart(6, "0")}`, F, T, o, canonical, NOW - 10 * DAY_MS - i, NOW - 10 * DAY_MS - i),
      );
    }
    await env.DB.batch(stmts);
    await env.DB.batch(Array.from({ length: CHECK_PAGE }, (_, i) => env.DB.prepare(recordLatestCheckSql(`e-${String(i).padStart(6, "0")}`))));
    await checkRow(T, o, canonical, "pass", NOW - DAY_MS, "z-latest");
    expect(dropbox).toBeTruthy();
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toMatchObject({ stage: "preserved", failing: false });
  });

  it("reads each copy's latest check from the copy's row, never from the events", async () => {
    const o = await objectRow(T, "co-test-t001", desc);
    const ids = [await copyRow(T, o, "b2", "canonical", 1, null), await copyRow(T, o, "dropbox", "offsite", 1, null), await copyRow(T, o, "nas", "local", 1, null)];
    for (const c of ids) {
      await run("UPDATE preservation_copies SET last_check_event_id = ?, last_check_result = 'pass', last_check_at = ?, last_check_recorded_at = ? WHERE id = ?",
        `stored-${c}`, NOW - DAY_MS, NOW - DAY_MS, c);
    }
    expect((await readPreservationStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toEqual({ stage: "preserved", overdue: false, failing: false, objectId: o });
  });

  it("reads in the same number of statements for one description or several, each on an index, and writes nothing", async () => {
    await preservedObject(T, "co-test-t001", desc);
    const more: string[] = [];
    for (let i = 3; i < 8; i++) {
      const d = await seedDescription({ repositoryId: repo, referenceCode: `co-test-t00${i}` });
      await preservedObject(T, `co-test-t00${i}`, d);
      more.push(d);
    }
    const one = recordingD1();
    await readPreservationStages(drizzle(one.db), T, [desc], NOW);
    const many = recordingD1();
    const m = await readPreservationStages(drizzle(many.db), T, [desc, bare, ...more], NOW);
    expect(m.size).toBe(7);
    expect([...m.values()].filter((s) => s.stage === "preserved")).toHaveLength(6);
    expect(many.statements.length).toBe(one.statements.length);
    expect(many.statements.filter((s) => isWrite(s.sql))).toEqual([]);
    expect(many.statements.filter((s) => /preservation_intake_runs|preservation_volume_holders/.test(s.sql))).toEqual([]);

    // Every statement on the registry seeks an index led by the ids it is
    // given (the descriptions', the objects', the copies'), so that it
    // reads only their rows, never a federation's or a workspace's; the
    // plan does not depend on the values bound.
    const led: Record<string, RegExp> = {
      preservation_objects: /^SEARCH preservation_objects USING (COVERING )?INDEX preservation_objects_description_idx \(description_id=\?/,
      preservation_copies: /^SEARCH preservation_copies USING (COVERING )?INDEX preservation_copies_\w+ \((tenant_id=\? AND )?object_id=\?/,
    };
    // No statement reads the ledger's events: each copy's latest check is on its row.
    expect(many.statements.filter((x) => /preservation_events/.test(x.sql))).toEqual([]);
    const registry = many.statements.filter((x) => /from "preservation_(objects|copies|events)"/.test(x.sql));
    expect(registry).toHaveLength(2);
    for (const s of registry) {
      const table = /from "(preservation_\w+)"/.exec(s.sql)![1];
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill(null)).all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail);
      const scans = details.filter((d) => /^SCAN preservation_/.test(d));
      expect({ sql: s.sql, scans }).toEqual({ sql: s.sql, scans: [] });
      expect({ table, details: details.filter((d) => led[table].test(d)).length > 0 ? "led" : details }).toEqual({ table, details: "led" });
    }
  });
});

// @version v0.11.0
