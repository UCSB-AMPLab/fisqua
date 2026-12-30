/**
 * Tests — replacing published manifests from the command line
 *
 * This suite pins the `update-manifest` operation of the descriptions
 * change file (`scripts/lib/descriptions-cli/replace-manifests.ts`), run
 * end to end against an in-memory database and an in-memory bucket
 * (`./descriptions-cli-world.ts`):
 *
 *   - a row without images keeps the canvases published, in order, and
 *     builds the descriptive fields again, from the record as the file's
 *     field changes leave it; one with images takes the canvases named,
 *     from the record's own present manifest, from another manifest, or
 *     from the present manifest of another row;
 *   - an address made from another code is kept, with the ids under it,
 *     while the fields follow the present code;
 *   - the run keeps the present manifest byte for byte, reports both
 *     SHA-256, uploads before it applies the SQL file, and stops when an
 *     address no longer holds what the plan read or does not read back;
 *   - a run stopped after one upload, or before the SQL file, is
 *     completed by the same file, and a second run writes nothing;
 *   - a file run again builds each row from the copies kept of its
 *     sources at the first run, also when rows take images from each
 *     other in a circle or a source has changed since; copies without
 *     their list, their SHA-256 or their bytes stop the run, a write of
 *     them that fails halfway does not, and an address something else has
 *     written since is refused;
 *   - each refusal, among them a manifest that another description of any
 *     workspace, a volume in cataloguing or a pipeline volume has as its
 *     own, one still to be written in its place, and an apply while a
 *     publication or a manifest refresh is running;
 *   - what is read again before the first upload and before the SQL file;
 *   - 1,020 rows in one file: the reads of the database, the size of the
 *     SQL file and of its largest statement, the fetches open at once,
 *     and the time, none of it growing with the square of the rows.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { manifestText, parseManifest } from "../../scripts/lib/descriptions-cli/manifests";
import {
  BASE, NOW, OLD, REPO_NORIGHTS, all, database, reasons, run, snapshot, statuses, urlOf, uuid, type Cells, type Seed, type Store,
} from "./descriptions-cli-world";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const pad = (n: number) => String(n).padStart(4, "0");
const file = (n: number, volume = "TEST_VOL_1") => `${volume}-img_${pad(n)}.jpg`;

/** A published manifest at the address made from `code`, showing `img_NNNN` of a volume for each number. */
function published(code: string, numbers: number[], segment = "test-vol-1", over: Record<string, unknown> = {}) {
  const id = urlOf(code);
  const at = id.replace(/\/manifest\.json$/, "");
  return {
    "@context": "http://iiif.io/api/presentation/3/context.json", id, type: "Manifest", label: { es: ["Test label before"] }, summary: { es: ["Test summary before"] },
    behavior: ["paged"],
    items: numbers.map((n, i) => {
      const cid = `${at}/canvas/${i + 1}`;
      const image = `https://iiif.test/${segment}/img_${pad(n)}`;
      return {
        id: cid, type: "Canvas", label: { none: [`img ${i + 1}`] }, height: 1500, width: 1000,
        items: [{ id: `${cid}/page`, type: "AnnotationPage", items: [{
          id: `${cid}/annotation`, type: "Annotation", motivation: "painting",
          body: { id: `${image}/full/max/0/default.jpg`, type: "Image", height: 1500, width: 1000, format: "image/jpeg" }, target: cid,
        }] }],
      };
    }),
    ...over,
  };
}
type Manifest = ReturnType<typeof published>;
/** The text a manifest is held as: without a line break at the end, as some published ones are. */
const held = (m: object) => JSON.stringify(m);
const storeOf = (...manifests: Manifest[]): Store => new Map(manifests.map((m) => [m.id, held(m)]));
const at = (store: Store, code: string) => JSON.parse(store.get(urlOf(code))!);
const shown = (m: Manifest) => m.items.map((c) => Number(/img_(\d+)/.exec(c.items[0].items[0].body.id)![1]));

const record = (n: number, code: string, over: Seed = {}): Seed => ({
  id: uuid(n), reference_code: code, title: `Test volume ${n}`, scope_content: `Test text ${n}.`, position: n, has_digital: 1, iiif_manifest_url: urlOf(code), ...over,
});
const A = record(1, "co-test-001");
const B = record(2, "co-test-002");
/** The second record, without a manifest. */
const B2 = record(2, "co-test-002", { iiif_manifest_url: null });
/** The id `record` gives the record of a code, by the number the code ends in. */
const idOf = (code: string) => uuid(Number(/\d+$/.exec(code)?.[0] ?? 1));
const update = (code: string, over: Cells = {}): Cells => ({ op: "update-manifest", fisqua_id: idOf(code), reference_code: code, changelog_note: "Test manifest", ...over });
const withImages = (code: string, files: string[], sources: string[], over: Cells = {}): Cells => update(code, {
  images: files.join(" "), source_manifest: sources.join(" "), first_image: files[0], last_image: files[files.length - 1], n_images: String(files.length), ...over,
});
const row = (db: DatabaseSync, d: Seed) => all(db, `SELECT * FROM descriptions WHERE id = '${d.id}'`)[0];
const diffs = (db: DatabaseSync, d: Seed) => all(db, `SELECT diff FROM changelog WHERE record_id = '${d.id}'`).map((l) => JSON.parse(l.diff));

