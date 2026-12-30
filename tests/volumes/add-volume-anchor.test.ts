/**
 * Tests — adding a volume through its description
 *
 * This suite pins `addVolumeToProject` and the `add-volumes` action of
 * the project volumes page. A manifest is added
 * through the description of the project's workspace that has its
 * reference code: a new volume is anchored to it, with its pages and one
 * `project_volumes` row; the same manifest in a second project shares
 * the volume and writes no page; a code with no description, another
 * manifest for a described volume, and a second add to one project are
 * refused; a fragment on the address is neither stored nor compared; and two adds of one description at once end with one volume
 * held by both projects. There is no separate switch: wherever the
 * route is reachable (the work system on), it shares and
 * refuses; where it is off, the route is not found.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedRepository, seedDescription, seedProject, seedMember, count } from "../helpers/project-volumes";
import { tenantContext, userContext } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { addVolumeToProject } from "../../app/lib/volumes.server";
import { holdingProjects } from "../../app/lib/project-volumes.server";
import type { ParsedManifest } from "../../app/lib/iiif.server";

const db = drizzle(env.DB);
const CODE = "co-test-t2-vol";
const URL_A = `https://manifests.zasqua.org/${CODE}/manifest.json`;
const OTHER_URL = "https://manifests.zasqua.org/co-test-t2-other/manifest.json";

const manifest: ParsedManifest = {
  name: "Test volume",
  referenceCode: CODE,
  manifestUrl: URL_A,
  pageCount: 13,
  pages: Array.from({ length: 13 }, (_, i) => ({
    position: i + 1,
    width: 100,
    height: 100,
    imageUrl: `https://iiif.zasqua.org/tiles/${CODE}/page-${i + 1}`,
    label: `img ${i + 1}`,
  })),
};

const volumeRow = (id: string) =>
  env.DB.prepare("SELECT tenant_id, project_id, description_id FROM volumes WHERE id = ?").bind(id).first<Record<string, string>>();
const joinRows = (projectId: string, volumeId: string) =>
  env.DB.prepare("SELECT added_by, added_at FROM project_volumes WHERE project_id = ? AND volume_id = ?").bind(projectId, volumeId).all().then((r) => r.results);

describe("addVolumeToProject", () => {
  let u: string, pA: string, pB: string, desc: string;
  const args = () => ({ projectId: pA, manifest, userId: u, now: 1000 });

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    u = (await createTestUser()).id;
    pA = await seedProject(u);
    pB = await seedProject(u);
    desc = await seedDescription({ repositoryId: await seedRepository(), referenceCode: CODE });
  });

  it("a manifest with a matching description makes an anchored volume, its pages and one join row", async () => {
    const out = await addVolumeToProject(db, args());
    expect(out).toEqual({ ok: true, volumeId: expect.any(String), shared: false });
    if (!out.ok) return;
    expect(await volumeRow(out.volumeId)).toEqual({ tenant_id: T, project_id: pA, description_id: desc });
    expect(await count("volume_pages", `volume_id = '${out.volumeId}'`)).toBe(13);
    expect(await joinRows(pA, out.volumeId)).toEqual([{ added_by: u, added_at: 1000 }]);
  });

  it("the same manifest in a second project shares the volume and writes no page", async () => {
    const first = await addVolumeToProject(db, args());
    const pagesBefore = await count("volume_pages");
    const out = await addVolumeToProject(db, { ...args(), projectId: pB, now: 2000 });
    expect(out).toEqual({ ok: true, volumeId: first.ok ? first.volumeId : "", shared: true });
    expect(await count("volume_pages")).toBe(pagesBefore);
    expect(await count("volumes")).toBe(1);
    expect(await joinRows(pB, first.ok ? first.volumeId : "")).toEqual([{ added_by: u, added_at: 2000 }]);
  });

  it("a manifest whose code has no description is refused and writes nothing", async () => {
    expect(await addVolumeToProject(db, { ...args(), manifest: { ...manifest, referenceCode: "CO-NONE" } })).toEqual({ ok: false, reason: "no_description" });
    expect([await count("volumes"), await count("volume_pages"), await count("project_volumes")]).toEqual([0, 0, 0]);
  });

  it("a description in another workspace does not count", async () => {
    await env.DB.prepare("DELETE FROM descriptions").run();
    await seedDescription({ tenantId: OTHER_T, repositoryId: await seedRepository(OTHER_T), referenceCode: CODE });
    expect(await addVolumeToProject(db, args())).toEqual({ ok: false, reason: "no_description" });
    expect(await count("volumes")).toBe(0);
  });

  it("another manifest for a description that has a volume is refused", async () => {
    await addVolumeToProject(db, args());
    expect(await addVolumeToProject(db, { ...args(), projectId: pB, manifest: { ...manifest, manifestUrl: OTHER_URL } })).toEqual({ ok: false, reason: "other_manifest" });
    expect(await count("project_volumes")).toBe(1);
  });

  it("stores the address without its fragment, and shares the volume with an address that has one", async () => {
    const stored = async () => (await env.DB.prepare("SELECT manifest_url FROM volumes").all()).results.map((r) => r.manifest_url);
    const withFragment = { ...manifest, manifestUrl: `${URL_A}#page=1` };
    expect(await addVolumeToProject(db, { ...args(), manifest: withFragment })).toMatchObject({ ok: true, shared: false });
    expect(await stored()).toEqual([URL_A]);
    expect(await addVolumeToProject(db, { ...args(), projectId: pB, manifest: withFragment })).toMatchObject({ ok: true, shared: true });
    // One stored with its fragment before.
    await env.DB.prepare("UPDATE volumes SET manifest_url = manifest_url || '#page=1'").run();
    const pC = await seedProject(u);
    expect(await addVolumeToProject(db, { ...args(), projectId: pC })).toMatchObject({ ok: true, shared: true });
  });

  it("adding a volume to a project that holds it is refused", async () => {
    await addVolumeToProject(db, args());
    expect(await addVolumeToProject(db, args())).toEqual({ ok: false, reason: "already_in_project" });
    expect(await count("project_volumes")).toBe(1);
  });

  it("two adds of one description at once end with one volume in both projects", async () => {
    const [a, b] = await Promise.all([addVolumeToProject(db, args()), addVolumeToProject(db, { ...args(), projectId: pB })]);
    expect(a.ok && b.ok && a.volumeId === b.volumeId).toBe(true);
    expect(await count("volumes")).toBe(1);
    expect(await count("volume_pages")).toBe(13);
    if (!a.ok) return;
    expect((await holdingProjects(db, T, a.volumeId)).map((p) => p.projectId).sort()).toEqual([pA, pB].sort());
  });


});

describe("the add-volumes action", () => {
  let lead: string, pA: string, pB: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    lead = (await createTestUser()).id;
    pA = await seedProject(lead);
    pB = await seedProject(lead);
    await seedMember(pA, lead, "lead");
    await seedMember(pB, lead, "lead");
    await seedDescription({ repositoryId: await seedRepository(), referenceCode: CODE });
    // parseManifest fetches the manifest: answer with a small IIIF v3 manifest
    // whose homepage gives its reference code.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      const code = url.includes("co-test-t2-none") ? "co-test-t2-none" : CODE;
      return Response.json({
        "@context": "http://iiif.io/api/presentation/3/context.json",
        id: url,
        type: "Manifest",
        label: { none: ["Test volume"] },
        homepage: [{ id: `https://zasqua.org/${code}`, type: "Text" }],
        items: [
          {
            id: `${url}/canvas/1`,
            type: "Canvas",
            width: 100,
            height: 100,
            label: { none: ["img 1"] },
            items: [{ id: `${url}/page/1`, type: "AnnotationPage", items: [{ id: `${url}/anno/1`, type: "Annotation", motivation: "painting", target: `${url}/canvas/1`, body: { id: `https://iiif.zasqua.org/tiles/${code}/full/max/0/default.jpg`, type: "Image", service: [{ id: `https://iiif.zasqua.org/tiles/${code}`, type: "ImageService3" }] } }] }],
          },
        ],
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function addVolumes(projectId: string, urls: string[], workSystemEnabled = true) {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: lead }));
    ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled }));
    (ctx as any).cloudflare = { env };
    await i18nextMiddleware(
      { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
      async () => new Response(null),
    );
    const { action } = await import("../../app/routes/_auth.projects.$id.volumes");
    return (await action({
      request: new Request("http://neogranadina.fisqua.test/", {
        method: "POST",
        body: new URLSearchParams({ _action: "add-volumes", manifestUrls: urls.join("\n") }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params: { id: projectId },
    } as any)) as any;
  }

  it("the add-volumes route is not found where the work system is off", async () => {
    await expect(addVolumes(pA, [URL_A], false)).rejects.toMatchObject({ status: 404 });
    expect(await count("volumes")).toBe(0);
  });

  it("add-volumes reports each refusal with its message and a shared volume with the shared line", async () => {
    const first = await addVolumes(pA, [URL_A]);
    expect(first.results).toEqual([expect.objectContaining({ url: URL_A, success: true, shared: false })]);

    const second = await addVolumes(pB, [URL_A, "https://manifests.zasqua.org/co-test-t2-none/manifest.json"]);
    expect(second.results[0]).toEqual(expect.objectContaining({ success: true, shared: true, volumeName: "Test volume" }));
    expect(second.results[1]).toEqual(
      expect.objectContaining({ success: false, error: "No description in this workspace has the reference code co-test-t2-none. Create the description first, then add the volume." }),
    );

    const again = await addVolumes(pB, [URL_A]);
    expect(again.results[0]).toEqual(expect.objectContaining({ success: false, error: "This volume is already in the project." }));
  });
});

// @version v0.12.0
