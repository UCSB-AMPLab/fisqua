/**
 * Tests — a second manifest address from the command line
 *
 * This suite pins the address a `set-images` row gives
 * (`scripts/lib/descriptions-cli/given-addresses.ts`), run end to end
 * against an in-memory database and bucket
 * (`./descriptions-cli-world.ts`), when the address made from the
 * record's code stays with the record that had the code before:
 *
 *   - the plan and the report name the suffixed address and the reason,
 *     and the manifest there carries the record's code without a suffix;
 *   - an address that a description, a cataloguing volume, a publication
 *     or a manifest still to be written names, one that holds an object,
 *     one whose suffixed code a description has, and one another row of
 *     the file takes are passed over;
 *   - the row is refused when a record that never had the code, or one of
 *     another workspace, names the address, when no suffix is free, and
 *     when an answer does not tell whether one is;
 *   - a run that stopped is completed by the same file at the same
 *     address, and a second run writes nothing;
 *   - an address taken after the plan stops the run before the first
 *     upload, and in the SQL file.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { BASE, all, database, reasons, run, snapshot, statuses, urlOf, uuid, type Cells, type Seed, type Store } from "./descriptions-cli-world";

const former = (code: string) => JSON.stringify([{ provider: "former-reference-code", id: code }]);
const record = (n: number, code: string, over: Seed = {}): Seed => ({
  id: uuid(n), reference_code: code, title: `Test record ${n}`, scope_content: `Test text ${n}.`, position: n, ...over,
});
/** After an exchange: H had the code of R, and keeps the manifest at the address made from it. */
const H = record(1, "co-test-001", { legacy_ids: former("co-test-002"), iiif_manifest_url: urlOf("co-test-002"), has_digital: 1 });
const R = record(2, "co-test-002", { legacy_ids: former("co-test-001"), has_digital: 0 });
const SOURCE = urlOf("co-test-source");

function manifest(code: string, numbers: number[]) {
  const id = urlOf(code);
  return JSON.stringify({
    id, type: "Manifest", label: { es: ["Test"] },
    items: numbers.map((n) => {
      const canvas = `${id}/canvas/${n}`;
      return { id: canvas, type: "Canvas", height: 15, width: 10, items: [{ id: `${canvas}/page`, type: "AnnotationPage", items: [{
        id: `${canvas}/annotation`, type: "Annotation", motivation: "painting", target: canvas,
        body: { id: `https://iiif.test/test-vol-1/img_000${n}/full/max/0/default.jpg`, type: "Image", height: 15, width: 10, format: "image/jpeg" },
      }] }] };
    }),
  });
}
const store = (...others: string[]): Store =>
  new Map([[SOURCE, manifest("co-test-source", [1, 2, 3])], ...["co-test-002", ...others].map((c): [string, string] => [urlOf(c), manifest(c, [3])])]);
const images = (code: string, n = 1): Cells => ({
  op: "set-images", reference_code: code, images: `TEST_VOL_1-img_000${n}.jpg`, first_image: `TEST_VOL_1-img_000${n}.jpg`, last_image: `TEST_VOL_1-img_000${n}.jpg`,
  n_images: "1", source_manifest: SOURCE, changelog_note: "Test images",
});
const urlNow = (db: DatabaseSync, d: Seed) => all(db, `SELECT iiif_manifest_url AS u FROM descriptions WHERE id = '${d.id}'`)[0].u;
const planned = async (seeds: Seed[], s: Store, sql = "", rows = [images("co-test-002")]) => {
  const db = database(seeds);
  if (sql) db.exec(sql);
  return (await run(db, rows, { store: s })).report;
};

