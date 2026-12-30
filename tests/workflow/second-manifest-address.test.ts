/**
 * Tests — a second manifest address, from the exchange to publication
 *
 * This suite runs the whole sequence over one test D1 and one in-memory
 * manifest bucket (`fakeS3`): two records exchange codes
 * (`recode-description`), the ones without a manifest are given images
 * (`set-images`), the catalogue publication refreshes their manifests
 * (`refreshOwnManifests`), both are built again (`update-manifest`), and
 * the codes are exchanged back and the manifests built again. It does so
 * for a pair where both records have a manifest, where neither has, and
 * where one has, with codes of the form the archive uses. Each manifest
 * has to follow its own record at every step, stay where it was first
 * published, and give its record's code when it is read
 * (`parseManifestDocument`).
 *
 * The command line's D1 reads and its SQL file go to the test D1; its
 * files are a map. Every title and text here is a test value.
 *
 * @version v0.12.0
 */
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { refreshOwnManifests } from "../../app/lib/export/own-manifests.server";
import { ExportStorage } from "../../app/lib/export/r2-client.server";
import { parseManifestDocument } from "../../app/lib/iiif.server";
import { parseDescriptionChangeFile } from "../../scripts/lib/descriptions-cli/change-file";
import { runDescriptions } from "../../scripts/lib/descriptions-cli/run";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { fakeS3, type FakeS3 } from "../helpers/fake-s3";
import { seedTenantDestination, TEST_MANIFEST_BASE, TEST_MANIFEST_BUCKET } from "../helpers/media-pipeline";

// Starts wrangler as a child process, which the Workers runtime has not; the reads here go to the test D1.
vi.mock("../../scripts/lib/d1-cli", () => ({ runD1: () => { throw new Error("no wrangler here"); }, runD1Json: () => { throw new Error("no wrangler here"); } }));

