/**
 * Test helper — a volume whose entries are ready to become descriptions
 *
 * This module deals with the records the description creation suites
 * share. `seedPromotionVolume` writes, in the default test workspace, a
 * repository, the volume's own description (the parent), a volume
 * anchored to it in the project given (or, with `anchored: false`, one
 * that finds it by its reference code) and held by that project, its pages, and `count` entries
 * that are approved items with the fields the descriptive standard asks
 * for, one page each. `approvedEntries` writes more such entries on a
 * volume. `codesFor` gives each entry a code under a prefix.
 * `openPromotionTask` writes an open description creation task over some
 * entries straight to the tables. `createVia` runs the engine end to end
 * outside a task (plan, batch, manifests), for the engine's own suites;
 * `TEST_TARGET` is the manifest destination it writes to by default.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { DEFAULT_TEST_TENANT_ID } from "./db";
import { holdVolume, seedRepository, seedVolume } from "./project-volumes";
import { drizzle } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import {
  composeDescriptionCreation,
  planDescriptionCreation,
  writePendingManifests,
  type ManifestTarget,
  type PlanArgs,
} from "../../app/lib/promote/promote.server";
import type { ManifestWriter } from "../../app/lib/pipeline/canonical.server";

export interface PromotionVolume {
  repositoryId: string;
  parentId: string;
  volumeId: string;
  entryIds: string[];
}

export async function approvedEntries(volumeId: string, count: number, from = 0, tenantId = DEFAULT_TEST_TENANT_ID): Promise<string[]> {
  const ids: string[] = [];
  const statements: D1PreparedStatement[] = [];
  for (let i = from; i < from + count; i += 1) {
    const id = crypto.randomUUID();
    ids.push(id);
    statements.push(
      env.DB.prepare(
        "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, end_page, type, title, resource_type, date_expression, scope_content, language, extent, description_status, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'item', ?, 'texto', '1650', 'Venta de tierras', 'spa', '2 folios', 'approved', 1, 1)",
      ).bind(id, tenantId, volumeId, i, i + 1, i + 1, `Escritura ${i + 1}`),
    );
  }
  for (let i = 0; i < statements.length; i += 50) await env.DB.batch(statements.slice(i, i + 50));
  return ids;
}

export async function seedPromotionVolume(args: { projectId: string; count: number; parentId?: string; code?: string; anchored?: boolean }): Promise<PromotionVolume> {
  const repositoryId = await seedRepository();
  const code = args.code ?? `co-test-${crypto.randomUUID().slice(0, 6)}`;
  const parentId = args.parentId ?? crypto.randomUUID();
  if (!args.parentId) {
    await env.DB.prepare(
      "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, depth, path_cache, child_count, created_at, updated_at) VALUES (?, ?, ?, 'file', ?, 'Protocolo 2', 2, 'Fondo > Protocolo 2', 0, 1, 1)",
    )
      .bind(parentId, DEFAULT_TEST_TENANT_ID, repositoryId, code)
      .run();
  }
  const volumeId = await seedVolume({ projectId: args.projectId, referenceCode: code, descriptionId: args.anchored === false ? null : parentId, status: "approved" });
  await holdVolume(args.projectId, volumeId, 1);
  const pages: D1PreparedStatement[] = [];
  for (let p = 1; p <= Math.max(args.count, 1) + 1; p += 1) {
    pages.push(
      env.DB.prepare("INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, created_at) VALUES (?, ?, ?, ?, ?, 10, 10, 1)").bind(
        crypto.randomUUID(),
        DEFAULT_TEST_TENANT_ID,
        volumeId,
        p,
        `https://images.example.test/${volumeId}/${p}`,
      ),
    );
  }
  for (let i = 0; i < pages.length; i += 50) await env.DB.batch(pages.slice(i, i + 50));
  const entryIds = await approvedEntries(volumeId, args.count);
  return { repositoryId, parentId, volumeId, entryIds };
}

/** Each entry's code: the prefix and its place, from 1, in three digits. */
/** An open description creation task over the entries given, written straight to the tables. */
export async function openPromotionTask(projectId: string, volumeId: string, entryIds: readonly string[], originUserId: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at, steward_required) VALUES (?, ?, ?, 'cataloguing.promotion', 'volume', ?, 'person', ?, 'backlog', ?, 1, 1, 0)",
  )
    .bind(id, DEFAULT_TEST_TENANT_ID, projectId, volumeId, originUserId, crypto.randomUUID())
    .run();
  for (const e of entryIds) await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'entry', ?, 'work')").bind(id, e).run();
  return id;
}

export const codesFor = (ids: readonly string[], prefix = "co-test-d") => ids.map((entryId, i) => ({ entryId, referenceCode: `${prefix}${String(i + 1).padStart(3, "0")}` }));

/** The manifest destination the engine's suites write to. */
export const TEST_TARGET: ManifestTarget = { endpoint: "https://acct.r2.cloudflarestorage.com", bucket: "test-manifests", keyPrefix: "neogranadina/", manifestBaseUrl: "https://manifests.example.test/neogranadina" };

/** The engine end to end outside a task: plan, one batch, then the stored manifests written. */
export async function createVia(args: Omit<PlanArgs, "destination"> & { destination?: ManifestTarget; writer: ManifestWriter }) {
  const db = drizzle(env.DB);
  const destination = args.destination ?? TEST_TARGET;
  const plan = await planDescriptionCreation(db, { ...args, destination });
  const statements = composeDescriptionCreation(db, plan, { userId: args.userId });
  if (statements.length > 0) await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  const written = await writePendingManifests(db, { tenantId: args.tenantId, writer: args.writer, destination, descriptionIds: plan.rows.map((r) => r.descriptionId) });
  return { plan, ...written };
}

// @version v0.12.0
