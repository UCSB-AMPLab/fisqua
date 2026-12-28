/**
 * Test helper — projects that hold volumes
 *
 * This module deals with the rows the volume-anchoring suites need over
 * and over: a repository and a description to anchor a volume to, a
 * project, a volume, the `project_volumes` row that puts a volume in a
 * project, and a project membership. Each function writes one row with
 * raw SQL and returns its id, so a suite can build a volume held by two
 * projects, or a project of another workspace, in a few lines.
 *
 * `addTestVolume` adds a manifest to a project the way the volumes page
 * does, first writing a description with the manifest's reference code
 * in the project's workspace when there is none, and returns the
 * volume's row.
 *
 * `backfillProjectVolumes` gives every volume that no project holds a
 * join row for its `project_id`, as migration 0139 did, so a fixture that
 * writes `volumes` rows directly can stay as it is and call it once
 * after.
 *
 * The users the rows name are made by the caller with `createTestUser`.
 * Every value written is a test value; nothing here is archival data.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { DEFAULT_TEST_TENANT_ID } from "./db";
import { volumes } from "../../app/db/schema";
import { addVolumeToProject } from "../../app/lib/volumes.server";
import type { ParsedManifest } from "../../app/lib/iiif.server";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

export async function seedRepository(tenantId: string = DEFAULT_TEST_TENANT_ID, id: string = crypto.randomUUID()): Promise<string> {
  await run(
    "INSERT INTO repositories (id, tenant_id, code, name, country_code, created_at, updated_at) VALUES (?, ?, ?, 'Test repository', 'COL', 1, 1)",
    id, tenantId, `REPO-${id.slice(0, 8)}`,
  );
  return id;
}

export async function seedDescription(args: {
  tenantId?: string;
  repositoryId: string;
  referenceCode: string;
  id?: string;
  level?: string;
  isPublished?: boolean;
  lastExportedAt?: number | null;
  updatedAt?: number;
}): Promise<string> {
  const id = args.id ?? crypto.randomUUID();
  await run(
    "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, is_published, last_exported_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'Test description', ?, ?, 1, ?)",
    id, args.tenantId ?? DEFAULT_TEST_TENANT_ID, args.repositoryId, args.level ?? "file", args.referenceCode,
    args.isPublished ? 1 : 0, args.lastExportedAt ?? null, args.updatedAt ?? 1,
  );
  return id;
}

export async function seedProject(createdBy: string, tenantId: string = DEFAULT_TEST_TENANT_ID, id: string = crypto.randomUUID()): Promise<string> {
  await run(
    "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
    id, tenantId, `Project ${id.slice(0, 8)}`, createdBy,
  );
  return id;
}

export async function seedVolume(args: {
  projectId: string;
  tenantId?: string;
  referenceCode?: string;
  descriptionId?: string | null;
  status?: string;
  createdAt?: number;
  manifestUrl?: string;
  id?: string;
}): Promise<string> {
  const id = args.id ?? crypto.randomUUID();
  await run(
    "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, status, description_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
    id, args.tenantId ?? DEFAULT_TEST_TENANT_ID, args.projectId, `Volume ${id.slice(0, 8)}`, args.referenceCode ?? `CODE-${id.slice(0, 8)}`,
    args.manifestUrl ?? `https://example.test/${id}/manifest.json`, args.status ?? "unstarted", args.descriptionId ?? null,
    args.createdAt ?? 1, args.createdAt ?? 1,
  );
  return id;
}

/**
 * Puts `volumeId` in `projectId`, as the add path or the backfill would.
 * 0139's trigger already holds a volume seeded with no anchor in its
 * `project_id`; this then sets when the project took it.
 */
export async function holdVolume(projectId: string, volumeId: string, addedAt: number, tenantId: string = DEFAULT_TEST_TENANT_ID): Promise<void> {
  await run(
    "INSERT INTO project_volumes (id, tenant_id, project_id, volume_id, added_by, added_at) VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT (project_id, volume_id) DO UPDATE SET added_at = excluded.added_at",
    crypto.randomUUID(), tenantId, projectId, volumeId, addedAt,
  );
}