describe("a second manifest address", () => {
  it("is given, with the reason, when the record that had the code keeps the first", async () => {
    const db = database([H, R]);
    const s = store();
    const held = s.get(urlOf("co-test-002"));
    const reason = `co-test-002 is given the address ${urlOf("co-test-002--2")}, because the one made from its code is that of the manifest of co-test-001 (${H.id}), which had the code before`;
    const plan = await run(db, [images("co-test-002")], { store: s });
    expect(reasons(plan.report)).toBe("");
    expect(plan.log).toContain(`  ${reason}`);
    expect([...plan.written.values()].join()).toContain(reason);
    expect(plan.report.manifests).toEqual([expect.objectContaining({ url: urlOf("co-test-002--2"), upload: true, holder: { id: H.id, code: "co-test-001" } })]);

    const written = new Map<string, string>();
    const { report, puts } = await run(db, [images("co-test-002")], { apply: true, store: s, written });
    expect(report.problems).toEqual([]);
    expect(report.outcome).toBe("verified");
    expect(puts).toEqual(["iiif/co-test-002--2/manifest.json"]);
    expect([urlNow(db, H), urlNow(db, R)]).toEqual([urlOf("co-test-002"), urlOf("co-test-002--2")]);
    expect(s.get(urlOf("co-test-002"))).toBe(held);
    const m = JSON.parse(s.get(urlOf("co-test-002--2"))!);
    expect(m.id).toBe(urlOf("co-test-002--2"));
    expect(m.items[0].id).toBe(`${BASE}/iiif/co-test-002--2/canvas/1`);
    expect(m.metadata.find((x: any) => x.label.en[0] === "Reference").value.es).toEqual(["co-test-002"]);
    expect(JSON.stringify([m.metadata, m.homepage, m.seeAlso])).not.toContain("--2");
    const before = snapshot(db);
    for (const w of [written, new Map<string, string>()]) {
      const again = await run(db, [images("co-test-002")], { apply: true, store: s, written: w });
      expect(statuses(again.report)).toEqual(["already updated"]);
      expect(again.puts).toEqual([]);
    }
    expect(snapshot(db)).toBe(before);
  });

  it("leaves a record whose own address nobody names where it was", async () => {
    const report = await planned([{ ...H, iiif_manifest_url: null }, R], new Map([[SOURCE, manifest("co-test-source", [1])]]));
    expect(report.manifests[0].url).toBe(urlOf("co-test-002"));
    expect(report.manifests[0]).not.toHaveProperty("holder");
  });

  it("passes over an address that is named or holds an object", async () => {
    const second = "iiif/co-test-002--2/manifest.json";
    const at = `${BASE}/${second}`;
    const X = record(5, "co-test-005");
    const cases: Array<[string, Seed[], Store, string]> = [
      ["a description", [H, R, { ...X, iiif_manifest_url: `${at}#x`, tenant_id: "t-3" }], store(), ""],
      ["a volume", [H, R], store(), `INSERT INTO volumes (id, tenant_id, reference_code, manifest_url) VALUES ('v', 't-1', 'x', '${at}?v=1')`],
      ["a publication", [H, R], store(), `INSERT INTO pipeline_publications VALUES ('p', 't-2', '${second}', 'published')`],
      ["a waiting write", [H, R, X], store(), `INSERT INTO pending_manifests (description_id, tenant_id, bucket, key_prefix, object_key) VALUES ('${X.id}', 't-1', 'manifests-test', '', '${second}')`],
      ["an object", [H, R], store("co-test-002--2"), ""],
    ];
    for (const [what, seeds, s, sql] of cases) {
      const report = await planned(seeds, s, sql);
      expect(reasons(report), what).toBe("");
      expect(report.manifests[0].url, what).toBe(urlOf("co-test-002--3"));
    }
  });

  it("gives two records of one file two addresses, whichever comes first", async () => {
    // The code of the second is what the suffixed address of the first would be made from.
    const other = record(3, "co-test-002--2", { has_digital: 0 });
    for (const rows of [[images("co-test-002"), images("co-test-002--2", 2)], [images("co-test-002--2", 2), images("co-test-002")]]) {
      const db = database([H, R, other]);
      const { report } = await run(db, rows, { apply: true, store: store() });
      expect(reasons(report)).toBe("");
      expect(report.outcome).toBe("verified");
      expect([urlNow(db, R), urlNow(db, other)]).toEqual([urlOf("co-test-002--3"), urlOf("co-test-002--2")]);
    }
    // Its code is enough, with no row in the file and in any workspace; so is that of one the file creates.
    expect((await planned([H, R, { ...other, tenant_id: "t-2" }], store())).manifests[0].url).toBe(urlOf("co-test-002--3"));
    const create = { op: "create-description", reference_code: "co-test-002--2", parent_code: "co-test-002", description_level: "item", title: "Test item", date_expression: "1682", date_start: "1682", date_end: "1682", extent: "1 folio", scope_content: "Test text." };
    const made = await planned([H, R], store(), "", [images("co-test-002"), create]);
    expect(reasons(made)).toBe("");
    expect(made.manifests[0].url).toBe(urlOf("co-test-002--3"));
    // Both want one that ends the same way: each code has its own holder.
    const H2 = record(4, "co-test-004", { legacy_ids: former("co-test-002--2"), iiif_manifest_url: urlOf("co-test-002--2") });
    const db = database([H, R, H2, other]);
    const { report } = await run(db, [images("co-test-002"), images("co-test-002--2", 2)], { apply: true, store: store("co-test-002--2") });
    expect(report.outcome).toBe("verified");
    expect([urlNow(db, R), urlNow(db, other)]).toEqual([urlOf("co-test-002--3"), urlOf("co-test-002--2--2")]);
    // An address another row gives in a field is taken as well.
    const given = { op: "update-field", fisqua_id: "", reference_code: "co-test-005", field: "iiif_manifest_url", current_value: "", new_value: urlOf("co-test-002--2") };
    expect((await planned([H, R, record(5, "co-test-005")], store(), "", [images("co-test-002"), given])).manifests[0].url).toBe(urlOf("co-test-002--3"));
  });

  it("refuses when the address is that of a record that never had the code, or of another workspace", async () => {
    const message = /line 2: its address .*co-test-002\/manifest\.json is that of the manifest of co-test-001 .*, which does not have co-test-002 among its former codes/;
    for (const over of [{ legacy_ids: "[]" }, { legacy_ids: former("co-test-009") }, { tenant_id: "t-2" }] as Seed[]) {
      expect(reasons(await planned([{ ...H, ...over }, R], store()))).toMatch(message);
    }
    // One of two that name it never had it.
    expect(reasons(await planned([H, R, record(5, "co-test-005", { iiif_manifest_url: `${urlOf("co-test-002")}#x` })], store()))).toMatch(/is that of the manifest of co-test-005/);
  });

  it("refuses when no suffix up to 9 is free, or an answer does not tell", async () => {
    const suffixed = [2, 3, 4, 5, 6, 7, 8, 9].map((n) => `co-test-002--${n}`);
    expect((await planned([H, R], store(...suffixed.slice(0, 7)))).manifests[0].url).toBe(urlOf("co-test-002--9"));
    expect(reasons(await planned([H, R], store(...suffixed)))).toMatch(/stays with co-test-001 .*, which had the code before, and none of co-test-002--2 to co-test-002--9 is free/);
    const { report } = await run(database([H, R]), [images("co-test-002")], { store: store(), answer: (u) => (u === urlOf("co-test-002--2") ? { status: 503 } : undefined) });
    expect(reasons(report)).toMatch(/whether .*co-test-002--2\/manifest\.json is free cannot be told: HTTP 503/);
  });

  it("is given again by the same file after a run that stopped, and not by another file", async () => {
    const db = database([H, R]);
    const s = store();
    const written = new Map<string, string>();
    const rows = [images("co-test-002")];
    await expect(run(db, rows, { apply: true, store: s, written, beforeApply: () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
    expect(s.has(urlOf("co-test-002--2"))).toBe(true);
    expect((await run(db, [images("co-test-002", 2)], { store: s, file: "other.csv", written })).report.manifests[0].url).toBe(urlOf("co-test-002--3"));
    const { report, puts } = await run(db, rows, { apply: true, store: s, written });
    expect(report.outcome).toBe("verified");
    expect(puts).toEqual([]);
    expect(urlNow(db, R)).toBe(urlOf("co-test-002--2"));
  });

  it("stops when the address is named after the plan", async () => {
    const X = record(5, "co-test-005");
    const sql = `UPDATE descriptions SET iiif_manifest_url = '${urlOf("co-test-002--2")}' WHERE id = '${X.id}'`;
    const db = database([H, R, X]);
    const s = store();
    const size = s.size;
    let done = false;
    await expect(run(db, [images("co-test-002")], {
      apply: true, store: s,
      onRead: (d, q) => {
        if (!done && /AS guard/.test(q)) {
          done = true;
          d.exec(sql);
        }
      },
    })).rejects.toThrow(/another description names a manifest the file writes.*nothing was uploaded/);
    expect(s.size).toBe(size);
    const late = database([H, R, X]);
    await expect(run(late, [images("co-test-002")], { apply: true, store: store(), beforeApply: (d) => d.exec(sql) })).rejects.toThrow(/malformed JSON/);
    expect(urlNow(late, R)).toBeNull();
    const renamed = database([H, R, X]);
    await expect(run(renamed, [images("co-test-002")], {
      apply: true, store: store(), beforeApply: (d) => d.exec(`UPDATE descriptions SET reference_code = 'co-test-002--2' WHERE id = '${X.id}'`),
    })).rejects.toThrow(/malformed JSON/);
    expect(urlNow(renamed, R)).toBeNull();
  });
});

// @version v0.12.0
