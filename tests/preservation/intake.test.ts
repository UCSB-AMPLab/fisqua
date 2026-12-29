/**
 * Tests — intake of Captua volumes as OCFL object versions
 *
 * This suite pins the Fisqua side of the `preserve_volume` job contract
 * (`app/lib/preservation/intake.server.ts`, and the spec kind in
 * `app/lib/pipeline/run-spec.ts`):
 *
 *   - the masters of a volume with one delivery and a retake that
 *     replaced two shots, and one opening excluded, are each listed once,
 *     with their state and logical path, flat by file name: the current
 *     delivery's images under `captures/`, the replaced ones under
 *     `captures/replaced/<delivery>/`, the calibration shots under
 *     `captures/calibration/`; an undecided opening, a key reused with
 *     another digest, an unknown size, and two masters of the round at one
 *     flat path refuse the volume;
 *   - the round's master set counts the bytes alone, and its states set
 *     the bytes with each file's path and state, so a state change with
 *     the same bytes changes the second and not the first;
 *   - the object id is `<collection prefix>/<normalised code>`: a `co-*`
 *     code is its own last segment, an SBMAL code `MS 49` gives
 *     `us-sbmal/us-sbmal-ms-49` with the exact code beside it, and a code
 *     whose id would not be its own extension 0011 path is refused;
 *   - the spec built from them validates, names the version after the
 *     registry's head, the delivery in its message and the person who
 *     released the volume as its user, with no address, and a round that
 *     changes only capture states as a correction in its message; a
 *     federation without preservation, without a destination, or with a
 *     Dropbox root that is not a relative path (a leading or trailing
 *     slash included) gets no spec; a federation's Dropbox root namespace
 *     is named in the second copy, a value that is not digits is
 *     refused, and a federation without one gets a second copy without
 *     it;
 *   - a `done` report of v1 registers one object, one version, two
 *     copies at that version and five events (version-added, two
 *     copy-added, two fixity-check of method `ocfl-validate` whose detail
 *     keeps the runner's `hashed_scope`) in one guarded batch, and the
 *     same report again writes nothing; a report that disagrees with the
 *     spec is refused and writes nothing; a `failed` report writes
 *     nothing;
 *   - a `second_copy_failed` report registers the version with its
 *     canonical copy alone, and the object is below policy
 *     (`federationSummary`); a copy-only report adds the Dropbox copy at
 *     that version;
 *   - a v2 report moves the object's head and both copies to v2, and
 *     records the version's own counts and delivery; its checks hashed
 *     only v2, so each copy's latest full check stays its v1 check;
 *   - after every registration, each copy's stored latest check is what
 *     `latestCheckOf` gives over the events.
 *
 * Every value is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { storedAndLedgerChecks } from "../helpers/preservation-latest-check";
import {
  applyMigrations,
  cleanDatabase,
  seedTenants,
  seedFederations,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
} from "../helpers/db";
import {
  intakeMasters,
  intakeSpecFor,
  mastersSetSha256,
  readObjectHead,
  statesSetSha256,
  registerIntakeReport,
  type IntakeRows,
  type IntakeSpecInput,
  type PreserveCallbackBody,
} from "../../app/lib/preservation/intake.server";
import { preserveObjectId, RunSpecError, validatePreserveVolumeSpec, type PreserveVolumeSpec } from "../../app/lib/pipeline/run-spec";
import { federationSummary } from "../../app/lib/preservation/ledger";
import { DEFAULT_PRESERVATION_POLICY } from "../../app/lib/preservation/policy";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const RUN = "9c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69";
const h = (c: string) => c.repeat(64);
const ROOT = "test-tenant/co-ahr-not-t009/";

// One delivery (d1), then a retake (d2) that replaced both images of
// record 2 and kept the rest; record 3 excluded on d2.
const ROWS: IntakeRows = {
  deliveries: [
    { id: "d1", state: "superseded", seq: 1 },
    { id: "d2", state: "registered", seq: 2 },
  ],
  images: [
    { deliveryId: "d1", captuaRecordId: 1, captureKey: `${ROOT}captures/a.cr3`, captureSha256: h("a"), captureBytes: 10, recordStatus: "in_review" },
    { deliveryId: "d1", captuaRecordId: 1, captureKey: `${ROOT}captures/b.cr3`, captureSha256: h("b"), captureBytes: 11, recordStatus: "in_review" },
    { deliveryId: "d1", captuaRecordId: 2, captureKey: `${ROOT}captures/c.cr3`, captureSha256: h("c"), captureBytes: 12, recordStatus: "in_review" },
    { deliveryId: "d1", captuaRecordId: 2, captureKey: `${ROOT}captures/d.cr3`, captureSha256: h("d"), captureBytes: 13, recordStatus: "in_review" },
    { deliveryId: "d1", captuaRecordId: 3, captureKey: `${ROOT}captures/e.cr3`, captureSha256: h("e"), captureBytes: 14, recordStatus: "in_review" },
    { deliveryId: "d2", captuaRecordId: 1, captureKey: `${ROOT}captures/a.cr3`, captureSha256: h("a"), captureBytes: 10, recordStatus: "in_review" },
    { deliveryId: "d2", captuaRecordId: 1, captureKey: `${ROOT}captures/b.cr3`, captureSha256: h("b"), captureBytes: 11, recordStatus: "in_review" },
    { deliveryId: "d2", captuaRecordId: 2, captureKey: `${ROOT}captures/c2.cr3`, captureSha256: h("1"), captureBytes: 15, recordStatus: "in_review" },
    { deliveryId: "d2", captuaRecordId: 2, captureKey: `${ROOT}captures/d2.cr3`, captureSha256: h("2"), captureBytes: 16, recordStatus: "in_review" },
    { deliveryId: "d2", captuaRecordId: 3, captureKey: `${ROOT}captures/e.cr3`, captureSha256: h("e"), captureBytes: 14, recordStatus: "in_review" },
  ],
  shots: [
    { deliveryId: "d1", captureKey: `${ROOT}calibration/card-1.cr3`, captureSha256: h("7"), captureBytes: 20 },
    { deliveryId: "d2", captureKey: `${ROOT}calibration/card-2.cr3`, captureSha256: h("8"), captureBytes: 21 },
  ],
  decisions: [
    { captuaRecordId: 1, decision: "approved" },
    { captuaRecordId: 2, decision: "approved" },
    { captuaRecordId: 3, decision: "excluded" },
  ],
};

function filesOf(rows: IntakeRows) {
  const out = intakeMasters(rows);
  if (!("files" in out)) throw new Error(`refused: ${out.refused}`);
  return out.files;
}

const FEDERATION = {
  id: DEFAULT_TEST_FEDERATION_ID,
  slug: "neogranadina",
  preservationEnabled: true,
  preservationBucket: "test-preservation",
  preservationEndpoint: "https://s3.test-000.backblazeb2.com",
  preservationSecondCopyType: "dropbox",
  preservationSecondCopyRoot: "Test Root",
  preservationSecretPrefix: "PRESERVATION_TESTFED",
};

function specInput(over: Partial<IntakeSpecInput> = {}): IntakeSpecInput {
  return {
    runId: RUN,
    createdAt: NOW,
    environment: "staging",
    runner: { image: `test/runner@sha256:${h("0")}`, scriptVersion: "v1.6.0" },
    callback: { origin: "https://fisqua.test", token: "test-token", tokenExpiresAt: NOW + 3_600_000 },
    destination: {
      endpoint: "https://s3.test-000.backblazeb2.com", tilesBucket: "test-tiles", tilesPrefix: "test-tenant",
      imageBaseUrl: "https://iiif.fisqua.test", ocrPrefix: "test-tenant/ocr/",
    },
    volumeId: "volume-1",
    copyOnly: false,
    federation: FEDERATION,
    tenant: { id: DEFAULT_TEST_TENANT_ID, slug: "test-tenant" },
    volume: { mastersEndpoint: "https://s3.test-000.backblazeb2.com", mastersBucket: "test-masters" },
    description: { referenceCode: "co-ahr-not-t009", title: "Test volume", dateExpression: "1700-1710" },
    repositoryCountryCode: "COL",
    files: filesOf(ROWS),
    version: 1,
    deliveryId: "d2",
    releasedBy: "Test Reviewer",
    working: { endpoint: "https://s3.test-000.backblazeb2.com", bucket: "test-working" },
    ...over,
  };
}

async function specOf(over: Partial<IntakeSpecInput> = {}): Promise<PreserveVolumeSpec> {
  const out = await intakeSpecFor(specInput(over));
  if ("refused" in out) throw new Error(`refused: ${out.refused}`);
  return out;
}
const entryOf = (spec: PreserveVolumeSpec) => spec.volumes[0];

describe("the masters of a volume", () => {
  it("lists every master once, with its state and logical path", () => {
    const files = filesOf(ROWS);
    const byPath = Object.fromEntries(files.map((f) => [f.path, [f.state, f.record, f.delivery, f.sha256]]));
    expect(byPath).toEqual({
      "captures/a.cr3": ["approved", "1", "d2", h("a")],
      "captures/b.cr3": ["approved", "1", "d2", h("b")],
      "captures/c2.cr3": ["approved", "2", "d2", h("1")],
      "captures/d2.cr3": ["approved", "2", "d2", h("2")],
      "captures/e.cr3": ["excluded", "3", "d2", h("e")],
      "captures/calibration/card-2.cr3": ["approved", null, "d2", h("8")],
      "captures/replaced/d1/c.cr3": ["replaced", "2", "d1", h("c")],
      "captures/replaced/d1/d.cr3": ["replaced", "2", "d1", h("d")],
      "captures/replaced/d1/calibration/card-1.cr3": ["replaced", null, "d1", h("7")],
    });
    expect(new Set(files.map((f) => f.key)).size).toBe(files.length);
  });

  it("refuses an undecided opening, a key reused with another digest and an unknown size", () => {
    expect(intakeMasters({ ...ROWS, decisions: ROWS.decisions.slice(1) })).toMatchObject({ refused: "undecided_record" });
    const reused = ROWS.images.map((i) => (i.deliveryId === "d1" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureSha256: h("f") } : i));
    expect(intakeMasters({ ...ROWS, images: reused })).toMatchObject({ refused: "master_key_reused" });
    const unsized = ROWS.images.map((i, k) => (k === 6 ? { ...i, captureBytes: null } : i));
    expect(intakeMasters({ ...ROWS, images: unsized })).toMatchObject({ refused: "bytes_unknown" });
  });

  it("refuses two masters of the round at one flat path, naming the path and both keys", () => {
    const clash = [...ROWS.images, {
      deliveryId: "d2", captuaRecordId: 1, captureKey: `${ROOT}other/a.cr3`, captureSha256: h("9"), captureBytes: 10, recordStatus: "in_review",
    }];
    expect(intakeMasters({ ...ROWS, images: clash })).toEqual({
      refused: "path_collision", detail: { path: "captures/a.cr3", keys: [`${ROOT}captures/a.cr3`, `${ROOT}other/a.cr3`] },
    });
  });

  it("gives a state change with the same bytes another states set and the same master set", async () => {
    const files = filesOf(ROWS);
    const flipped = filesOf({ ...ROWS, decisions: ROWS.decisions.map((d) => (d.captuaRecordId === 3 ? { ...d, decision: "approved" } : d)) });
    expect(await mastersSetSha256(flipped)).toBe(await mastersSetSha256(files));
    expect(await statesSetSha256(flipped)).not.toBe(await statesSetSha256(files));
    expect(await statesSetSha256(filesOf(ROWS))).toBe(await statesSetSha256(files));
  });
});

describe("the object id", () => {
  it("is the code under its first two segments for a co-* code, and the normalised code under country and archive otherwise", async () => {
    expect(await preserveObjectId("co-ahr-not-t009", { country: "co", archive: "ahr" })).toEqual({ id: "co-ahr/co-ahr-not-t009", collectionPrefix: "co-ahr" });
    expect(await preserveObjectId("MS 49", { country: "us", archive: "sbmal" })).toEqual({ id: "us-sbmal/us-sbmal-ms-49", collectionPrefix: "us-sbmal" });
  });

  it("normalises as the id rules need: diacritics stripped, trimmed, lowercase, whitespace to hyphens", async () => {
    expect(await preserveObjectId(" MS 49 ", { country: "us", archive: "sbmal" })).toEqual({ id: "us-sbmal/us-sbmal-ms-49", collectionPrefix: "us-sbmal" });
    const composed = await preserveObjectId("\u00c9dition 1", { country: "us", archive: "sbmal" });
    expect(composed).toEqual({ id: "us-sbmal/us-sbmal-edition-1", collectionPrefix: "us-sbmal" });
    expect(await preserveObjectId("E\u0301dition 1", { country: "us", archive: "sbmal" })).toEqual(composed);
    expect(await preserveObjectId("A\u00f1o 1810", { country: "us", archive: "sbmal" })).toEqual({ id: "us-sbmal/us-sbmal-ano-1810", collectionPrefix: "us-sbmal" });
  });

  it("folds compatibility characters by NFKD, as registration's matching does", async () => {
    expect(await preserveObjectId("\u212a 1", { country: "us", archive: "sbmal" })).toEqual({ id: "us-sbmal/us-sbmal-k-1", collectionPrefix: "us-sbmal" });
    expect(await preserveObjectId("MS \uff15\uff10", { country: "us", archive: "sbmal" })).toEqual({ id: "us-sbmal/us-sbmal-ms-50", collectionPrefix: "us-sbmal" });
  });

  it("refuses a code that is still not ASCII once its diacritics are stripped", async () => {
    expect(await preserveObjectId("Stra\u00dfe 1", { country: "us", archive: "sbmal" })).toBeNull();
    expect(await preserveObjectId("\u00d8st 2", { country: "us", archive: "sbmal" })).toBeNull();
  });

  it("keeps the exact code, accents included, beside the stripped id", async () => {
    const spec = entryOf(await specOf({
      tenant: { id: DEFAULT_TEST_TENANT_ID, slug: "sbmal" },
      description: { referenceCode: "A\u00f1o 1810", title: null, dateExpression: null },
      repositoryCountryCode: "USA",
    }));
    expect(spec.object).toEqual({ id: "us-sbmal/us-sbmal-ano-1810", collection_prefix: "us-sbmal", reference_code: "A\u00f1o 1810", version: "v1" });
    expect(spec.version.message).toBe("Captures of A\u00f1o 1810 from delivery d2");
  });

  it("refuses a co-* code that normalisation would change, a code with no country, and an id that is not its own path", async () => {
    expect(await preserveObjectId("co-AHR-not-t009", { country: "co", archive: "ahr" })).toBeNull();
    expect(await preserveObjectId("MS 49", { country: null, archive: "sbmal" })).toBeNull();
    expect(await preserveObjectId("MS 49: f. 2", { country: "us", archive: "sbmal" })).toBeNull();
    expect(await preserveObjectId("MS/49", { country: "us", archive: "sbmal" })).toBeNull();
    expect(await preserveObjectId("MS 49", { country: "us", archive: "sb_mal" })).toBeNull();
  });
});

describe("the preserve_volume spec", () => {
  it("is built from the masters and validates", async () => {
    const whole = await specOf();
    expect(validatePreserveVolumeSpec(whole)).toEqual(whole);
    expect(whole.kind).toBe("preserve_volume");
    expect(whole.jobs).toEqual([{ job_index: 0, volume_ids: ["volume-1"] }]);
    expect(whole.callback.url_template).toBe(`https://fisqua.test/api/pipeline/runs/${RUN}/volumes/{volume_id}/callback`);
    const spec = entryOf(whole);
    expect(spec.object).toEqual({ id: "co-ahr/co-ahr-not-t009", collection_prefix: "co-ahr", reference_code: "co-ahr-not-t009", version: "v1" });
    expect(spec.version).toEqual({ message: "Captures of co-ahr-not-t009 from delivery d2", user: { name: "Test Reviewer" } });
    expect(spec.capture_manifest_body).toBeNull();
    expect(spec.canonical).toEqual({ backend: "b2", endpoint: FEDERATION.preservationEndpoint, bucket: "test-preservation", prefix: "" });
    expect(spec.second_copy).toEqual({ type: "dropbox", root: "Test Root", path: "Test Root/co-ahr/co-ahr-not-t009/" });
    expect(spec.secrets).toEqual({
      canonical_key_id: "PRESERVATION_TESTFED_B2_KEY_ID",
      canonical_key: "PRESERVATION_TESTFED_B2_APPLICATION_KEY",
      dropbox_token: "PRESERVATION_TESTFED_DROPBOX_TOKEN",
    });
    expect(spec.masters.files).toHaveLength(9);
    expect(spec.states_tag_file).toBe("metadata/capture-states.tsv");
    expect(spec.states_tsv.split("\n")).toContain(`captures/a.cr3\tapproved\t1\td2\t${h("a")}`);
    expect(spec.copy_only).toBeUndefined();
    expect(spec.staging.prefix).toBe(`${DEFAULT_TEST_TENANT_ID}/pipeline-runs/${RUN}/staging/`);
  });

  it("names the version after the registry's head, and a round of capture states alone as a correction", async () => {
    expect(entryOf(await specOf({ version: 3 })).object.version).toBe("v3");
    expect(entryOf(await specOf({ version: 3, correction: true })).version.message)
      .toBe("Correction of the capture states of co-ahr-not-t009 from delivery d2");
  });

  it("names an SBMAL object by country, archive and normalised code, with the exact code beside it", async () => {
    const spec = entryOf(await specOf({
      tenant: { id: DEFAULT_TEST_TENANT_ID, slug: "sbmal" },
      description: { referenceCode: "MS 49", title: null, dateExpression: null },
      repositoryCountryCode: "USA",
    }));
    expect(spec.object).toEqual({ id: "us-sbmal/us-sbmal-ms-49", collection_prefix: "us-sbmal", reference_code: "MS 49", version: "v1" });
    expect(spec.unit.reference_code).toBe("MS 49");
    expect(spec.second_copy?.path).toBe("Test Root/us-sbmal/us-sbmal-ms-49/");
  });

  it("puts the Dropbox copy at <root>/<object id>/, the tree of the canonical bucket", async () => {
    const federation = { ...FEDERATION, preservationSecondCopyRoot: "Archivos Comunes/Imagenes/Preservación" };
    const spec = entryOf(await specOf({ federation }));
    expect(spec.second_copy).toEqual({
      type: "dropbox", root: "Archivos Comunes/Imagenes/Preservación", path: "Archivos Comunes/Imagenes/Preservación/co-ahr/co-ahr-not-t009/",
    });
  });

  it("refuses a federation without preservation, without a destination, or with a Dropbox root that is not relative", async () => {
    expect(await intakeSpecFor(specInput({ federation: { ...FEDERATION, preservationEnabled: false } }))).toEqual({ refused: "preservation_disabled" });
    expect(await intakeSpecFor(specInput({ federation: { ...FEDERATION, preservationBucket: null } }))).toMatchObject({
      refused: "destination_unset", detail: { missing: ["preservation_bucket"] },
    });
    for (const root of ["/Archivos Comunes/Preservación", "Preservación/", "a/../b", "a\\b"]) {
      expect(await intakeSpecFor(specInput({ federation: { ...FEDERATION, preservationSecondCopyRoot: root } }))).toEqual({
        refused: "second_copy_root_invalid",
      });
    }
  });

  it("names the federation's Dropbox root namespace in the second copy, and only when it records one", async () => {
    const federation = { ...FEDERATION, preservationSecondCopyRootNamespace: "1875491200" };
    expect(entryOf(await specOf({ federation })).second_copy).toEqual({
      type: "dropbox", root: "Test Root", path: "Test Root/co-ahr/co-ahr-not-t009/", root_namespace: "1875491200",
    });
    expect(Object.keys(entryOf(await specOf()).second_copy!)).toEqual(["type", "root", "path"]);
    expect(await intakeSpecFor(specInput({ federation: { ...federation, preservationSecondCopyRootNamespace: "team-1" } })))
      .toEqual({ refused: "second_copy_root_namespace_invalid" });
  });

  it("names the object by the code it is registered under when the description's has changed since", async () => {
    const volume = entryOf(await specOf({ registeredCode: "co-ahr-not-t010", version: 2 }));
    expect(volume.object).toMatchObject({ id: "co-ahr/co-ahr-not-t010", reference_code: "co-ahr-not-t010", version: "v2" });
    expect(volume.unit.reference_code).toBe("co-ahr-not-t010");
    expect(volume.second_copy!.path).toBe("Test Root/co-ahr/co-ahr-not-t010/");
  });

  it("refuses a code that names no object, and a releaser it does not know", async () => {
    expect(await intakeSpecFor(specInput({ description: { referenceCode: "co-AHR-x", title: null, dateExpression: null } }))).toMatchObject({
      refused: "object_id_unavailable",
    });
    expect(await intakeSpecFor(specInput({ releasedBy: null }))).toEqual({ refused: "released_by_unknown" });
  });

  it("refuses two masters at one path, two at one digest with other sizes, and an object id that nests", async () => {
    const whole = await specOf();
    const spec = entryOf(whole);
    const twice = { ...whole, volumes: [{ ...spec, masters: { ...spec.masters, files: [spec.masters.files[0], spec.masters.files[0]] } }] };
    expect(() => validatePreserveVolumeSpec(twice)).toThrow(RunSpecError);
    const sizes = spec.masters.files.map((f, k) => (k === 1 ? { ...f, sha256: spec.masters.files[0].sha256, bytes: 99 } : f));
    expect(() => validatePreserveVolumeSpec({ ...whole, volumes: [{ ...spec, masters: { ...spec.masters, files: sizes } }] })).toThrow(/sha256_size/);
    const nested = { ...spec, object: { ...spec.object, id: "co-ahr/co-ahr-not-t009/x" } };
    expect(() => validatePreserveVolumeSpec({ ...whole, volumes: [nested] })).toThrow(/object_id/);
  });
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const count = async (table: string) =>
  Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0);

function reportFor(whole: PreserveVolumeSpec, status: PreserveCallbackBody["status"] = "done", inventory = h("6")): PreserveCallbackBody {
  const spec = entryOf(whole);
  const n = Number(spec.object.version.slice(1));
  const bytes = spec.masters.files.reduce((s, f) => s + f.bytes, 0);
  const detail = (files: number) => ({
    head: spec.object.version, files, bytes, hashed_files: files, hashed_bytes: bytes,
    hashed_scope: "head_version", earlier_versions_checked: "presence_and_size",
  });
  const canonical = {
    location_type: "b2" as const,
    locator: `${spec.canonical.bucket}/${spec.canonical.prefix}${spec.object.id}/`,
    role: "canonical" as const,
    check: { method: "ocfl-validate" as const, result: "pass" as const, occurred_at: "2026-11-28T12:10:00Z", detail: detail(14) },
  };
  const offsite = {
    location_type: "dropbox" as const,
    locator: spec.second_copy!.path,
    role: "offsite" as const,
    check: { method: "ocfl-validate" as const, result: "pass" as const, occurred_at: "2026-11-28T12:20:00Z", detail: detail(14) },
  };
  return {
    run_id: whole.run_id,
    status,
    object: {
      id: spec.object.id, reference_code: spec.object.reference_code, root: spec.object.id, digest_algorithm: "sha256",
      head: spec.object.version, inventory_sha256: inventory,
    },
    version: {
      name: spec.object.version, number: n, created: "2026-11-28T12:05:00Z", message: spec.version.message, user: spec.version.user,
      inventory_sha256: inventory, state_files: spec.masters.files.length + 3, state_bytes: bytes + 300,
      added_files: spec.masters.files.length + 3, added_bytes: bytes + 300,
    },
    copies: spec.copy_only ? (status === "done" ? [offsite] : []) : status === "done" ? [canonical, offsite] : [canonical],
  };
}

describe("registering a report", () => {
  const db = () => drizzle(env.DB);

  beforeEach(async () => {
    await applyMigrations();
    await cleanDatabase();
    await seedTenants();
    await seedFederations();
  });

  // Every registration keeps each copy's latest full check on its row, as the ledger reads it from the events.
  const register = async (spec: PreserveVolumeSpec, body: PreserveCallbackBody, now = NOW) => {
    const result = await registerIntakeReport(db(), {
      spec, body, federationId: DEFAULT_TEST_FEDERATION_ID, tenantId: DEFAULT_TEST_TENANT_ID, descriptionId: null,
      mastersSetSha256: await mastersSetSha256(entryOf(spec).masters.files),
      statesSetSha256: await statesSetSha256(entryOf(spec).masters.files), deliveryId: null, now,
    });
    const { stored, ledger } = await storedAndLedgerChecks(async (q) => (await env.DB.prepare(q).all<Record<string, unknown>>()).results);
    expect(stored).toEqual(ledger);
    return result;
  };

  it("registers object, version, two copies and their events on done, once", async () => {
    const spec = await specOf();
    expect(await register(spec, reportFor(spec))).toMatchObject({ registered: true });
    expect([await count("preservation_objects"), await count("preservation_versions"), await count("preservation_copies")]).toEqual([1, 1, 2]);
    const kinds = (await env.DB.prepare("SELECT kind, method, origin, version FROM preservation_events ORDER BY kind, copy_id").all()).results;
    expect(kinds.map((k: any) => [k.kind, k.method, k.origin, k.version])).toEqual([
      ["copy-added", null, "run", 1],
      ["copy-added", null, "run", 1],
      ["fixity-check", "ocfl-validate", "run", 1],
      ["fixity-check", "ocfl-validate", "run", 1],
      ["version-added", null, "run", 1],
    ]);
    const check = await env.DB.prepare("SELECT detail FROM preservation_events WHERE kind = 'fixity-check' LIMIT 1").first<{ detail: string }>();
    expect(JSON.parse(check!.detail)).toMatchObject({ run_id: RUN, head: "v1", hashed_scope: "head_version", earlier_versions_checked: "presence_and_size" });
    const object = await env.DB.prepare("SELECT tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256 FROM preservation_objects").first();
    expect(object).toEqual({
      tenant_id: DEFAULT_TEST_TENANT_ID, ocfl_id: "co-ahr/co-ahr-not-t009", reference_code: "co-ahr-not-t009", unit_kind: "volume",
      head_version: 1, inventory_sha256: h("6"),
    });
    const version = await env.DB.prepare("SELECT number, message, user_name, user_address, file_count, delivery_id FROM preservation_versions").first();
    expect(version).toEqual({
      number: 1, message: "Captures of co-ahr-not-t009 from delivery d2", user_name: "Test Reviewer", user_address: null, file_count: 12, delivery_id: null,
    });
    const copies = (await env.DB.prepare("SELECT location_type, locator, role, head_version_seen FROM preservation_copies ORDER BY location_type").all()).results;
    expect(copies).toEqual([
      { location_type: "b2", locator: "test-preservation/co-ahr/co-ahr-not-t009/", role: "canonical", head_version_seen: 1 },
      { location_type: "dropbox", locator: "Test Root/co-ahr/co-ahr-not-t009/", role: "offsite", head_version_seen: 1 },
    ]);
    const head = await readObjectHead(db(), DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, {
      id: "no-such-description", referenceCode: "co-ahr-not-t009",
    });
    expect(head).toMatchObject({
      ocflId: "co-ahr/co-ahr-not-t009", head: 1, mastersSetSha256: await mastersSetSha256(entryOf(spec).masters.files),
      statesSetSha256: await statesSetSha256(entryOf(spec).masters.files),
    });

    expect(await register(spec, reportFor(spec), NOW + 1000)).toEqual({ registered: false, reason: "not_written" });
    expect([await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 2, 5]);
  });

  it("refuses a report that disagrees with the spec, and writes nothing", async () => {
    const spec = await specOf();
    const wrongId = reportFor(spec);
    wrongId.object!.id = "co-ahr/co-ahr-not-t010";
    expect(await register(spec, wrongId)).toMatchObject({ registered: false, reason: "disagrees_with_spec", problems: ["object.id"] });
    const wrongHead = reportFor(spec);
    wrongHead.object!.head = "v2";
    expect(await register(spec, wrongHead)).toMatchObject({ registered: false, reason: "disagrees_with_spec" });
    const wrongUser = reportFor(spec);
    wrongUser.version!.user = { name: "Someone Else" };
    expect(await register(spec, wrongUser)).toMatchObject({ registered: false, reason: "disagrees_with_spec", problems: ["version.user"] });
    const wrongMethod = reportFor(spec);
    (wrongMethod.copies![0].check as any).method = "bagit-full";
    expect(await register(spec, wrongMethod)).toMatchObject({ registered: false, reason: "disagrees_with_spec" });
    const otherHeadChecked = reportFor(spec);
    otherHeadChecked.copies![0].check.detail = { ...otherHeadChecked.copies![0].check.detail, head: "v2" };
    expect(await register(spec, otherHeadChecked)).toMatchObject({ registered: false, reason: "disagrees_with_spec", problems: ["copies"] });
    expect(await register(spec, { run_id: spec.run_id, status: "failed", error: { class: "fixity", stage: "staging", message: "a master does not match" } })).toEqual({ registered: false, reason: "failed_run" });
    expect([await count("preservation_objects"), await count("preservation_versions"), await count("preservation_events")]).toEqual([0, 0, 0]);
  });

  it("registers the version with its canonical copy alone on second_copy_failed, below policy, and a copy-only report adds the second", async () => {
    const spec = await specOf();
    expect(await register(spec, reportFor(spec, "second_copy_failed"))).toMatchObject({ registered: true });
    const objects = (await env.DB.prepare("SELECT id, head_version AS headVersion, state FROM preservation_objects").all()).results as never[];
    const copies = (await env.DB.prepare(
      "SELECT id, object_id AS objectId, location_type AS locationType, role, state, head_version_seen AS headVersionSeen FROM preservation_copies",
    ).all()).results as never[];
    expect(copies).toHaveLength(1);
    const summary = federationSummary(objects, copies, new Map(), DEFAULT_PRESERVATION_POLICY, NOW);
    expect(summary.belowPolicy).toHaveLength(1);

    const retry = await specOf({ runId: "1c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", copyOnly: true });
    expect(await register(retry, reportFor(retry), NOW + 5000)).toMatchObject({ registered: true });
    expect([await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 2, 5]);
    expect(await register(retry, reportFor(retry), NOW + 6000)).toEqual({ registered: false, reason: "not_written" });
    expect(await register(retry, reportFor(retry, "done", h("5")), NOW + 7000)).toEqual({ registered: false, reason: "registered_with_other_inventory" });
  });

  it("takes a copy-only report of an earlier version whose bucket head is later, and advances only the Dropbox copy", async () => {
    const first = await specOf();
    await register(first, reportFor(first, "second_copy_failed"));
    const files = filesOf({ ...ROWS, images: ROWS.images.map((i) => (i.deliveryId === "d2" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureKey: `${ROOT}captures/a2.cr3`, captureSha256: h("3") } : i)) });
    const second = await specOf({ runId: "2c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files, version: 2 });
    await register(second, reportFor(second, "second_copy_failed", h("4")), NOW + 10_000);
    const copy = await specOf({ runId: "4c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", copyOnly: true });
    const body = reportFor(copy, "done");
    body.object = { ...body.object!, head: "v2", inventory_sha256: h("4") };
    expect(await register(copy, body, NOW + 20_000)).toMatchObject({ registered: true });
    expect(await env.DB.prepare("SELECT head_version, inventory_sha256 FROM preservation_objects").first()).toEqual({ head_version: 2, inventory_sha256: h("4") });
    expect((await env.DB.prepare("SELECT location_type, head_version_seen FROM preservation_copies ORDER BY location_type").all()).results).toEqual([
      { location_type: "b2", head_version_seen: 2 }, { location_type: "dropbox", head_version_seen: 1 },
    ]);
    const earlier = reportFor(copy, "done");
    earlier.object = { ...earlier.object!, head: "v0" as string };
    expect(await register(copy, { ...earlier, object: { ...earlier.object!, head: "v1", inventory_sha256: h("5") } }, NOW + 30_000))
      .toMatchObject({ registered: false, reason: "disagrees_with_spec", problems: ["object.inventory_sha256"] });
  });

  it("takes a copy-only report whose Dropbox copy already held a later version, checked by its root files only", async () => {
    const first = await specOf();
    await register(first, reportFor(first, "second_copy_failed"));
    const files = filesOf({ ...ROWS, images: ROWS.images.map((i) => (i.deliveryId === "d2" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureKey: `${ROOT}captures/a2.cr3`, captureSha256: h("3") } : i)) });
    const second = await specOf({ runId: "2c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files, version: 2 });
    await register(second, reportFor(second, "second_copy_failed", h("4")), NOW + 10_000);
    const copy = await specOf({ runId: "5c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", copyOnly: true });
    const body = reportFor(copy, "done");
    body.object = { ...body.object!, head: "v2", inventory_sha256: h("4") };
    body.copies![0].check.detail = { ...body.copies![0].check.detail, head: "v2", hashed_scope: "root_files" };
    expect(await register(copy, body, NOW + 20_000)).toMatchObject({ registered: true });
    expect(await env.DB.prepare("SELECT head_version_seen FROM preservation_copies WHERE location_type = 'dropbox'").first()).toEqual({ head_version_seen: 2 });
    const event = await env.DB.prepare("SELECT version, detail FROM preservation_events WHERE kind = 'fixity-check' AND recorded_at = ?").bind(NOW + 20_000).first<{ version: number; detail: string }>();
    expect([event!.version, JSON.parse(event!.detail).hashed_scope]).toEqual([2, "root_files"]);

    const otherHead = reportFor(copy, "done");
    otherHead.object = { ...otherHead.object!, head: "v2", inventory_sha256: h("9") };
    otherHead.copies![0].check.detail = { ...otherHead.copies![0].check.detail, head: "v2", hashed_scope: "root_files" };
    await env.DB.prepare("UPDATE preservation_copies SET head_version_seen = 1 WHERE location_type = 'dropbox'").run();
    expect(await register(copy, otherHead, NOW + 25_000)).toEqual({ registered: false, reason: "registered_with_other_inventory" });
    expect(await env.DB.prepare("SELECT head_version_seen FROM preservation_copies WHERE location_type = 'dropbox'").first()).toEqual({ head_version_seen: 1 });

    const tooFar = reportFor(copy, "done");
    tooFar.object = { ...tooFar.object!, head: "v2", inventory_sha256: h("4") };
    tooFar.copies![0].check.detail = { ...tooFar.copies![0].check.detail, head: "v3", hashed_scope: "root_files" };
    expect(await register(copy, tooFar, NOW + 30_000)).toMatchObject({ registered: false, reason: "disagrees_with_spec", problems: ["copies"] });
  });

  it("takes a root-files check of a version between the one copied and the bucket head, which matches the registry's head", async () => {
    const changed = (k: string, d: string) => filesOf({ ...ROWS, images: ROWS.images.map((i) =>
      (i.deliveryId === "d2" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureKey: `${ROOT}captures/${k}.cr3`, captureSha256: h(d) } : i)) });
    const first = await specOf();
    await register(first, reportFor(first, "second_copy_failed"));
    const second = await specOf({ runId: "2c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files: changed("a2", "3"), version: 2 });
    await register(second, reportFor(second, "second_copy_failed", h("4")), NOW + 10_000);
    const third = await specOf({ runId: "3c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files: changed("a3", "5"), version: 3 });
    await register(third, reportFor(third, "second_copy_failed", h("7")), NOW + 20_000);
    const copy = await specOf({ runId: "8c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", copyOnly: true });
    const body = reportFor(copy, "done");
    body.object = { ...body.object!, head: "v3", inventory_sha256: h("7") };
    body.copies![0].check.detail = { ...body.copies![0].check.detail, head: "v2", hashed_scope: "root_files" };
    expect(await register(copy, body, NOW + 30_000)).toMatchObject({ registered: true });
    expect(await env.DB.prepare("SELECT head_version_seen FROM preservation_copies WHERE location_type = 'dropbox'").first()).toEqual({ head_version_seen: 2 });

    const wrongHead = reportFor(copy, "done");
    wrongHead.object = { ...wrongHead.object!, head: "v3", inventory_sha256: h("8") };
    wrongHead.copies![0].check.detail = { ...wrongHead.copies![0].check.detail, head: "v3", hashed_scope: "root_files" };
    expect(await register(copy, wrongHead, NOW + 40_000)).toEqual({ registered: false, reason: "registered_with_other_inventory" });
  });

  it("refuses a copy-only report whose object head is not the registry's head, whatever its check's scope", async () => {
    const first = await specOf();
    await register(first, reportFor(first, "second_copy_failed"));
    const files = filesOf({ ...ROWS, images: ROWS.images.map((i) => (i.deliveryId === "d2" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureKey: `${ROOT}captures/a2.cr3`, captureSha256: h("3") } : i)) });
    const second = await specOf({ runId: "2c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files, version: 2 });
    await register(second, reportFor(second, "second_copy_failed", h("4")), NOW + 10_000);
    const copy = await specOf({ runId: "9c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a6a", copyOnly: true });
    const unknown = reportFor(copy, "done");
    unknown.object = { ...unknown.object!, head: "v3", inventory_sha256: h("e") };
    expect(await register(copy, unknown, NOW + 20_000)).toEqual({ registered: false, reason: "registered_with_other_inventory" });
    const behind = reportFor(copy, "done");
    behind.object = { ...behind.object!, head: "v1" };
    expect(await register(copy, behind, NOW + 21_000)).toEqual({ registered: false, reason: "registered_with_other_inventory" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM preservation_copies WHERE location_type = 'dropbox'").first()).toEqual({ n: 0 });
  });

  it("revives a missing Dropbox copy at the version copied, lower than it saw before, and never a retired one", async () => {
    const first = await specOf();
    await register(first, reportFor(first, "second_copy_failed"));
    const files = filesOf({ ...ROWS, images: ROWS.images.map((i) => (i.deliveryId === "d2" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureKey: `${ROOT}captures/a2.cr3`, captureSha256: h("3") } : i)) });
    const second = await specOf({ runId: "2c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files, version: 2 });
    await register(second, reportFor(second, "second_copy_failed", h("4")), NOW + 10_000);
    const objectId = (await env.DB.prepare("SELECT id FROM preservation_objects").first<{ id: string }>())!.id;
    const insertCopy = (state: string) => env.DB.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) " +
        "VALUES ('copy-dbx', ?, ?, 'dropbox', 'Test Root/co-ahr/co-ahr-not-t009/', 'offsite', ?, 2, 1, 1)",
    ).bind(DEFAULT_TEST_TENANT_ID, objectId, state).run();
    await insertCopy("missing");
    const copy = await specOf({ runId: "6c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", copyOnly: true });
    const body = reportFor(copy, "done");
    body.object = { ...body.object!, head: "v2", inventory_sha256: h("4") };
    expect(await register(copy, body, NOW + 20_000)).toMatchObject({ registered: true });
    expect(await env.DB.prepare("SELECT state, head_version_seen FROM preservation_copies WHERE id = 'copy-dbx'").first())
      .toEqual({ state: "present", head_version_seen: 1 });
    const revived = await env.DB.prepare("SELECT kind, version, detail FROM preservation_events WHERE copy_id = 'copy-dbx' AND kind = 'copy-added'")
      .first<{ kind: string; version: number; detail: string }>();
    expect([revived!.version, JSON.parse(revived!.detail).revived]).toEqual([1, true]);

    await env.DB.prepare("UPDATE preservation_copies SET state = 'retired', head_version_seen = 2 WHERE id = 'copy-dbx'").run();
    const again = await specOf({ runId: "7c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", copyOnly: true });
    const body2 = reportFor(again, "done");
    body2.object = { ...body2.object!, head: "v2", inventory_sha256: h("4") };
    await register(again, body2, NOW + 30_000);
    expect(await env.DB.prepare("SELECT state, head_version_seen FROM preservation_copies WHERE id = 'copy-dbx'").first())
      .toEqual({ state: "retired", head_version_seen: 2 });
  });

  it("moves the object's head and its copies to v2 on a v2 report", async () => {
    const first = await specOf();
    await register(first, reportFor(first));
    const changed = ROWS.images.map((i) => (i.deliveryId === "d2" && i.captureKey.endsWith("/a.cr3") ? { ...i, captureKey: `${ROOT}captures/a2.cr3`, captureSha256: h("3") } : i));
    const files = filesOf({ ...ROWS, images: changed });
    const second = await specOf({ runId: "2c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files, version: 2 });
    expect(entryOf(second).object.version).toBe("v2");
    expect(await register(second, reportFor(second, "done", h("4")), NOW + 10_000)).toMatchObject({ registered: true });
    const object = await env.DB.prepare("SELECT head_version, inventory_sha256 FROM preservation_objects").first();
    expect(object).toEqual({ head_version: 2, inventory_sha256: h("4") });
    expect((await env.DB.prepare("SELECT number FROM preservation_versions ORDER BY number").all()).results).toEqual([{ number: 1 }, { number: 2 }]);
    expect((await env.DB.prepare("SELECT head_version_seen FROM preservation_copies").all()).results).toEqual([
      { head_version_seen: 2 }, { head_version_seen: 2 },
    ]);
    expect(await count("preservation_copies")).toBe(2);
    expect(await count("preservation_events")).toBe(5 + 3);
    // The v2 checks hashed only the new version, so each copy's latest full check is still its v1 check.
    const latest = (await env.DB.prepare(
      "SELECT e.version AS version, c.last_check_result AS result FROM preservation_copies c JOIN preservation_events e ON e.id = c.last_check_event_id",
    ).all()).results;
    expect(latest).toEqual([{ version: 1, result: "pass" }, { version: 1, result: "pass" }]);

    // A second v2 report with another inventory than the registered v2 is refused.
    const stale = await specOf({ runId: "3c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69", files, version: 2 });
    expect(await register(stale, reportFor(stale, "done", h("2")), NOW + 20_000)).toEqual({ registered: false, reason: "registered_with_other_inventory" });
  });
});

// @version v0.11.0