/**
 * Adds a membership. A project role is `lead` or `member`; `cataloguer`
 * and `reviewer` write a member row and give the person that standing in
 * the project's workspace, unless they already have one, so a fixture
 * written in the old roles keeps its meaning. `standing`, when given,
 * is written for any role, again unless one is set.
 */
export async function seedMember(
  projectId: string,
  userId: string,
  role: "lead" | "cataloguer" | "reviewer" | "member",
  standing?: "volunteer" | "cataloguer" | "reviewer",
): Promise<void> {
  await run(
    "INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 1)",
    crypto.randomUUID(), projectId, userId, role === "lead" ? "lead" : "member",
  );
  const given = standing ?? (role === "cataloguer" || role === "reviewer" ? role : undefined);
  if (given) {
    await run(
      "INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at) " +
        "SELECT tenant_id, ?, ?, NULL, 1 FROM projects WHERE id = ? " +
        "AND NOT EXISTS (SELECT 1 FROM workspace_standings ws WHERE ws.tenant_id = projects.tenant_id AND ws.user_id = ?)",
      userId, given, projectId, userId,
    );
  }
}

export async function seedPage(volumeId: string, position: number, tenantId: string = DEFAULT_TEST_TENANT_ID): Promise<string> {
  const id = crypto.randomUUID();
  await run(
    "INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, created_at) VALUES (?, ?, ?, ?, ?, 10, 10, 1)",
    id, tenantId, volumeId, position, `https://example.test/${volumeId}/${position}`,
  );
  return id;
}

export async function seedEntry(volumeId: string, position: number, descriptionStatus = "unassigned", tenantId: string = DEFAULT_TEST_TENANT_ID): Promise<string> {
  const id = crypto.randomUUID();
  await run(
    "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, description_status, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, 1, 1)",
    id, tenantId, volumeId, position, descriptionStatus,
  );
  return id;
}

export async function count(table: string, where = "1"): Promise<number> {
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>())!.n;
}

/** The volume's `project_id`, its first holding project. */
export async function homeOf(volumeId: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT project_id FROM volumes WHERE id = ?").bind(volumeId).first<{ project_id: string }>())?.project_id;
}

/** Holds each volume no project holds in its `project_id`, as 0139's backfill does. */
export async function backfillProjectVolumes(): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO project_volumes (id, tenant_id, project_id, volume_id, added_by, added_at)
     SELECT lower(hex(randomblob(16))), v.tenant_id, v.project_id, v.id, NULL, v.created_at FROM volumes v
     WHERE NOT EXISTS (SELECT 1 FROM project_volumes pv WHERE pv.volume_id = v.id)`,
  ).run();
}

/**
 * Adds `manifest` to `projectId` through `addVolumeToProject`, after
 * making sure its description exists.
 */
export async function addTestVolume(projectId: string, manifest: ParsedManifest): Promise<typeof volumes.$inferSelect> {
  const project = await env.DB.prepare("SELECT tenant_id, created_by FROM projects WHERE id = ?").bind(projectId).first<{ tenant_id: string; created_by: string }>();
  if (!project) throw new Error(`addTestVolume: no project ${projectId}`);
  const existing = await env.DB.prepare("SELECT id FROM descriptions WHERE tenant_id = ? AND reference_code = ?").bind(project.tenant_id, manifest.referenceCode).first();
  if (!existing) {
    await seedDescription({ tenantId: project.tenant_id, repositoryId: await seedRepository(project.tenant_id), referenceCode: manifest.referenceCode });
  }
  const db = drizzle(env.DB);
  const out = await addVolumeToProject(db, { projectId, manifest, userId: project.created_by, now: Date.now() });
  if (!out.ok) throw new Error(`addTestVolume: ${out.reason}`);
  return (await db.select().from(volumes).where(eq(volumes.id, out.volumeId)).get())!;
}

// @version v0.12.0