describe("update-manifest", () => {
  it("keeps the canvases and builds the fields again, from the record as the file leaves it", async () => {
    const db = database([A]);
    const before = published("co-test-001", [3, 1, 2]);
    const store = storeOf(before);
    const present = store.get(urlOf("co-test-001"))!;
    const { report, events, written } = await run(db, [
      update("co-test-001"),
      { op: "update-field", fisqua_id: "", reference_code: "co-test-001", field: "title", current_value: "Test volume 1", new_value: "Test volume one" },
    ], { apply: true, store });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    const after = at(store, "co-test-001");
    expect(after.items).toEqual(before.items);
    expect(after).toMatchObject({ id: urlOf("co-test-001"), label: { es: ["Test volume one"] }, summary: { es: ["Test text 1."] }, behavior: ["paged"] });
    expect(events).toEqual(["put iiif/co-test-001/manifest.json", "apply"]);
    // One changelog row and one version for the record, with both changes.
    const body = store.get(urlOf("co-test-001"))!;
    expect(diffs(db, A)).toEqual([{ title: { old: "Test volume 1", new: "Test volume one" }, manifestSha256: { old: sha(present), new: sha(body) } }]);
    expect(all(db, "SELECT kind, note, run_id FROM changelog")).toEqual([{ kind: "update", note: "Test manifest", run_id: null }]);
    expect(row(db, A)).toMatchObject({ title: "Test volume one", updated_at: NOW, updated_by: "user_001", iiif_manifest_url: A.iiif_manifest_url });
    // The present manifest is kept byte for byte, and the report has both hashes.
    const [entry] = report.replacedManifests;
    expect(entry).toMatchObject({ code: "co-test-001", url: urlOf("co-test-001"), canvases: 3, upload: true, oldSha256: sha(present), newSha256: sha(body) });
    expect(written.get(entry.keptIn!)).toBe(present);
    expect(entry.keptIn).toMatch(/\/replaced\/iiif\/co-test-001\/manifest\.json$/);
  });

  it("changes nothing of the record but its version and editor when only the manifest changes, and keeps fields Fisqua does not build", async () => {
    const db = database([A]);
    const before = row(db, A);
    const store = storeOf(published("co-test-001", [1], "test-vol-1", { behavior: ["individuals"], viewingDirection: "right-to-left" }));
    const { report } = await run(db, [update("co-test-001")], { apply: true, store });
    expect(report.outcome).toBe("verified");
    expect(row(db, A)).toEqual({ ...before, updated_at: NOW, updated_by: "user_001" });
    expect(at(store, "co-test-001")).toMatchObject({ behavior: ["individuals"], viewingDirection: "right-to-left", label: { es: ["Test volume 1"] } });
  });

  it("keeps the present manifest in a plan as well, and uploads nothing", async () => {
    const store = storeOf(published("co-test-001", [1]));
    const { report, written, events } = await run(database([A]), [update("co-test-001")], { store });
    expect(report.outcome).toBe("dry run");
    expect(events).toEqual([]);
    expect(written.get(report.replacedManifests[0].keptIn!)).toBe(store.get(urlOf("co-test-001")));
  });

  it("takes other images, from its own present manifest and another", async () => {
    const db = database([A]);
    const store = storeOf(published("co-test-001", [1, 2, 3]), published("co-test-source", [4, 5]));
    const rows = [withImages("co-test-001", [file(5), file(3), file(2)], [urlOf("co-test-001"), urlOf("co-test-source")])];
    const { report } = await run(db, rows, { apply: true, store });
    expect(report.outcome).toBe("verified");
    const after = at(store, "co-test-001");
    expect(shown(after)).toEqual([5, 3, 2]);
    expect(after.items.map((c: any) => c.id)).toEqual([1, 2, 3].map((n) => `${BASE}/iiif/co-test-001/canvas/${n}`));
  });

  it("takes images from the present manifest of another row, whichever is replaced first", async () => {
    const db = database([A, B]);
    const store = storeOf(published("co-test-001", [1, 2, 3, 4]), published("co-test-002", [9]));
    // Images 3 and 4 move from the first record to the second.
    const rows = [
      withImages("co-test-001", [file(1), file(2)], [urlOf("co-test-001")]),
      withImages("co-test-002", [file(3), file(4)], [urlOf("co-test-001")]),
    ];
    const written = new Map<string, string>();
    const { report, puts } = await run(db, rows, { apply: true, store, written });
    expect(report.problems).toEqual([]);
    expect(report.outcome).toBe("verified");
    expect(puts).toEqual(["iiif/co-test-001/manifest.json", "iiif/co-test-002/manifest.json"]);
    expect([shown(at(store, "co-test-001")), shown(at(store, "co-test-002"))]).toEqual([[1, 2], [3, 4]]);
    const before = snapshot(db);
    const again = await run(db, rows, { apply: true, store, written });
    expect(again.report.outcome).toBe("nothing to write");
    expect(again.puts).toEqual([]);
    expect(snapshot(db)).toBe(before);
  });

  it("gives a record its first manifest from one the file replaces, and is completed after a stop", async () => {
    const none = { ...B, iiif_manifest_url: null, has_digital: 0 };
    const rows = [
      withImages("co-test-001", [file(1)], [urlOf("co-test-001")]),
      { ...withImages("co-test-002", [file(2)], [urlOf("co-test-001")]), op: "set-images", fisqua_id: "" },
    ];
    const db = database([A, none]);
    const store = storeOf(published("co-test-001", [1, 2]));
    const written = new Map<string, string>();
    await expect(run(db, rows, { apply: true, store, written, beforeApply: () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
    const { report, puts } = await run(db, rows, { apply: true, store, written });
    expect(report.problems).toEqual([]);
    expect(report.outcome).toBe("verified");
    expect(puts).toEqual([]);
    expect(row(db, none)).toMatchObject({ iiif_manifest_url: urlOf("co-test-002"), has_digital: 1 });
    expect(shown(at(store, "co-test-002"))).toEqual([2]);
  });

  it("keeps an address made from another code, with the ids under it, while the fields follow the present code", async () => {
    const recoded = record(1, "co-test-new", { iiif_manifest_url: urlOf("co-test-old") });
    for (const rows of [[update("co-test-new")], [withImages("co-test-new", [file(2)], [urlOf("co-test-old")])]]) {
      const db = database([recoded]);
      const store = storeOf(published("co-test-old", [1, 2]));
      const { report, puts } = await run(db, rows, { apply: true, store });
      expect(report.outcome).toBe("verified");
      expect(puts).toEqual(["iiif/co-test-old/manifest.json"]);
      const after = at(store, "co-test-old");
      expect(after.id).toBe(urlOf("co-test-old"));
      expect(after.items.every((c: any) => c.id.startsWith(`${BASE}/iiif/co-test-old/canvas/`))).toBe(true);
      expect(after.metadata.find((m: any) => m.label.en[0] === "Reference").value.es).toEqual(["co-test-new"]);
      expect(after.homepage[0].id).toContain("co-test-new");
      expect(after.seeAlso[0].id).toContain("co-test-new");
      expect(JSON.stringify([after.homepage, after.seeAlso, after.metadata])).not.toContain("co-test-old");
      expect(store.has(urlOf("co-test-new"))).toBe(false);
    }
  });

  it("gives the homepage of the record's page, whatever page the published manifest names", async () => {
    for (const homepage of [[{ id: "https://site.test/co-test-002/", type: "Text", label: { es: ["Test"] } }], [{ id: "https://elsewhere.test/", type: "Text" }], undefined]) {
      const store = storeOf(published("co-test-001", [1], "test-vol-1", homepage ? { homepage } : {}));
      expect((await run(database([A]), [update("co-test-001")], { apply: true, store })).report.outcome).toBe("verified");
      expect(at(store, "co-test-001").homepage).toEqual([{ id: "https://site.test/co-test-001/", type: "Text", label: { es: ["Test volume 1"] }, format: "text/html" }]);
    }
  });

  it("stops when the address no longer holds the bytes the plan read, though it is the same JSON", async () => {
    const db = database([A, B]);
    const before = snapshot(db);
    const store = storeOf(published("co-test-001", [1]), published("co-test-002", [1]));
    const changed = store.get(urlOf("co-test-002"))! + "\n";
    await expect(run(db, [update("co-test-001"), update("co-test-002")], {
      apply: true, store, beforePut: () => { store.set(urlOf("co-test-002"), changed); },
    })).rejects.toThrow(/co-test-002\/manifest\.json no longer holds the manifest the plan read .*nothing has been written to D1; 1 manifests replaced before it/);
    expect(store.get(urlOf("co-test-002"))).toBe(changed);
    expect(snapshot(db)).toBe(before);
  });

  it("stops when the address does not read back as uploaded, and when a record changed after the plan", async () => {
    const db = database([A]);
    const store = storeOf(published("co-test-001", [1]));
    // The plan and the check read the present manifest; the read after the put still gives it.
    const present = store.get(urlOf("co-test-001"))!;
    await expect(run(db, [update("co-test-001")], { apply: true, store, answer: () => ({ status: 200, text: present }) }))
      .rejects.toThrow(/does not read back as uploaded \(HTTP 200\); the manifest it held is in .*\/replaced\/iiif\/co-test-001/);
    const other = database([A]);
    await expect(run(other, [update("co-test-001")], {
      apply: true, store: storeOf(published("co-test-001", [1])), beforeApply: (d) => d.exec("UPDATE descriptions SET updated_at = updated_at + 1"),
    })).rejects.toThrow(/malformed JSON/);
    expect(all(other, "SELECT * FROM changelog")).toEqual([]);
  });

  it("is completed by the same file after a stop between two uploads, and after one before the SQL file", async () => {
    const db = database([A, B]);
    const store = storeOf(published("co-test-001", [1, 2, 3]), published("co-test-002", [9]));
    const rows = [
      withImages("co-test-001", [file(1)], [urlOf("co-test-001")]),
      withImages("co-test-002", [file(2), file(3)], [urlOf("co-test-001")]),
      { op: "update-field", fisqua_id: "", reference_code: "co-test-001", field: "title", current_value: "Test volume 1", new_value: "Test volume one" },
    ];
    const present = store.get(urlOf("co-test-001"))!;
    const both = [...store.values()];
    const written = new Map<string, string>();
    await expect(run(db, rows, { apply: true, store, written, beforePut: (_key, done) => { if (done === 1) throw new Error("stopped"); } })).rejects.toThrow("stopped");
    expect(all(db, "SELECT * FROM changelog")).toEqual([]);
    const second = run(db, rows, { apply: true, store, written, beforeApply: () => { throw new Error("stopped again"); } });
    await expect(second).rejects.toThrow("stopped again");
    expect(row(db, A)).toMatchObject({ title: "Test volume 1", updated_at: OLD });
    const third = await run(db, rows, { apply: true, store, written });
    expect(third.report.problems).toEqual([]);
    expect(third.report.outcome).toBe("verified");
    expect(third.puts).toEqual([]);
    expect(third.report.replacedManifests.map((m) => m.upload)).toEqual([false, false]);
    expect([shown(at(store, "co-test-001")), shown(at(store, "co-test-002"))]).toEqual([[1], [2, 3]]);
    // The changelog rows have the hashes of the manifests the stopped runs replaced.
    const now = store.get(urlOf("co-test-001"))!;
    expect(now).not.toBe(present);
    expect(diffs(db, A)[0].manifestSha256).toEqual({ old: sha(present), new: sha(now) });
    expect(diffs(db, B)[0].manifestSha256.old).toBe(sha(both[1]));
  });

  it("writes nothing when the file is run again, and refuses it once the address holds another manifest", async () => {
    const db = database([A, B]);
    const store = storeOf(published("co-test-001", [1, 2]), published("co-test-002", [3]));
    const rows = [update("co-test-001"), withImages("co-test-002", [file(1)], [urlOf("co-test-001")])];
    const written = new Map<string, string>();
    expect((await run(db, rows, { apply: true, store, written })).report.outcome).toBe("verified");
    const before = snapshot(db);
    const again = await run(db, rows, { apply: true, store, written });
    expect(statuses(again.report)).toEqual(["already updated", "already updated"]);
    expect([again.applied, again.puts]).toEqual([[], []]);
    expect(snapshot(db)).toBe(before);
    const good = store.get(urlOf("co-test-001"))!;
    store.set(urlOf("co-test-001"), good.trimEnd());
    expect(reasons((await run(db, rows, { store })).report)).toMatch(/records a manifest other than the one at/);
    store.set(urlOf("co-test-001"), held({ ...JSON.parse(good), label: { es: ["Test other label"] } }));
    expect(reasons((await run(db, rows, { store })).report)).toMatch(/line 2 was applied before and has changed since/);
  });

  it("refuses a record or an address that does not hold", async () => {
    const good = published("co-test-001", [1]);
    const refused = async (d: Seed, store: Store, rows: Cells[] = [update("co-test-001")], others: Seed[] = []) =>
      reasons((await run(database([d, ...others]), rows, { store })).report);
    expect(await refused({ ...A, iiif_manifest_url: null }, storeOf(good))).toMatch(/has no manifest to replace; give it one with set-images/);
    for (const url of ["https://other.test/iiif/co-test-001/manifest.json", `${BASE}/iiif/../manifest.json`, `${BASE}/iiif/co-test-001/manifest.json?v=1`, `${BASE}/iiif/co-test-001`]) {
      expect(await refused({ ...A, iiif_manifest_url: url }, storeOf(good))).toMatch(/is not a manifest of neogranadina under https:\/\/manifests\.test/);
    }
    expect(await refused(A, new Map())).toMatch(/does not answer with a manifest: HTTP 404/);
    expect(await refused(A, new Map([[urlOf("co-test-001"), "<html>"]]))).toMatch(/does not answer with a manifest: not JSON/);
    expect(await refused(A, new Map([[urlOf("co-test-001"), "{}"]]))).toMatch(/does not answer with a manifest/);
    expect(await refused(A, new Map([[urlOf("co-test-001"), held({ ...good, id: urlOf("co-test-009") })]]))).toMatch(/has another id/);
    expect(await refused({ ...A, repository_id: REPO_NORIGHTS }, storeOf(good))).toMatch(/its manifest fields cannot be built/);
    expect(await refused(A, storeOf(good), [update("co-test-009")])).toMatch(/no description of neogranadina has the id/);
    expect(await refused(A, storeOf(good), [update("co-test-001"), update("co-test-001")])).toMatch(/line 3: co-test-001 is given a manifest by another row \(line 2\)/);
    expect(await refused(A, storeOf(good), [update("co-test-001"), { ...withImages("co-test-001", [file(1)], [urlOf("co-test-001")]), op: "set-images", fisqua_id: "" }]))
      .toMatch(/line 2: co-test-001 is given a manifest by another row \(line 3\)/);
    expect(await refused(A, storeOf(good), [update("co-test-001"), update("co-test-002")], [{ ...B, iiif_manifest_url: A.iiif_manifest_url }]))
      .toMatch(/line 2: the manifest at .* is also the manifest of co-test-002 .*\n.*line 3: the manifest at .* is also the manifest of co-test-001/);
    expect(await refused(A, storeOf(good), [
      update("co-test-001"), { op: "update-field", fisqua_id: "", reference_code: "co-test-001", field: "iiif_manifest_url", current_value: urlOf("co-test-001"), new_value: "" },
    ])).toMatch(/has an update-field row on iiif_manifest_url in this file/);
  });

  it("refuses images as set-images does", async () => {
    const store = storeOf(published("co-test-001", [1, 2]));
    const refused = async (cells: Cells) => reasons((await run(database([A]), [cells], { store })).report);
    const own = [urlOf("co-test-001")];
    expect(await refused(withImages("co-test-001", [file(1)], own, { n_images: "2" }))).toMatch(/n_images is "2" but images names 1/);
    expect(await refused(withImages("co-test-001", [file(1)], []))).toMatch(/no source manifest is given/);
    expect(await refused(withImages("co-test-001", [file(7)], own))).toMatch(/not in .*img_0007/);
    expect(await refused(withImages("co-test-001", [file(1)], [urlOf("co-test-none")]))).toMatch(/cannot be fetched: HTTP 404/);
    expect(await refused(withImages("co-test-001", [file(1)], ["not-an-address"]))).toMatch(/is not an absolute URL/);
    expect(await refused(update("co-test-001", { source_manifest: own[0], n_images: "1" }))).toMatch(/images is blank, but the row gives source_manifest, n_images/);
    expect(await refused(update("co-test-001", { title: "Test" }))).toMatch(/fills only its own columns; this one gives title/);
  });

  it("completes rows that take images from each other's manifests in a circle, after a stop at each point", async () => {
    const C = record(3, "co-test-003");
    const rows = [
      withImages("co-test-001", [file(2)], [urlOf("co-test-002")]),
      withImages("co-test-002", [file(3)], [urlOf("co-test-003")]),
      withImages("co-test-003", [file(1)], [urlOf("co-test-001")]),
    ];
    for (const stopAt of [0, 1, 2, 3]) {
      const db = database([A, B, C]);
      const store = storeOf(published("co-test-001", [1]), published("co-test-002", [2]), published("co-test-003", [3]));
      const olds = [...store.values()].map(sha);
      const written = new Map<string, string>();
      const stopped = () => { throw new Error("stopped"); };
      await expect(run(db, rows, {
        apply: true, store, written, beforePut: (_key, done) => { if (done === stopAt) stopped(); }, beforeApply: stopped,
      })).rejects.toThrow("stopped");
      const { report, puts } = await run(db, rows, { apply: true, store, written });
      expect(reasons(report)).toBe("");
      expect(report.outcome).toBe("verified");
      expect(puts).toHaveLength(3 - stopAt);
      expect(["co-test-001", "co-test-002", "co-test-003"].map((c) => shown(at(store, c)))).toEqual([[2], [3], [1]]);
      expect([A, B, C].map((d) => diffs(db, d)[0].manifestSha256.old)).toEqual(olds);
    }
  });

  it("gives a row the images its source showed at the first run, though the replaced source has others under the same numbers", async () => {
    const none = { ...record(3, "co-test-003"), iiif_manifest_url: null, has_digital: 0 };
    const rows = [
      withImages("co-test-001", [file(1)], [urlOf("co-test-002")]),
      { ...withImages("co-test-003", [file(1)], [urlOf("co-test-002")]), op: "set-images", fisqua_id: "" },
      withImages("co-test-002", [file(1)], [urlOf("co-test-source")]),
    ];
    const db = database([A, B, none]);
    // The item's segment matches the volume as the volume's own does.
    const store = storeOf(published("co-test-001", [9]), published("co-test-002", [1]), published("co-test-source", [1], "test-vol-1-d001"));
    const written = new Map<string, string>();
    await expect(run(db, rows, { apply: true, store, written, beforeApply: () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
    const { report, puts } = await run(db, rows, { apply: true, store, written });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(puts).toEqual([]);
    const body = (code: string) => at(store, code).items[0].items[0].items[0].body.id;
    expect(body("co-test-001")).toContain("/test-vol-1/img_0001/");
    expect(body("co-test-003")).toContain("/test-vol-1/img_0001/");
    expect(body("co-test-002")).toContain("/test-vol-1-d001/img_0001/");
  });

  it("stops when a copy kept, its SHA-256 or the list of the copies is missing or damaged", async () => {
    const rows = [withImages("co-test-001", [file(2)], [urlOf("co-test-002")]), withImages("co-test-002", [file(1)], [urlOf("co-test-001")])];
    const stopped = async () => {
      const db = database([A, B]);
      const store = storeOf(published("co-test-001", [1]), published("co-test-002", [2]));
      const written = new Map<string, string>();
      await expect(run(db, rows, { apply: true, store, written, beforeApply: () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
      const copy = [...written.keys()].find((p) => /^\.import\/replaced\/staging-[0-9a-f]{64}\/[0-9a-f]{64}\.json$/.test(p) && written.get(p) === held(published("co-test-002", [2])))!;
      return { db, store, written, copy, folder: copy.replace(/\/[^/]*$/, "") };
    };
    const spoil: Array<[(x: Awaited<ReturnType<typeof stopped>>) => unknown, RegExp]> = [
      [(x) => x.written.set(x.copy, "{}"), /the copy of .*co-test-002.* does not have the SHA-256 it was kept with/],
      [(x) => x.written.delete(x.copy), /the copy of .*co-test-002.* is missing/],
      [(x) => x.written.delete(`${x.copy}.kept.json`), /the SHA-256 of the copy of .*co-test-002.*\.kept\.json, is missing or not readable/],
      [(x) => x.written.delete(`${x.folder}/list.json`), /it had begun to upload, but the list of the copies, .*list\.json, is missing/],
      [(x) => x.written.set(`${x.folder}/list.json`, "{"), /the list of the copies, .*list\.json, is not readable/],
    ];
    for (const [change, message] of spoil) {
      const x = await stopped();
      change(x);
      const before = [...x.store];
      for (const apply of [false, true]) await expect(run(x.db, rows, { ...x, apply })).rejects.toThrow(message);
      expect([...x.store]).toEqual(before);
    }
    // Another input file has no copies: the source is read as it is now.
    const changed = await stopped();
    expect(reasons((await run(changed.db, [{ ...rows[0], changelog_note: "Test other note" }, rows[1]], changed)).report)).toMatch(/line 2: not in .*img_0002/);
  });

  it("builds from the source as the first run read it, though someone has corrected the source since", async () => {
    const none = { ...B, iiif_manifest_url: null, has_digital: 0 };
    const source = urlOf("co-test-source");
    const rows = [
      withImages("co-test-001", [file(1)], [source]),
      { ...withImages("co-test-002", [file(1)], [source]), op: "set-images", fisqua_id: "" },
    ];
    const stopped = () => { throw new Error("stopped"); };
    for (const stop of [{ beforePut: (_key: string, done: number) => { if (done === 1) stopped(); } }, { beforeApply: stopped }]) {
      const db = database([A, none]);
      const store = storeOf(published("co-test-001", [9]), published("co-test-source", [1]));
      const written = new Map<string, string>();
      await expect(run(db, rows, { apply: true, store, written, ...stop })).rejects.toThrow("stopped");
      store.set(source, held(published("co-test-source", [1], "test-vol-1-d001")));
      const { report } = await run(db, rows, { apply: true, store, written });
      expect(reasons(report)).toBe("");
      expect(report.outcome).toBe("verified");
      for (const code of ["co-test-001", "co-test-002"]) expect(at(store, code).items[0].items[0].items[0].body.id).toContain("/test-vol-1/img_0001/");
    }
  });

  it("keeps a copy for each query of a source's address", async () => {
    const at2 = (n: number) => `https://source.test/manifest?volume=${n}`;
    const db = database([A, B]);
    const store = storeOf(published("co-test-001", [8]), published("co-test-002", [9]));
    // The test bucket answers an address without its query, so each fetch is answered in turn.
    const answers = [[1], [1, 2]].map((numbers) => held(published("co-test-x", numbers, "test-vol-1", { id: "https://source.test/manifest" })));
    const answer = (url: string, before: number) => (url.startsWith("https://source.test/") ? { status: 200, text: answers[before] } : undefined);
    const rows = [withImages("co-test-001", [file(1)], [at2(1)]), withImages("co-test-002", [file(1), file(2)], [`${at2(2)}#x`])];
    const written = new Map<string, string>();
    await expect(run(db, rows, { apply: true, store, written, answer, beforePut: (_key, done) => { if (done === 1) throw new Error("stopped"); } })).rejects.toThrow("stopped");
    const { report } = await run(db, rows, { apply: true, store, written });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(["co-test-001", "co-test-002"].map((c) => shown(at(store, c)))).toEqual([[1], [1, 2]]);
  });

  it("refuses an address something else has written since the first run, replaced by it or not", async () => {
    const rows = [withImages("co-test-001", [file(2)], [urlOf("co-test-002")]), withImages("co-test-002", [file(1)], [urlOf("co-test-001")])];
    for (const [code, line] of [["co-test-001", 2], ["co-test-002", 3]] as const) {
      const db = database([A, B]);
      const store = storeOf(published("co-test-001", [1]), published("co-test-002", [2]));
      const written = new Map<string, string>();
      await expect(run(db, rows, { apply: true, store, written, beforePut: (_key, done) => { if (done === 1) throw new Error("stopped"); } })).rejects.toThrow("stopped");
      store.set(urlOf(code), held(published(code, [5])));
      const before = [...store];
      const { report } = await run(db, rows, { apply: true, store, written });
      expect(reasons(report)).toBe(`test-changes.csv line ${line}: the manifest at ${urlOf(code)} is neither the one an earlier run of this file found there nor one it put there; make a new file from the manifest there now`);
      expect([...store]).toEqual(before);
    }
  });

  it("is completed after a write of a copy's record that failed halfway", async () => {
    let puts = 0;
    class Failing extends Map<string, string> {
      set(k: string, v: string) {
        if (puts === 1 && k.includes(".kept.json")) {
          puts = 2;
          super.set(k, v.slice(0, 10));
          throw new Error("no space");
        }
        return super.set(k, v);
      }
    }
    const db = database([A, B]);
    const store = storeOf(published("co-test-001", [1]), published("co-test-002", [2]));
    const written = new Failing();
    const rows = [update("co-test-001"), update("co-test-002")];
    await expect(run(db, rows, { apply: true, store, written, beforePut: () => { puts += 1; } })).rejects.toThrow("no space");
    expect((await run(db, rows, { apply: true, store, written })).report.outcome).toBe("verified");
  });

  it("keeps its copies again when a run stopped before it had listed them", async () => {
    const db = database([A]);
    const source = urlOf("co-test-source");
    const store = storeOf(published("co-test-001", [9]), published("co-test-source", [1]));
    const rows = [withImages("co-test-001", [file(1)], [source])];
    const full = new Set<string>();
    class Full extends Map<string, string> {
      set(k: string, v: string) {
        if (k.endsWith("/list.json") && full.size === 0) { full.add(k); throw new Error("no space"); }
        return super.set(k, v);
      }
    }
    const written = new Full();
    await expect(run(db, rows, { apply: true, store, written })).rejects.toThrow("no space");
    store.set(source, held(published("co-test-source", [1], "test-vol-1-d001")));
    expect((await run(db, rows, { apply: true, store, written })).report.outcome).toBe("verified");
    expect(at(store, "co-test-001").items[0].items[0].items[0].body.id).toContain("/test-vol-1-d001/img_0001/");
  });

  it("refuses a source that cannot be fetched or that disagrees, though the record's own manifest shows the images", async () => {
    const own = urlOf("co-test-001");
    const store = storeOf(published("co-test-001", [1]), published("co-test-source", [1], "test-vol-1-d001"));
    const refused = async (source: string) => reasons((await run(database([A]), [withImages("co-test-001", [file(1)], [own, source])], { apply: true, store })).report);
    // The first apply brings the text of the manifest into line, so that the address holds what its own canvases build.
    await run(database([A]), [update("co-test-001")], { apply: true, store });
    expect(await refused(urlOf("co-test-none"))).toMatch(/cannot be fetched: HTTP 404/);
    expect(await refused(urlOf("co-test-source"))).toMatch(/img_0001 is shown by different images/);
  });

  it("needs the id and the code to name the same record, so a file run again after an exchange of codes reaches no other", async () => {
    const db = database([A, B]);
    const store = storeOf(published("co-test-001", [1]), published("co-test-002", [2]));
    const written = new Map<string, string>();
    const rows = [update("co-test-001")];
    expect((await run(db, rows, { apply: true, store, written })).report.outcome).toBe("verified");
    db.exec(`UPDATE descriptions SET reference_code = 'co-test-temp' WHERE id = '${A.id}';
      UPDATE descriptions SET reference_code = 'co-test-001' WHERE id = '${B.id}'; UPDATE descriptions SET reference_code = 'co-test-002' WHERE id = '${A.id}';`);
    const before = [...store];
    const { report } = await run(db, rows, { apply: true, store, written });
    expect(reasons(report)).toBe(`test-changes.csv line 2: fisqua_id ${A.id} is co-test-002, not co-test-001`);
    expect([...store]).toEqual(before);
    expect(reasons((await run(db, [update("co-test-001", { fisqua_id: "" })], { store })).report)).toMatch(/line 2: fisqua_id is blank/);
    await expect(run(db, [{ op: "update-manifest", reference_code: "co-test-001" }], { store })).rejects.toThrow(/missing columns fisqua_id/);
  });

  it("refuses a manifest another description names, however the address is written, inside the file or outside it", async () => {
    const store = storeOf(published("co-test-001", [1]), published("co-test-002", [1]));
    const other = record(7, "co-test-007", { iiif_manifest_url: null });
    const url = urlOf("co-test-001");
    for (const [iiif_manifest_url, tenant] of [
      [url, "t-1"], [url, "t-2"], [url, "t-3"], [`${url}#canvas-1`, "t-3"], [url.replace("co-test", "co%2Dtest"), "t-3"], [`${url}#canvas-1`, "t-2"], [`${url}?v=1#x`, "t-1"], [url.replace("https://manifests", "HTTPS://Manifests"), "t-1"],
      [url.replace(".test/", ".test:443/"), "t-1"], [url.replace("co-test", "co%2Dtest"), "t-1"], [url.replace("/iiif/", "/iiif/./"), "t-1"], [url.replace("https:", "http:"), "t-1"],
    ]) {
      const { report } = await run(database([A, { ...other, iiif_manifest_url, tenant_id: tenant }]), [update("co-test-001")], { apply: true, store });
      expect(reasons(report), String(iiif_manifest_url)).toMatch(/line 2: the manifest at .* is also the manifest of co-test-007/);
      // The same description written after the plan: the check before the first upload stops the run.
      const db = database([A, other]);
      let planned = false;
      await expect(run(db, [update("co-test-001")], {
        apply: true, store: new Map(store),
        onRead: (d, sql) => {
          if (!planned && /AS guard/.test(sql)) {
            planned = true;
            d.prepare("UPDATE descriptions SET iiif_manifest_url = ?, tenant_id = ? WHERE id = ?").run(iiif_manifest_url, tenant, other.id as string);
          }
        },
      })).rejects.toThrow(/another description names a manifest the file writes.*nothing was uploaded/);
      // Written after the uploads: the SQL file writes nothing.
      const late = database([A, other]);
      await expect(run(late, [update("co-test-001")], {
        apply: true, store: new Map(store),
        beforeApply: (d) => d.prepare("UPDATE descriptions SET iiif_manifest_url = ?, tenant_id = ? WHERE id = ?").run(iiif_manifest_url, tenant, other.id as string),
      })).rejects.toThrow(/malformed JSON/);
      expect(all(late, "SELECT * FROM changelog")).toEqual([]);
    }
    // Addresses spelled in another way that name other manifests change nothing.
    const free = database([A, { ...other, iiif_manifest_url: `${urlOf("co-test-007")}#x` }, record(8, "co-test-008", { iiif_manifest_url: "https://MANIFESTS.test/iiif/co%2Dtest-008/manifest.json" })]);
    expect((await run(free, [update("co-test-001")], { apply: true, store: new Map(store) })).report.outcome).toBe("verified");
    // Another row of the file gives the address to a second description.
    const given = await run(database([A, other]), [
      update("co-test-001"), { op: "update-field", fisqua_id: String(other.id), reference_code: "co-test-007", field: "iiif_manifest_url", current_value: "", new_value: `${url}#x` },
    ], { store });
    expect(reasons(given.report)).toMatch(/line 2: the manifest at .* is given to another description by line 3/);
  });

  it("refuses an address under another workspace's prefix, and takes one under its own", async () => {
    const at2 = (slug: string) => `${BASE}/${slug}/iiif/co-test-001/manifest.json`;
    const storeAt = (url: string): Store => new Map([[url, held({ ...published("co-test-001", [1]), id: url })]]);
    const go = (slug: string) => run(database([{ ...A, iiif_manifest_url: at2(slug) }]), [update("co-test-001")], { apply: true, store: storeAt(at2(slug)) });
    expect(reasons((await go("other")).report)).toMatch(/is not a manifest of neogranadina under/);
    expect((await go("neogranadina")).report.outcome).toBe("verified");
  });

  it("refuses a manifest that belongs to a pipeline volume, in the plan and in the SQL file", async () => {
    const store = storeOf(published("co-test-001", [1]));
    const publication = (status: string) => `INSERT INTO pipeline_publications VALUES ('p-1', 't-2', 'iiif/co-test-001/manifest.json', '${status}');`;
    const volume = `INSERT INTO pipeline_volumes (id, tenant_id, description_id) VALUES ('v-1', 't-1', '${A.id}');`;
    for (const sql of [volume, publication("published"), publication("copying"), publication("claimed")]) {
      const db = database([A]);
      db.exec(sql);
      expect(reasons((await run(db, [update("co-test-001")], { store })).report)).toMatch(/belongs to a pipeline volume/);
      const late = database([A]);
      await expect(run(late, [update("co-test-001")], { apply: true, store: new Map(store), beforeApply: (d) => d.exec(sql) })).rejects.toThrow(/malformed JSON/);
      expect(all(late, "SELECT * FROM changelog")).toEqual([]);
    }
    const failed = database([A]);
    failed.exec(publication("failed"));
    expect((await run(failed, [update("co-test-001")], { apply: true, store })).report.outcome).toBe("verified");
  });

  /** What `sql` adds is refused in the plan, before the first upload when it comes after the plan, and in the SQL file. */
  const refusedAtEachPoint = async (sql: string, inPlan: RegExp, before: RegExp) => {
    const fresh = () => storeOf(published("co-test-001", [1]));
    const others = [B, record(4, "co-test-004", { iiif_manifest_url: null })];
    const planned = database([A, ...others]);
    planned.exec(sql);
    expect(reasons((await run(planned, [update("co-test-001")], { store: fresh() })).report), sql).toMatch(inPlan);
    const between = database([A, ...others]);
    let done = false;
    const store = fresh();
    const was = [...store];
    await expect(run(between, [update("co-test-001")], {
      apply: true, store,
      onRead: (d, q) => {
        if (!done && /AS guard/.test(q)) {
          done = true;
          d.exec(sql);
        }
      },
    }), sql).rejects.toThrow(before);
    expect([...store]).toEqual(was);
    const late = database([A, ...others]);
    await expect(run(late, [update("co-test-001")], { apply: true, store: fresh(), beforeApply: (d) => d.exec(sql) }), sql).rejects.toThrow(/malformed JSON/);
    expect(all(late, "SELECT * FROM changelog")).toEqual([]);
  };

  it("refuses a manifest a volume in cataloguing takes its pages from, however the address is written", async () => {
    const url = urlOf("co-test-001");
    for (const [address, tenant] of [[url, "t-1"], [url, "t-3"], [`${url}#canvas-1`, "t-1"], [`${url}?v=1`, "t-1"], [url.replace("co-test", "co%2Dtest"), "t-1"], [url.replace("https:", "http:"), "t-2"]]) {
      await refusedAtEachPoint(
        `INSERT INTO volumes (id, tenant_id, reference_code, manifest_url) VALUES ('v-1', '${tenant}', 'test-volume', '${address}');`,
        /line 2: the manifest at .* is the one the volume test-volume \(v-1\) in cataloguing takes its pages from/,
        /a volume in cataloguing takes its pages from a manifest the file writes.*nothing was uploaded/,
      );
    }
    const free = database([A]);
    free.exec(`INSERT INTO volumes (id, tenant_id, reference_code, manifest_url) VALUES ('v-1', 't-1', 'test-volume', '${urlOf("co-test-009")}'), ('v-2', 't-1', 'test-volume-2', 'http://MANIFESTS.test/iiif/co%2Dtest-008/manifest.json');`);
    expect((await run(free, [update("co-test-001")], { apply: true, store: storeOf(published("co-test-001", [1])) })).report.outcome).toBe("verified");
  });

  it("refuses a record with a manifest still to be written, and an address one will be written to", async () => {
    const pending = (id: unknown, key: string, bucket = "manifests-test", prefix = "") =>
      `INSERT INTO pending_manifests (description_id, tenant_id, bucket, key_prefix, object_key) VALUES ('${id}', 't-1', '${bucket}', '${prefix}', '${key}');`;
    const late = /a manifest still to be written would replace one the file writes.*nothing was uploaded/;
    await refusedAtEachPoint(pending(A.id, "iiif/co-test-other/manifest.json"), /line 2: a manifest of this record is still to be written/, late);
    await refusedAtEachPoint(pending(B.id, "iiif/co-test-001/manifest.json"), /line 2: a manifest of co-test-002 is still to be written/, late);
    // The key stored is of a former code: the manifest is built again for the present one.
    const db = database([record(1, "co-test-new", { iiif_manifest_url: urlOf("co-test-002") }), B2]);
    db.exec(pending(B2.id, "iiif/co-test-other/manifest.json"));
    expect(reasons((await run(db, [update("co-test-new")], { store: storeOf(published("co-test-002", [1])) })).report)).toMatch(/a manifest of co-test-002 is still to be written/);
    for (const sql of [pending(B.id, "iiif/co-test-001/manifest.json", "other-bucket"), pending(B.id, "iiif/co-test-001/manifest.json", "manifests-test", "other/")]) {
      const free = database([A, B]);
      free.exec(sql);
      expect((await run(free, [update("co-test-001")], { apply: true, store: storeOf(published("co-test-001", [1])) })).report.outcome).toBe("verified");
    }
  });

  it("is not applied while a publication or a manifest refresh of the federation is running, and looks again before the first upload", async () => {
    const rows = [update("co-test-001")];
    const fresh = () => storeOf(published("co-test-001", [1]));
    const publish = (status: string, tenant: string, federation: string | null, beat: number) =>
      `INSERT INTO export_runs VALUES ('run-1', '${tenant}', ${federation ? `'${federation}'` : "NULL"}, '${status}', ${beat}, 1, 1);`;
    const running = JSON.stringify({ instance_id: "refresh-1", started_at: 1 });
    const released = JSON.stringify({ instance_id: "refresh-1", started_at: 1, released_at: 2 });
    for (const sql of [publish("running", "t-1", null, NOW), publish("pending", "t-2", "fed-1", NOW), publish("running", "t-2", null, NOW)]) {
      const db = database([A]);
      db.exec(sql);
      const store = fresh();
      await expect(run(db, rows, { apply: true, store })).rejects.toThrow(/a publication of the federation is running \(run-1\).*nothing was planned/);
      // A plan writes nothing, and is made.
      expect((await run(db, rows, { store })).report.outcome).toBe("dry run");
    }
    for (const lock of [running, "not JSON", "null"]) {
      await expect(run(database([A]), rows, { apply: true, store: fresh(), lock: () => lock })).rejects.toThrow(/a manifest refresh of the federation is running/);
    }
    const db = database([A]);
    db.exec(publish("running", "t-1", "fed-1", NOW - 7 * 60 * 60 * 1000));
    db.exec("INSERT INTO export_runs VALUES ('run-2', 't-1', 'fed-1', 'complete', 1, 1, 1), ('run-3', 't-9', 'fed-9', 'running', " + NOW + ", 1, 1);");
    expect((await run(db, rows, { apply: true, store: fresh(), lock: () => released })).report.outcome).toBe("verified");
    // One that starts while the plan is made.
    const store = fresh();
    const before = [...store];
    await expect(run(database([A]), rows, { apply: true, store, lock: (n) => (n === 0 ? null : running) })).rejects.toThrow(/refresh of the federation is running \(refresh-1\).*nothing was uploaded/);
    expect([...store]).toEqual(before);
  });

  it("checks the acting user's access again before the first upload", async () => {
    const store = storeOf(published("co-test-001", [1]));
    const before = [...store];
    let done = false;
    await expect(run(database([A]), [update("co-test-001")], {
      apply: true, store,
      onRead: (d, sql) => {
        if (!done && /AS guard/.test(sql)) {
          done = true;
          d.exec("UPDATE users SET is_admin = 0");
        }
      },
    })).rejects.toThrow(/the acting user's access has changed since it was read.*nothing was uploaded/);
    expect([...store]).toEqual(before);
  });

  it("reads every manifest again before the SQL file, also one that needed no upload", async () => {
    const same = record(2, "co-test-002");
    for (const code of ["co-test-001", "co-test-002"]) {
      const db = database([A, same, record(3, "co-test-003")]);
      const store = storeOf(published("co-test-001", [1]), published("co-test-002", [1]), published("co-test-003", [1]));
      // The second already holds the manifest built.
      await run(database([same]), [update("co-test-002")], { apply: true, store });
      const before = snapshot(db);
      const rows = [update("co-test-001"), update("co-test-002"), update("co-test-003")];
      await expect(run(db, rows, {
        apply: true, store, beforePut: (key) => { if (key.includes("co-test-003")) store.set(urlOf(code), store.get(urlOf(code))! + " "); },
      })).rejects.toThrow(new RegExp(`${code}/manifest\\.json changed after this run read it; nothing has been written to D1`));
      expect(snapshot(db)).toBe(before);
    }
  });

  it("reads bytes as text that encodes to the same bytes", () => {
    const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"id":"ñ"}')]);
    const got = manifestText(marked);
    expect(new Uint8Array(Buffer.from(got.text!, "utf8"))).toEqual(marked);
    expect(parseManifest(got)).toEqual({ json: { id: "ñ" } });
    expect(parseManifest(manifestText(new Uint8Array([0x7b, 0xff, 0x7d])))).toEqual({ error: "not UTF-8" });
  });

  it("replaces 1,020 manifests in one file", async () => {
    const N = 1020;
    const measure = async (n: number) => {
      const seeds = Array.from({ length: n }, (_, i) => record(i + 1, `co-test-${pad(i + 1)}`, { scope_content: `Test text ${i}. `.repeat(40) }));
      const db = database(seeds);
      const store = storeOf(...seeds.map((_, i) => published(`co-test-${pad(i + 1)}`, [1, 2, 3])), published("co-test-source", Array.from({ length: 900 }, (_, i) => i + 1)));
      // One in ten changes text only; the others take their images from one manifest of 900.
      const rows = seeds.map((d, i) => i % 10 === 0 ? update(String(d.reference_code)) : withImages(String(d.reference_code), [file(5), file(6)], [urlOf("co-test-source")]));
      const from = performance.now();
      const r = await run(db, rows, { apply: true, store });
      return { r, ms: performance.now() - from, db };
    };
    const quarter = await measure(N / 4);
    const { r, ms, db } = await measure(N);
    expect(r.report.problems).toEqual([]);
    expect(r.report.outcome).toBe("verified");
    expect(r.puts).toHaveLength(N);
    expect(all(db, "SELECT count(*) AS n FROM changelog")[0].n).toBe(N);
    const t = r.report.totals;
    console.log(`${N} rows: ${r.planReads} D1 reads in one plan (${quarter.r.planReads} for ${N / 4}), ${r.reads} in the whole apply, ${t.statements} statements, ${t.sqlBytes} bytes of SQL ` +
      `(${quarter.r.report.totals.sqlBytes} for ${N / 4}), largest statement ${t.largestStatement} bytes, ${r.openFetches} fetches open at once, ` +
      `${Math.round(ms)} ms for an apply (${Math.round(quarter.ms)} ms for ${N / 4})`);
    expect(r.planReads).toBeLessThan(120);
    expect(r.reads).toBeLessThan(240);
    expect(r.openFetches).toBeLessThanOrEqual(6);
    expect(t.largestStatement).toBeLessThan(100_000);
    expect(t.sqlBytes).toBeLessThan(quarter.r.report.totals.sqlBytes * 5);
  }, 120_000);
});

// @version v0.12.0
