/**
 * Tests — letting a volume go while another project acts on it
 *
 * This suite pins that `removeVolumeFromProject` decides at write time,
 * inside its batch, not from what it read before. Each case runs a
 * second write between the removal's read and its batch, through a
 * database whose `batch` runs that write first:
 *
 *   - two projects let a shared volume go at once: the second removal
 *     finds no other holder left and is refused (`changed`), so the
 *     volume keeps a holder;
 *   - a project lets go of a volume it alone holds while another project
 *     shares it: the removal finds another holder and is refused
 *     (`changed`), so the volume, its pages and the new holder stay.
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
import { seedProject, seedVolume, holdVolume, seedPage, count } from "../helpers/project-volumes";
import { removeVolumeFromProject } from "../../app/lib/volumes.server";
import { holdingProjects } from "../../app/lib/project-volumes.server";

const db = drizzle(env.DB);

/** `db`, whose first `batch` runs `meanwhile` before it. */
function interleaved(meanwhile: () => Promise<unknown>): DrizzleD1Database<any> {
  let done = false;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements: any) => {
          if (!done) {
            done = true;
            await meanwhile();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as DrizzleD1Database<any>;
}

describe("removing a volume at the same time as another project", () => {
  let pA: string, pB: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const u = (await createTestUser()).id;
    pA = await seedProject(u);
    pB = await seedProject(u);
  });

  it("two removals of a shared volume at once leave it a holder", async () => {
    const v = await seedVolume({ projectId: pA });
    await holdVolume(pA, v, 10);
    await holdVolume(pB, v, 20);
    const first = removeVolumeFromProject(
      interleaved(() => removeVolumeFromProject(db, { tenantId: T, projectId: pB, volumeId: v })),
      { tenantId: T, projectId: pA, volumeId: v },
    );
    expect(await first).toEqual({ ok: false, reason: "changed" });
    expect((await holdingProjects(db, T, v)).map((p) => p.projectId)).toEqual([pA]);
    expect(await count("volumes", `id = '${v}'`)).toBe(1);
  });

  it("a volume shared while its only holder lets it go is kept, with its pages", async () => {
    const v = await seedVolume({ projectId: pA });
    await holdVolume(pA, v, 10);
    await seedPage(v, 1);
    const result = await removeVolumeFromProject(
      interleaved(() => holdVolume(pB, v, 20)),
      { tenantId: T, projectId: pA, volumeId: v },
    );
    expect(result).toEqual({ ok: false, reason: "changed" });
    expect(await count("volumes", `id = '${v}'`)).toBe(1);
    expect(await count("volume_pages", `volume_id = '${v}'`)).toBe(1);
    expect((await holdingProjects(db, T, v)).map((p) => p.projectId)).toEqual([pA, pB]);
  });

  it("a volume started while its only holder lets it go is kept", async () => {
    const v = await seedVolume({ projectId: pA });
    await holdVolume(pA, v, 10);
    const result = await removeVolumeFromProject(
      interleaved(() => env.DB.prepare("UPDATE volumes SET status = 'in_progress' WHERE id = ?").bind(v).run()),
      { tenantId: T, projectId: pA, volumeId: v },
    );
    expect(result).toEqual({ ok: false, reason: "changed" });
    expect(await count("volumes", `id = '${v}'`)).toBe(1);
  });

  it("with nothing in between, a sole unstarted volume is deleted with its rows", async () => {
    const v = await seedVolume({ projectId: pA });
    await holdVolume(pA, v, 10);
    await seedPage(v, 1);
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: v })).toEqual({ ok: true, volumeDeleted: true });
    expect([await count("volumes", `id = '${v}'`), await count("volume_pages", `volume_id = '${v}'`), await count("project_volumes", `volume_id = '${v}'`)]).toEqual([0, 0, 0]);
  });
});

// @version v0.10.0