const FONDS = "co-ahrb-aht";
const ONE = "co-ahrb-aht-026-d002";
const TWO = "co-ahrb-aht-027-d002";
const SITE = "https://zasqua.org";
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [REPO, ROOT, A, B] = [900, 901, 1, 2].map(ids);
const urlOf = (segment: string) => `${TEST_MANIFEST_BASE}/iiif/${segment}/manifest.json`;
const tenant = { id: DEFAULT_TEST_TENANT_ID, federationId: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina", descriptiveStandard: "isadg" };
type Cells = Record<string, string>;

const csvOf = (rows: Cells[]) => {
  const header = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [header, ...rows.map((r) => header.map((h) => r[h] ?? ""))].map((line) => line.join(",")).join("\n") + "\n";
};

/** Eight images of a test volume, as the runner's manifests show them. */
function sourceManifest() {
  const id = urlOf("co-test-source");
  return {
    "@context": "http://iiif.io/api/presentation/3/context.json", id, type: "Manifest", label: { es: ["Prueba"] },
    items: Array.from({ length: 8 }, (_, i) => {
      const canvas = `${id.replace("/manifest.json", "")}/canvas/${i + 1}`;
      const image = `https://iiif.example/co-ahrb-aht-026/img_000${i + 1}`;
      return { id: canvas, type: "Canvas", label: { none: [`img ${i + 1}`] }, height: 1500, width: 1000, items: [{ id: `${canvas}/page`, type: "AnnotationPage", items: [{
        id: `${canvas}/annotation`, type: "Annotation", motivation: "painting", target: canvas,
        body: { id: `${image}/full/max/0/default.jpg`, type: "Image", height: 1500, width: 1000, format: "image/jpeg", service: [{ id: image, type: "ImageService3", profile: "level0" }] },
      }] }] };
    }),
  };
}

describe("a second manifest address, from the exchange to publication", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  let fake: FakeS3;
  let files: Map<string, string>;
  let runs = 0;
  const put = (key: string, body: string) =>
    fake.objects.set(`${TEST_MANIFEST_BUCKET}/${key}`, { bytes: new TextEncoder().encode(body), etag: `put-${(runs += 1)}`, contentType: "application/json", meta: {} });

  async function cli(file: string, rows: Cells[]) {
    const input = csvOf(rows.map((r) => ({ changelog_note: "Prueba", ...r })));
    const report = await runDescriptions(
      { file, rows: parseDescriptionChangeFile(input, file), sha256: createHash("sha256").update(input).digest("hex") },
      { target: "staging", tenant: "neogranadina", actorEmail: "second@example.org", apply: true, confirmProduction: false },
      {
        rows: async (query) => (await env.DB.prepare(query).all()).results as Record<string, unknown>[],
        writeFile: (p, t) => void files.set(p, t),
        createFile: (p, t) => void files.set(p, t),
        readFile: (p) => files.get(p)!,
        readIfPresent: (p) => files.get(p) ?? null,
        renameFile: (from, to) => {
          files.set(to, files.get(from)!);
          files.delete(from);
        },
        readLock: () => null,
        newId: () => crypto.randomUUID(),
        applyFile: async (_p, statements) => void (await env.DB.batch(statements.map((s) => env.DB.prepare(s)))),
        now: () => Date.now(),
        fetchManifest: async (url) => {
          const held = fake.text(TEST_MANIFEST_BUCKET, url.replace(/[?#].*$/, "").slice(TEST_MANIFEST_BASE.length + 1));
          return held === null ? { status: 404 } : { status: 200, text: held };
        },
        putObject: (_bucket, key, body) => void put(key, body),
      },
      () => {},
    );
    expect(report.refusals, file).toEqual([]);
    expect(report.problems, file).toEqual([]);
    expect(report.outcome, file).toBe("verified");
    return report;
  }

  async function seed() {
    await cleanDatabase();
    await seedTenantDestination();
    fake = fakeS3([TEST_MANIFEST_BUCKET]);
    files = new Map();
    put("iiif/co-test-source/manifest.json", JSON.stringify(sourceManifest()));
    const db = drizzle(env.DB, { schema });
    const at = Date.now() - 60_000;
    await env.DB.prepare("UPDATE tenants SET public_site_url = ?, public_site_name = 'Prueba', provider_name = 'Prueba', provider_url = 'https://provider.example' WHERE id = ?").bind(SITE, tenant.id).run();
    await db.insert(schema.users).values({ id: ids(700), tenantId: tenant.id, email: "second@example.org", isAdmin: true, createdAt: at, updatedAt: at });
    await db.insert(schema.repositories).values({
      id: REPO, tenantId: tenant.id, code: "co-prueba", name: "Archivo de prueba", manifestRights: "http://creativecommons.org/licenses/by-nc/4.0/", enabled: true, createdAt: at, updatedAt: at,
    });
    const row = (id: string, code: string, title: string, over = {}) => ({
      id, tenantId: tenant.id, repositoryId: REPO, parentId: ROOT, rootDescriptionId: ROOT, depth: 1, descriptionLevel: "item" as const, referenceCode: code, localIdentifier: code,
      title, scopeContent: `${title}: alcance.`, isPublished: true, createdAt: at, updatedAt: at, ...over,
    });
    await db.insert(schema.descriptions).values(row(ROOT, FONDS, "Fondo de prueba", { parentId: null, depth: 0, descriptionLevel: "fonds", childCount: 2 }));
    await db.insert(schema.descriptions).values(row(A, ONE, "Documento A de prueba", { position: 0 }));
    await db.insert(schema.descriptions).values(row(B, TWO, "Documento B de prueba", { position: 1 }));
  }

  const images = (code: string, n: number): Cells => ({
    op: "set-images", reference_code: code, images: `CO_AHRB_AHT_026-img_000${n}.jpg`, first_image: `CO_AHRB_AHT_026-img_000${n}.jpg`,
    last_image: `CO_AHRB_AHT_026-img_000${n}.jpg`, n_images: "1", source_manifest: urlOf("co-test-source"),
  });
  const recode = (id: string, from: string, to: string): Cells => ({ op: "recode-description", fisqua_id: id, reference_code: from, new_code: to });
  const publish = async () => {
    const state = await refreshOwnManifests(
      { db: drizzle(env.DB, { schema }), env: { ...env }, storage: new ExportStorage(env.EXPORT_BUCKET), fetchImpl: fake.fetch, sleep: async () => {} } as any,
      tenant as any, FONDS, { force: true },
    );
    expect(state.done).toBe(true);
    return state.counts;
  };

  /** Each record's manifest is at its address and says what the record says, with its own image. */
  async function check(what: string, expected: Record<string, { code: string; at: string; image: number }>) {
    for (const [id, { code, at, image }] of Object.entries(expected)) {
      const d = (await env.DB.prepare("SELECT reference_code, title, scope_content, iiif_manifest_url FROM descriptions WHERE id = ?").bind(id).first<Record<string, string>>())!;
      expect([d.reference_code, d.iiif_manifest_url], what).toEqual([code, urlOf(at)]);
      const m = JSON.parse(fake.text(TEST_MANIFEST_BUCKET, `iiif/${at}/manifest.json`)!);
      expect(m, what).toMatchObject({ id: urlOf(at), label: { es: [d.title] }, summary: { es: [d.scope_content] } });
      expect(m.homepage[0], what).toMatchObject({ id: `${SITE}/${code}/`, label: { es: [d.title] } });
      expect(m.items[0].items[0].items[0].body.id, what).toContain(`/img_000${image}/`);
      expect(parseManifestDocument(m, d.iiif_manifest_url).referenceCode, what).toBe(code);
    }
  }

  for (const [name, first, places] of [
    ["both have one", [A, B], { [A]: ONE, [B]: TWO }],
    ["neither has one", [], { [A]: TWO, [B]: ONE }],
    ["only the first has one", [A], { [A]: ONE, [B]: `${ONE}--2` }],
    ["only the second has one", [B], { [A]: `${TWO}--2`, [B]: TWO }],
  ] as Array<[string, string[], Record<string, string>]>) {
    it(`keeps each manifest with its record when ${name}`, async () => {
      await seed();
      const image: Record<string, number> = { [A]: 1, [B]: 2 };
      const old: Record<string, string> = { [A]: ONE, [B]: TWO };
      const now: Record<string, string> = { [A]: TWO, [B]: ONE };
      const expected = (codes: Record<string, string>) => Object.fromEntries([A, B].map((id) => [id, { code: codes[id], at: places[id], image: image[id] }]));
      if (first.length > 0) await cli("before.csv", first.map((id) => images(old[id], image[id])));
      await cli("exchange.csv", [recode(A, ONE, TWO), recode(B, TWO, ONE)]);
      const rest = [A, B].filter((id) => !first.includes(id));
      if (rest.length > 0) await cli("images.csv", rest.map((id) => images(now[id], image[id])));

      // Those given before the exchange still say what they said; the publication brings them into line.
      expect(await publish()).toEqual({ ...(first.length > 0 ? { written: first.length } : {}), ...(rest.length > 0 ? { unchanged: rest.length } : {}) });
      await check("after the publication", expected(now));

      await env.DB.prepare("UPDATE descriptions SET title = title || ' corregido', updated_at = updated_at + 1 WHERE id IN (?, ?)").bind(A, B).run();
      expect(await publish()).toEqual({ written: 2 });
      await check("after a correction", expected(now));

      // The reference and the METS address, which the publication leaves, follow the record here.
      await cli("rebuild.csv", [A, B].map((id) => ({ op: "update-manifest", fisqua_id: id, reference_code: now[id] })));
      await check("after update-manifest", expected(now));
      for (const id of [A, B]) {
        const m = JSON.parse(fake.text(TEST_MANIFEST_BUCKET, `iiif/${places[id]}/manifest.json`)!);
        expect(m.metadata.find((x: any) => x.label.en[0] === "Reference").value.es).toEqual([now[id]]);
      }
      expect(await publish()).toEqual({ unchanged: 2 });

      // The codes exchanged back: every address stays with its record. The code each one leaves is a former code of
      // the other already, so it is not recorded again, and the publication refreshes only the manifests first given
      // under the present code; `update-manifest` brings the others into line.
      await cli("back.csv", [recode(A, TWO, ONE), recode(B, ONE, TWO)]);
      expect(await publish()).toEqual(first.length > 0 ? { written: first.length } : {});
      await cli("rebuild-back.csv", [A, B].map((id) => ({ op: "update-manifest", fisqua_id: id, reference_code: old[id] })));
      await check("after the exchange back", expected(old));
    });
  }
});

// @version v0.12.0
