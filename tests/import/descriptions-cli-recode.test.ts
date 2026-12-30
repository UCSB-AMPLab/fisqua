/**
 * Tests — changing reference codes from the command line
 *
 * This suite pins the `recode-description` operation of the descriptions
 * change file (`scripts/lib/descriptions-cli/recode.ts`), run end to end
 * against an in-memory database (`./descriptions-cli-world.ts`) that
 * holds the per-tenant unique index on the code:
 *
 *   - two records exchange codes, a chain of three moves along, a parent
 *     is recoded with its children, and sixty records go in one file
 *     with every statement under D1's limit;
 *   - the record keeps everything but its code, version and former codes,
 *     has one changelog row, and the full-text index finds it by its new
 *     code; the descriptions of the federation that record one of the
 *     codes as a former one take a new version, once, and no other does;
 *   - a second run writes nothing, a record that has the new code for
 *     another reason is refused, and a second file exchanges the codes
 *     back without repeating a former code;
 *   - a code taken by another record is refused at the plan, and one
 *     taken after it stops the SQL file whole;
 *   - a code another record has as a former one is not recorded again;
 *   - a record an entry was promoted to is refused, and so is a record
 *     without a parent given the code of one in another workspace of the
 *     federation, both also in the SQL file;
 *   - each refusal of a row, of a mixed file, of a code copied in another
 *     table and of a preservation object linked to nothing; the line
 *     printed for a linked object.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { descriptionJournalId } from "../../scripts/lib/descriptions-cli/run";
import { CODE_COPIES } from "../../scripts/lib/descriptions-cli/recode";
import { NOW, OLD, TENANT, all, database, reasons, run, seed, snapshot, statuses, urlOf, uuid, type Cells, type Seed } from "./descriptions-cli-world";

const A: Seed = { id: uuid(1), reference_code: "co-test-001", title: "Test volume 1", local_identifier: "test-001", position: 0, iiif_manifest_url: urlOf("co-test-001") };
const B: Seed = { id: uuid(2), reference_code: "co-test-002", title: "Test volume 2", local_identifier: "test-002", position: 1 };
const C: Seed = { id: uuid(3), reference_code: "co-test-003", title: "Test volume 3", position: 2 };
const recode = (d: Seed, to: string, over: Cells = {}): Cells => ({
  op: "recode-description", fisqua_id: String(d.id), reference_code: String(d.reference_code), new_code: to, changelog_note: "Test exchange", ...over,
});
const exchange = [recode(A, "co-test-002"), recode(B, "co-test-001")];
const row = (db: DatabaseSync, d: Seed) => all(db, `SELECT * FROM descriptions WHERE id = '${d.id}'`)[0];
const codes = (db: DatabaseSync, ...ds: Seed[]) => ds.map((d) => row(db, d).reference_code);
const former = (code: string) => ({ provider: "former-reference-code", id: code });

describe("recode-description", () => {
  it("exchanges the codes of two records and changes nothing else of them", async () => {
    const db = database([A, B, C]);
    const before = row(db, A);
    const { report } = await run(db, exchange, { apply: true });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(codes(db, A, B, C)).toEqual(["co-test-002", "co-test-001", "co-test-003"]);
    expect(row(db, A)).toEqual({
      ...before, reference_code: "co-test-002", legacy_ids: JSON.stringify([former("co-test-001")]), updated_at: NOW, updated_by: "user_001",
    });
    expect(row(db, C).updated_at).toBe(OLD);
    const logs = all(db, `SELECT * FROM changelog WHERE record_id = '${A.id}'`);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ id: await descriptionJournalId(TENANT, "test-changes.csv", String(A.id)), kind: "update", note: "Test exchange", run_id: null, user_id: "user_001" });
    expect(JSON.parse(logs[0].diff)).toEqual({
      referenceCode: { old: "co-test-001", new: "co-test-002" },
      legacyIds: { old: "[]", new: JSON.stringify([former("co-test-001")]) },
    });
    expect(all(db, `SELECT d.id FROM descriptions_fts f JOIN descriptions d ON d.rowid = f.rowid WHERE f.reference_code MATCH '"co-test-002"'`)).toEqual([{ id: A.id }]);
  });

  it("writes nothing when the file is run again", async () => {
    const db = database([A, B]);
    await run(db, exchange, { apply: true });
    const before = snapshot(db);
    const again = await run(db, exchange, { apply: true });
    expect(again.report.outcome).toBe("nothing to write");
    expect(statuses(again.report)).toEqual(["already updated", "already updated"]);
    expect(again.applied).toEqual([]);
    expect(snapshot(db)).toBe(before);
    // The new code without this file's changelog row is no evidence that the file wrote it.
    const other = await run(db, exchange, { file: "other.csv" });
    expect(reasons(other.report)).toMatch(/line 2: .* has the code co-test-002 already, and this file's changelog does not record that it was changed from co-test-001/);
    // A file changed after it was applied is refused whole.
    seed(db, C);
    expect(reasons((await run(db, [...exchange, recode(C, "co-test-004")])).report)).toMatch(/applied before and has changed since/);
  });

  it("exchanges the codes back in another file, and keeps each former code once", async () => {
    const db = database([A, B]);
    await run(db, exchange, { apply: true });
    const back = [recode({ ...A, reference_code: "co-test-002" }, "co-test-001"), recode({ ...B, reference_code: "co-test-001" }, "co-test-002")];
    const { report } = await run(db, back, { apply: true, file: "back.csv" });
    expect(report.outcome).toBe("verified");
    expect(codes(db, A, B)).toEqual(["co-test-001", "co-test-002"]);
    // Each code each record leaves is a former code of the other already.
    expect([A, B].map((d) => JSON.parse(row(db, d).legacy_ids))).toEqual([[former("co-test-001")], [former("co-test-002")]]);
    // Forward again: each record has its own code recorded already, so legacy_ids stays as it is.
    const third = await run(db, exchange, { apply: true, file: "third.csv" });
    expect(third.report.outcome).toBe("verified");
    expect(third.log.filter((l) => l.includes("former codes"))).toEqual([]);
    expect(JSON.parse(row(db, A).legacy_ids)).toEqual([former("co-test-001")]);
    const diffs = all(db, `SELECT diff FROM changelog WHERE record_id = '${A.id}'`).map((l) => Object.keys(JSON.parse(l.diff)));
    expect(diffs.sort((x, y) => x.length - y.length)[0]).toEqual(["referenceCode"]);
  });

  it("keeps the other entries of legacy_ids, and a former code recorded already", async () => {
    const legacy = `[ {"provider":"test","id":"x-1"}, ${JSON.stringify(former("co-test-001"))} ]`;
    const db = database([{ ...A, legacy_ids: legacy }, B]);
    const { report } = await run(db, exchange, { apply: true });
    expect(report.outcome).toBe("verified");
    expect(row(db, A).legacy_ids).toBe(legacy);
  });

  it("does not record a code another record of the federation has as a former one, and says so", async () => {
    const db = database([A, B]);
    await run(db, exchange, { apply: true });
    // B has the code A left, which A records: B moves on without recording it too.
    const on = await run(db, [recode({ ...B, reference_code: "co-test-001" }, "co-test-005")], { apply: true, file: "on.csv" });
    expect(on.report.outcome).toBe("verified");
    expect(JSON.parse(row(db, A).legacy_ids)).toEqual([former("co-test-001")]);
    expect(JSON.parse(row(db, B).legacy_ids)).toEqual([former("co-test-002")]);
    expect(on.log).toContain(`  co-test-001 becomes co-test-005: co-test-001 is not added to its former codes, because co-test-002 (${A.id}) has it already; later publications will not refresh a manifest at the address made from co-test-001`);
    expect([...on.written.values()].join()).toContain("later publications will not refresh a manifest at the address made from co-test-001");
    expect(on.report.recodes[0].recordedBy).toEqual({ id: A.id, code: "co-test-002" });
    // The federation is published together: the same holds for a record of another of its workspaces.
    const abroad = { ...B, legacy_ids: JSON.stringify([former("co-test-001")]) };
    const other = database([A, { ...abroad, tenant_id: "t-2" }]);
    const second = await run(other, [recode(A, "co-test-005")], { apply: true });
    expect(second.report.outcome).toBe("verified");
    expect(row(other, A).legacy_ids).toBe(row(database([A]), A).legacy_ids);
    expect(second.report.recodes[0].recordedBy).toEqual({ id: B.id, code: "co-test-002" });
    // The same code recorded in another federation, or in text that is no list, is no obstacle.
    const apart = database([A, { ...abroad, tenant_id: "t-3" }, { ...C, legacy_ids: '{"former-reference-code": 1' }]);
    expect((await run(apart, [recode(A, "co-test-005")], { apply: true })).report.outcome).toBe("verified");
    expect(JSON.parse(row(apart, A).legacy_ids)).toEqual([former("co-test-001")]);
  });

  it("refuses a record an entry was promoted to, at the plan and in the SQL file", async () => {
    const promote = `INSERT INTO entries VALUES ('en-1', '${A.id}')`;
    const db = database([A, B]);
    db.exec(promote);
    expect(reasons((await run(db, exchange)).report)).toMatch(/^test-changes.csv line 2: an entry in cataloguing was promoted to co-test-001, .*$/);
    const later = database([A, B]);
    await expect(run(later, exchange, { apply: true, beforeApply: (d) => d.exec(promote) })).rejects.toThrow(/malformed JSON/);
    expect(codes(later, A, B)).toEqual(["co-test-001", "co-test-002"]);
  });

  it("refuses a record without a parent the code of one in another workspace of the federation", async () => {
    const abroad: Seed = { ...C, tenant_id: "t-2", reference_code: "co-test-009" };
    const db = database([A, abroad]);
    expect(reasons((await run(db, [recode(A, "co-test-009")])).report)).toMatch(/co-test-001 has no parent, and the new code co-test-009 is that of a description without a parent in other/);
    const later = database([A]);
    await expect(run(later, [recode(A, "co-test-009")], { apply: true, beforeApply: (d) => seed(d, abroad) })).rejects.toThrow(/malformed JSON/);
    expect(codes(later, A)).toEqual(["co-test-001"]);
    // A record with a parent on either side is no obstacle, nor is a workspace of another federation.
    const child = (d: Seed, parent: Seed): Seed => ({ ...d, parent_id: parent.id });
    const under = database([B, child(A, B), abroad]);
    expect((await run(under, [recode(A, "co-test-009")], { apply: true })).report.outcome).toBe("verified");
    const root: Seed = { ...B, tenant_id: "t-2", reference_code: "co-test-root" };
    expect((await run(database([A, root, child(abroad, root)]), [recode(A, "co-test-009")], { apply: true })).report.outcome).toBe("verified");
    const apart = database([A, abroad]);
    apart.exec("UPDATE tenants SET federation_id = NULL WHERE id = 't-2'");
    expect((await run(apart, [recode(A, "co-test-009")], { apply: true })).report.outcome).toBe("verified");
  });

  it("moves a chain of records along, each to the next one's code", async () => {
    const db = database([A, B, C]);
    const { report } = await run(db, [recode(A, "co-test-002"), recode(B, "co-test-003"), recode(C, "co-test-004")], { apply: true });
    expect(report.outcome).toBe("verified");
    expect(codes(db, A, B, C)).toEqual(["co-test-002", "co-test-003", "co-test-004"]);
  });

  it("recodes parents with their children, which stay under them", async () => {
    const child = (n: number, parent: Seed): Seed => ({
      id: uuid(10 + n), reference_code: `${parent.reference_code}-d001`, title: `Test document ${n}`, parent_id: parent.id, depth: 1,
      path_cache: `${parent.id}/${uuid(10 + n)}`, root_description_id: parent.id,
    });
    const [a1, b1] = [child(1, A), child(2, B)];
    const db = database([{ ...A, child_count: 1 }, { ...B, child_count: 1 }, a1, b1]);
    const { report } = await run(db, [...exchange, recode(a1, "co-test-002-d001"), recode(b1, "co-test-001-d001")], { apply: true });
    expect(report.outcome).toBe("verified");
    expect(codes(db, A, B, a1, b1)).toEqual(["co-test-002", "co-test-001", "co-test-002-d001", "co-test-001-d001"]);
    expect(row(db, a1)).toMatchObject({ parent_id: A.id, path_cache: a1.path_cache, root_description_id: A.id });
    expect(row(db, A)).toMatchObject({ child_count: 1, updated_at: NOW });
  });

  it("recodes sixty records in one file, every statement within the limit", async () => {
    const many: Seed[] = Array.from({ length: 60 }, (_, i) => ({
      id: uuid(100 + i), reference_code: `co-test-many-${String(i).padStart(3, "0")}`, title: `Test volume ${i}`, scope_content: "Test text. ".repeat(500),
    }));
    const db = database(many);
    // Each takes the code of the next, and the last that of the first.
    const rows = many.map((d, i) => recode(d, String(many[(i + 1) % 60].reference_code)));
    const { report, applied } = await run(db, rows, { apply: true });
    expect(report.outcome).toBe("verified");
    expect(codes(db, ...many)).toEqual(rows.map((r) => r.new_code));
    expect(Math.max(...applied[0].map((s) => Buffer.byteLength(s)))).toBeLessThan(100_000);
    expect(all(db, "SELECT count(*) AS n FROM changelog")[0].n).toBe(60);
  });

  it("moves the version of the other descriptions that record one of the codes as a former one", async () => {
    const holder = (n: number, code: string, tenant = TENANT): Seed => ({ id: uuid(n), reference_code: `co-test-h${n}`, title: `Test holder ${n}`, tenant_id: tenant, legacy_ids: JSON.stringify([former(code)]) });
    const [old, next, abroad, none] = [holder(20, "co-test-001"), holder(21, "co-test-009"), holder(22, "co-test-009", "t-2"), holder(23, "co-test-777")];
    // The record recoded also records a code of the file: it takes the one version its own write gives it.
    const db = database([{ ...A, legacy_ids: JSON.stringify([former("co-test-009")]) }, old, next, abroad, none]);
    const { report } = await run(db, [recode(A, "co-test-009")], { apply: true });
    expect(report.outcome).toBe("verified");
    expect([old, next, abroad, none].map((d) => row(db, d).updated_at)).toEqual([NOW, NOW, NOW, OLD]);
    expect(row(db, A).updated_at).toBe(NOW);
    // co-test-001 is a former code of the first holder already, so the record does not take it.
    expect(JSON.parse(row(db, A).legacy_ids)).toEqual([former("co-test-009")]);
  });

  it("refuses a code another record has at the plan, and stops the SQL file when one is taken after it", async () => {
    const db = database([A, B]);
    expect(reasons((await run(db, [recode(A, "co-test-002")])).report)).toMatch(/line 2: the new code co-test-002 is the code of .*0002, which this file does not recode/);
    // The same code in another workspace is no obstacle for a record with a parent there.
    seed(db, { ...C, tenant_id: "t-2", reference_code: "co-test-root" });
    seed(db, { ...C, id: uuid(5), tenant_id: "t-2", reference_code: "co-test-009", parent_id: C.id });
    expect(reasons((await run(db, [recode(A, "co-test-009")])).report)).toBe("");
    let taken = "";
    await expect(run(db, [recode(A, "co-test-005"), recode(B, "co-test-001")], {
      apply: true,
      beforeApply: (d) => {
        seed(d, { ...C, id: uuid(9), reference_code: "co-test-005" });
        taken = snapshot(d);
      },
    })).rejects.toThrow(/malformed JSON/);
    expect(snapshot(db)).toBe(taken);
  });

  it("stops the SQL file when a record of the file changes, or a copy of its code is made, after the plan", async () => {
    for (const change of [
      `UPDATE descriptions SET updated_at = updated_at + 1 WHERE id = '${A.id}'`,
      `INSERT INTO volumes (id, tenant_id, reference_code, description_id) VALUES ('v', '${TENANT}', 'x', '${A.id}')`,
      `INSERT INTO capture_deliveries VALUES ('v', '${TENANT}', 'co-test-002')`,
      `INSERT INTO preservation_objects VALUES ('o', '${TENANT}', 'co-test-object', 'co-test-002', NULL)`,
    ]) {
      const db = database([A, B]);
      await expect(run(db, exchange, { apply: true, beforeApply: (d) => d.exec(change) })).rejects.toThrow(/malformed JSON/);
      expect(codes(db, A, B)).toEqual(["co-test-001", "co-test-002"]);
      expect(all(db, "SELECT * FROM changelog")).toEqual([]);
    }
  });

  it("refuses a row that does not hold", async () => {
    const db = database([A, B, { ...C, legacy_ids: "{}" }, { ...C, id: uuid(4), tenant_id: "t-2", reference_code: "co-test-004" }]);
    const refused = async (rows: Cells[]) => reasons((await run(db, rows)).report);
    expect(await refused([recode({ ...A, id: uuid(99) }, "co-test-009")])).toMatch(/no description of neogranadina has the id/);
    expect(await refused([recode({ ...A, id: uuid(4) }, "co-test-009")])).toMatch(/no description of neogranadina has the id/);
    expect(await refused([recode({ ...A, reference_code: "co-test-008" }, "co-test-009")])).toMatch(/is co-test-001, not co-test-008/);
    expect(await refused([recode(A, "co-test-001")])).toMatch(/is the present one/);
    expect(await refused([recode(A, "co test:009")])).toMatch(/does not match the reference-code pattern/);
    expect(await refused([recode(A, "")])).toMatch(/new_code is blank/);
    expect(await refused([recode(A, "co-test-008"), recode(A, "co-test-009")])).toMatch(/line 3: .* is recoded again \(line 2\)/);
    expect(await refused([recode(A, "co-test-009"), recode(B, "co-test-009")])).toMatch(/line 3: the new code co-test-009 is given again \(line 2\)/);
    expect(await refused([recode(C, "co-test-009")])).toMatch(/legacy_ids of co-test-003 is not a JSON list/);
    expect(await refused([recode(A, "co-test-009", { title: "Test" })])).toMatch(/fills only its own columns; this one gives title/);
  });

  it("refuses a file that holds another operation beside it, naming the line", async () => {
    const db = database([A, B, C]);
    const { report } = await run(db, [recode(A, "co-test-009"), { op: "", reference_code: "co-test-003", field: "title", current_value: "Test volume 3", new_value: "Test" }]);
    expect(report.outcome).toBe("refused");
    expect(reasons(report)).toBe("test-changes.csv line 3: a file with recode-description rows (line 2) holds no other operation; put this update-field row in another file");
  });

  it("refuses a record whose code is copied elsewhere, by its id or by either code", async () => {
    for (const { table, what, byId, byCode } of CODE_COPIES) {
      const refusedWith = async (column: string, value: string, tenant = TENANT) => {
        const db = database([A, B]);
        const values: Record<string, string> = { ...(table === "pending_manifests" ? {} : { id: "copy" }), tenant_id: tenant, [column]: value };
        db.prepare(`INSERT INTO ${table} (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).run(...Object.values(values));
        return reasons((await run(db, [recode(A, "co-test-009")])).report);
      };
      if (byId) expect(await refusedWith("description_id", String(A.id))).toContain(`${what} is of this record`);
      if (byCode) {
        expect(await refusedWith("reference_code", "co-test-001")).toContain(`${what} has the code co-test-001`);
        expect(await refusedWith("reference_code", "co-test-009")).toContain(`${what} has the code co-test-009`);
        expect(await refusedWith("reference_code", "co-test-001", "t-2")).toBe("");
      }
    }
  });

  it("allows a linked preservation object, which the plan names, and refuses one linked to nothing", async () => {
    const db = database([A, B]);
    const object = db.prepare("INSERT INTO preservation_objects VALUES (?, ?, ?, ?, ?)");
    object.run("o-1", TENANT, "co-test/co-test-001", "co-test-001", String(A.id));
    const { report, log } = await run(db, exchange, { apply: true });
    expect(report.outcome).toBe("verified");
    expect(log.filter((l) => l.includes("preservation object"))).toEqual([
      "  co-test-001 becomes co-test-002: its preservation object keeps its id, co-test/co-test-001, and its registered code, co-test-001",
    ]);
    expect(all(db, "SELECT reference_code, description_id FROM preservation_objects")).toEqual([{ reference_code: "co-test-001", description_id: A.id }]);
    object.run("o-2", TENANT, "co-test/co-test-009", "co-test-009", null);
    const loose = await run(db, [recode({ ...A, reference_code: "co-test-002" }, "co-test-009")], { file: "loose.csv" });
    expect(reasons(loose.report)).toMatch(/the preservation object co-test\/co-test-009, registered under co-test-009, is linked to no description; link it first/);
  });

  it("needs its columns in the header", async () => {
    await expect(run(database([A]), [{ op: "recode-description", reference_code: "co-test-001" }])).rejects.toThrow(/missing columns fisqua_id, new_code/);
  });
});

// @version v0.12.0
