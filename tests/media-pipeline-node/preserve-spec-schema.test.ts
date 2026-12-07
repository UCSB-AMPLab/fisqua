/**
 * Tests — the preservation run's spec against the committed JSON Schema
 *
 * Fisqua builds a `preserve_volume` spec (`buildPreserveVolumeSpec` in
 * `app/lib/pipeline/run-spec.ts`) and validates it with its Zod mirror;
 * the runner validates the same document against its byte-identical copy
 * of `app/lib/pipeline/run-spec.schema.json`. This suite checks, in the
 * Node pool with Ajv as `run-spec-schema.test.ts` does, that every spec
 * Fisqua builds (a new object's v1, a later version, a code outside
 * `co-*`, a copy-only retry, an object with no second copy, a second copy
 * in a Dropbox team folder) passes the JSON Schema; that the second copy
 * names `root_namespace` only when the federation records one; that the
 * schema takes the namespace as 1 to 20 digits or null, and both refuse
 * any other value; and that a spec the schema refuses (a secret name with the
 * wrong suffix, a file outside `captures/`, a version name that is not
 * `v<n>`, the states file elsewhere) is refused by the Zod mirror too.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import {
  buildPreserveVolumeSpec,
  preserveVolumeSpecSchema,
  type BuildPreserveVolumeSpecInput,
} from "../../app/lib/pipeline/run-spec";

const schemaPath = fileURLToPath(new URL("../../app/lib/pipeline/run-spec.schema.json", import.meta.url));
const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true });
addFormats(ajv);
const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, "utf8")));

const ENDPOINT = "https://s3.us-west-000.backblazeb2.com";
const h = (c: string) => c.repeat(64);
const T = Date.UTC(2026, 10, 28, 12, 0, 0);
const RUN = "9c2e4a1b-5d3f-4e6a-8b70-1f2d3c4b5a69";

function input(over: Partial<BuildPreserveVolumeSpecInput> = {}): BuildPreserveVolumeSpecInput {
  return {
    runId: RUN,
    tenantId: "tenant-1",
    environment: "staging",
    createdAt: T,
    runner: { image: `ghcr.io/test/runner@sha256:${h("0")}`, scriptVersion: "v1.6.0" },
    callback: { origin: "https://fisqua.test", token: "test-token", tokenExpiresAt: T + 3_600_000 },
    destination: { endpoint: ENDPOINT, tilesBucket: "test-tiles", tilesPrefix: "test-tenant", imageBaseUrl: "https://iiif.test", ocrPrefix: "test-tenant/ocr/" },
    working: { endpoint: ENDPOINT, bucket: "test-working" },
    volumeId: "volume-1",
    copyOnly: false,
    unit: { federation_slug: "testfed", tenant_slug: "test-tenant", reference_code: "co-ahr-not-t009", unit_kind: "volume", title: "Test", dates: null },
    object: { id: "co-ahr/co-ahr-not-t009", collection_prefix: "co-ahr", reference_code: "co-ahr-not-t009", version: "v1" },
    version: { message: "Captures of co-ahr-not-t009 from delivery d2", user: { name: "Test Reviewer" } },
    masters: {
      endpoint: ENDPOINT,
      bucket: "test-masters",
      files: [
        { key: "t/co-ahr-not-t009/captures/a.cr3", sha256: h("a"), bytes: 10, path: "captures/a.cr3", state: "approved", record: "1", delivery: "d2" },
        { key: "t/co-ahr-not-t009/captures/b.cr3", sha256: h("b"), bytes: 10, path: "captures/replaced/d1/b.cr3", state: "replaced", record: "2", delivery: "d1" },
        { key: "t/co-ahr-not-t009/calibration/c.cr3", sha256: h("c"), bytes: 10, path: "captures/calibration/c.cr3", state: "approved", record: null, delivery: "d2" },
      ],
    },
    captureManifestBody: null,
    canonical: { endpoint: ENDPOINT, bucket: "test-preservation" },
    secondCopy: { root: "Test Root", path: "Test Root/co-ahr/co-ahr-not-t009/" },
    secretPrefix: "PRESERVATION_TESTFED",
    ...over,
  };
}

const verdicts = (doc: unknown) => [validate(doc), preserveVolumeSpecSchema.safeParse(doc).success];

describe("the preservation spec and the JSON Schema", () => {
  it("passes the schema for every spec Fisqua builds", () => {
    const cases = [
      input(),
      input({ object: { ...input().object, version: "v2" } }),
      input({
        unit: { ...input().unit, tenant_slug: "sbmal", reference_code: "MS 49" },
        object: { id: "us-sbmal/us-sbmal-ms-49", collection_prefix: "us-sbmal", reference_code: "MS 49", version: "v1" },
        secondCopy: { root: "Test Root", path: "Test Root/us-sbmal/us-sbmal-ms-49/" },
      }),
      input({ copyOnly: true }),
      input({ secondCopy: null }),
      input({ secondCopy: { ...input().secondCopy!, rootNamespace: "1234567890" } }),
      input({ secondCopy: { ...input().secondCopy!, rootNamespace: null } }),
    ];
    for (const c of cases) {
      const spec = buildPreserveVolumeSpec(c);
      expect(validate(spec), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it("is refused by both for a wrong secret suffix, a file outside captures/, a bad version name or the states file elsewhere", () => {
    const spec = buildPreserveVolumeSpec(input()) as any;
    const wrongSecret = structuredClone(spec);
    wrongSecret.volumes[0].secrets.canonical_key = "PRESERVATION_TESTFED_KEY";
    expect(verdicts(wrongSecret)).toEqual([false, false]);
    const outside = structuredClone(spec);
    outside.volumes[0].masters.files[0].path = "other/a.cr3";
    expect(verdicts(outside)).toEqual([false, false]);
    const version = structuredClone(spec);
    version.volumes[0].object.version = "v0";
    expect(verdicts(version)).toEqual([false, false]);
    const states = structuredClone(spec);
    states.volumes[0].states_tag_file = "capture-states.tsv";
    expect(verdicts(states)).toEqual([false, false]);
    const bag = structuredClone(spec);
    bag.volumes[0].bag = { identifier: "co-ahr-not-t009-captures", collection_prefix: "co-ahr", supersedes: null };
    expect(verdicts(bag)).toEqual([false, false]);
  });
});

describe("the second copy's Dropbox root namespace", () => {
  it("is named only when the federation records one", () => {
    const withNamespace = buildPreserveVolumeSpec(input({ secondCopy: { ...input().secondCopy!, rootNamespace: "1234567890" } }));
    expect(withNamespace.volumes[0].second_copy).toEqual({
      type: "dropbox",
      root: "Test Root",
      path: "Test Root/co-ahr/co-ahr-not-t009/",
      root_namespace: "1234567890",
    });
    for (const rootNamespace of [null, undefined]) {
      const spec = buildPreserveVolumeSpec(input({ secondCopy: { ...input().secondCopy!, rootNamespace } }));
      expect(Object.keys(spec.volumes[0].second_copy!)).toEqual(["type", "root", "path"]);
    }
  });

  it("is taken as 1 to 20 digits or null, and any other value is refused by both", () => {
    const spec = buildPreserveVolumeSpec(input()) as any;
    const withValue = (v: unknown) => {
      const doc = structuredClone(spec);
      doc.volumes[0].second_copy.root_namespace = v;
      return doc;
    };
    expect(verdicts(withValue("12345678901234567890"))).toEqual([true, true]);
    expect(verdicts(withValue(null))).toEqual([true, true]);
    for (const bad of ["", "abc", "12a", "123456789012345678901", 42]) {
      expect(verdicts(withValue(bad))).toEqual([false, false]);
    }
  });
});

// @version v0.11.0
