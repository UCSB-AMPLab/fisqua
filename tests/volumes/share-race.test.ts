/**
 * Tests — sharing a volume its last holder lets go of meanwhile
 *
 * This suite pins what `addVolumeToProject` does when the volume it is
 * about to share is deleted between its read and its write: the last
 * project holding it let it go. The share's insert then writes no row,
 * and the add does not report a share that did not happen. It makes the
 * volume afresh instead, anchored to the description, with its pages
 * and this project's join row, and reports `shared: false`. When a third
 * project makes the volume again meanwhile, before the add reads it once
 * more or between that read and its own create, the add shares the new
 * volume: it answers `already_in_project` only when this project holds
 * the volume, and it tries at most three times before answering
 * `changed`.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedRepository, seedDescription, seedProject, count } from "../helpers/project-volumes";
import { addVolumeToProject, removeVolumeFromProject } from "../../app/lib/volumes.server";
import { holdingProjects } from "../../app/lib/project-volumes.server";
import type { ParsedManifest } from "../../app/lib/iiif.server";

const db = drizzle(env.DB);
const CODE = "co-test-t2-share";
const manifest: ParsedManifest = {
  name: "Test volume",
  referenceCode: CODE,
  manifestUrl: `https://manifests.zasqua.org/${CODE}/manifest.json`,
  pageCount: 2,
  pages: [1, 2].map((position) => ({ position, width: 10, height: 10, imageUrl: `https://iiif.zasqua.org/tiles/${CODE}/${position}`, label: `img ${position}` })),
};

/** `db`, whose first `batch` runs `meanwhile` before it, or whose n-th batch runs the n-th of a list. */
function interleaved(meanwhile: (() => Promise<unknown>) | Array<(() => Promise<unknown>) | null>): DrizzleD1Database<any> {
  const steps = Array.isArray(meanwhile) ? [...meanwhile] : [meanwhile];
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements: any) => {
          const step = steps.shift();
          if (step) await step();
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DrizzleD1Database<any>;
}

describe("sharing a volume that is deleted meanwhile", () => {
  let u: string, pA: string, pB: string, desc: string;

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

  it("makes the volume afresh instead of reporting a share that wrote nothing", async () => {
    const first = await addVolumeToProject(db, { projectId: pA, manifest, userId: u, now: 1 });
    if (!first.ok) throw new Error("setup");
    const out = await addVolumeToProject(
      interleaved(() => removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: first.volumeId })),
      { projectId: pB, manifest, userId: u, now: 2 },
    );
    expect(out).toEqual({ ok: true, volumeId: expect.any(String), shared: false });
    if (!out.ok) return;
    expect(out.volumeId).not.toBe(first.volumeId);
    expect(await count("volumes")).toBe(1);
    expect(await count("volume_pages", `volume_id = '${out.volumeId}'`)).toBe(2);
    expect((await holdingProjects(db, T, out.volumeId)).map((p) => p.projectId)).toEqual([pB]);
    expect(
      (await env.DB.prepare("SELECT description_id FROM volumes WHERE id = ?").bind(out.volumeId).first<{ description_id: string }>())?.description_id,
    ).toBe(desc);
  });

  async function recreatedBy(projectId: string) {
    const out = await addVolumeToProject(db, { projectId, manifest, userId: u, now: 3 });
    if (!out.ok) throw new Error("recreate");
    return out.volumeId;
  }

  it("shares a volume made again before it reads once more", async () => {
    const pC = await seedProject(u);
    const first = await addVolumeToProject(db, { projectId: pA, manifest, userId: u, now: 1 });
    if (!first.ok) throw new Error("setup");
    let remade = "";
    const out = await addVolumeToProject(
      interleaved(async () => {
        await removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: first.volumeId });
        remade = await recreatedBy(pC);
      }),
      { projectId: pB, manifest, userId: u, now: 2 },
    );
    expect(out).toEqual({ ok: true, volumeId: remade, shared: true });
    expect((await holdingProjects(db, T, remade)).map((p) => p.projectId).sort()).toEqual([pB, pC].sort());
  });

  it("shares a volume made again between its read and its own create", async () => {
    const pC = await seedProject(u);
    const first = await addVolumeToProject(db, { projectId: pA, manifest, userId: u, now: 1 });
    if (!first.ok) throw new Error("setup");
    let remade = "";
    const out = await addVolumeToProject(
      interleaved([
        () => removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: first.volumeId }),
        async () => {
          remade = await recreatedBy(pC);
        },
      ]),
      { projectId: pB, manifest, userId: u, now: 2 },
    );
    expect(out).toEqual({ ok: true, volumeId: remade, shared: true });
    expect(await count("volumes")).toBe(1);
    expect((await holdingProjects(db, T, remade)).map((p) => p.projectId).sort()).toEqual([pB, pC].sort());
  });

  it("answers changed when every attempt is overtaken", async () => {
    const first = await addVolumeToProject(db, { projectId: pA, manifest, userId: u, now: 1 });
    if (!first.ok) throw new Error("setup");
    let current = first.volumeId;
    const pC = await seedProject(u);
    // Before each of the add's writes, the volume it read is deleted and made again.
    const overtake = async () => {
      await removeVolumeFromProject(db, { tenantId: T, projectId: current === first.volumeId ? pA : pC, volumeId: current });
      current = await recreatedBy(pC);
    };
    const out = await addVolumeToProject(interleaved([overtake, overtake, overtake]), { projectId: pB, manifest, userId: u, now: 2 });
    expect(out).toEqual({ ok: false, reason: "changed" });
    expect(await count("project_volumes", `project_id = '${pB}'`)).toBe(0);
  });
});

// @version v0.10.0
