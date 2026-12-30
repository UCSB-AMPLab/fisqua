/**
 * The Volume Board — reading how far each volume is
 *
 * This module deals with the table of volumes that staff read to see
 * how far each module has taken each one and what is still open on it.
 * `loadVolumeBoard` is the board's page (`/volumenes`), for the request
 * workspace; `loadProjectBoard` is the same table for one project's
 * volumes, on the project's Overview. Neither writes anything.
 *
 * WHICH VOLUMES. A description is on the board when a module holds
 * something for it: a capture delivery of its reference code, a pipeline
 * volume, a preservation object that is not withdrawn, or a cataloguing
 * volume (`heldSql`). Each is listed once. A preservation object, a
 * delivery or a cataloguing volume with no description has no row; a
 * project's Overview counts its volumes of that kind (`unlinked`).
 *
 * WHO SEES THEM. People who see every task of the workspace (its admins
 * and the cataloguing area's admin) see every volume. Anyone else sees
 * the volumes held by the projects they belong to. Volunteers are
 * refused with 403. The open tasks are those the reader sees on the work
 * board (`visibleSql`), by the volume each keeps from its filing. A query
 * or a follow-up that keeps none is listed under the volume its record
 * has now (`readLoose`).
 *
 * HOW MUCH IS READ. The rows are read fifty at a time, by reference
 * code, starting from the modules' tables and never from all the
 * workspace's descriptions, and the stages (`readVolumeStages`) and the
 * tasks are read for those rows alone. So the number of statements does
 * not grow with the workspace. The filters are ones the database answers
 * without the stages, which is why there is none by stage.
 *
 * The text filter finds the text as it was typed, whichever way its
 * accents are encoded, and also with case and accents aside
 * (`foldedSql`).
 *
 * A task is linked only when its page opens for the reader
 * (`openableTasks`), and named without a link otherwise.
 *
 * @version v0.12.0
 */
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant, type User } from "../context";
import { projectMembers, projects, projectVolumes, tasks } from "../db/schema";
import { captureAccess } from "./capture/screens.server";
import { foldName } from "./fold-name";
import { heldSql } from "./held-descriptions.server";
import { canOpenPreservation } from "./preservation/access.server";
import { cardsForTasks, visibleSql, type CardScope } from "./tasks/board.server";
import type { TaskCardRow } from "./tasks/cards";
import { idsOf } from "./tasks/by-id";
import { FOLLOW_UP_KINDS, isFollowUpKind } from "./tasks/kinds/follow-up.server";
import { QUERY_TASK_KINDS } from "./tasks/kinds/query.server";
import { openableTasks, withoutRecord } from "./tasks/open.server";
import { OPEN_TASK_STATES } from "./tasks/types";
import { requireWorkSystem } from "./tenant";
import { canWorkInArea } from "./user-access.server";
import { BOARD_MODULES, type BoardFilter, type BoardModule, type BoardRow, type BoardWarning, type VolumeBoardPage } from "./volume-board";
import { readVolumeStages, type VolumeStages } from "./volume-stages.server";
import { isVolunteerOnly } from "./volunteer";
import { hereScope } from "./work-pages.server";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

/** Rows on one page. */
export const BOARD_PAGE = 50;
/** Open tasks listed on a row; the rest are counted. */
const ROW_TASKS = 40;
/** The longest text the filter takes, in characters. */
const MAX_TEXT = 200;

/** True on a description `d` with a volume held by a project that `project` accepts, on `pv`. */
const heldByProject = (tenantId: string, project: SQL) =>
  sql`EXISTS (SELECT 1 FROM volumes v JOIN project_volumes pv ON pv.volume_id = v.id AND pv.tenant_id = v.tenant_id WHERE v.tenant_id = ${tenantId} AND v.description_id = d.id AND ${project})`;

/** The accented letters of Latin-1, in both cases, under the letter each is folded to. */
const LETTERS = { a: "áàâãäåÁÀÂÃÄÅ", c: "çÇ", e: "éèêëÉÈÊË", i: "íìîïÍÌÎÏ", n: "ñÑ", o: "óòôõöÓÒÔÕÖ", u: "úùûüÚÙÛÜ", y: "ýÿÝ" } as const;
/** The combining marks of those letters and of the caron, for a title whose accents are characters of their own. */
const MARKS = [0x300, 0x301, 0x302, 0x303, 0x308, 0x30a, 0x327, 0x30c];
const FOLDS = [...Object.entries(LETTERS).flatMap(([to, from]) => [...from].map((c) => [`'${c}'`, to])), ...MARKS.map((m) => [`char(${m})`, ""])];
/** `column` in lower case without those accents, as `foldName` leaves the text looked for. Each fold nests one call deeper; the database takes no more than a hundred. */
const foldedSql = (column: string) => sql.raw(`lower(${FOLDS.reduce((inner, [from, to]) => `replace(${inner}, ${from}, '${to}')`, column)})`);
/** True when `column` holds the text as given, in either encoding of its accents, or with case and accents aside. */
function matches(column: string, text: string): SQL {
  const folded = foldName(text);
  const asGiven = [...new Set([text, text.normalize("NFC"), text.normalize("NFD")])].map((q) => sql`instr(${sql.raw(column)}, ${q}) > 0`);
  return sql`(${sql.join([...asGiven, ...(folded === "" ? [] : [sql`instr(${foldedSql(column)}, ${folded}) > 0`])], sql` OR `)})`;
}

function filterOf(url: URL): BoardFilter & { page: number } {
  const param = (key: string) => url.searchParams.get(key)?.trim() ?? "";
  const held = param("held");
  return {
    q: [...param("q")].slice(0, MAX_TEXT).join(""),
    project: param("project"),
    held: (BOARD_MODULES as readonly string[]).includes(held) ? (held as BoardModule) : "",
    tasks: param("tasks") === "1",
    page: Math.max(1, Number.parseInt(param("page"), 10) || 1),
  };
}

const openSql = inArray(tasks.state, [...OPEN_TASK_STATES]);

interface Found {
  id: string;
  title: string;
  code: string;
}

/** A query or a follow-up that was filed when its record had no volume. */
interface Loose {
  id: string;
  volume: string;
}

/**
 * The open tasks on a record that keep no volume and have one now, with
 * the volume: the record or its nearest ancestor a module holds
 * something for, as `volumeOf` finds it at filing. Those keep none when
 * no module held anything then, or when the reversal of an import
 * deleted the description that was their volume. Read each time, since
 * nothing says when a volume comes to be held. The unary `+` keeps
 * SQLite from the index of the subjects, which has every workspace's.
 */
async function readLoose(db: DrizzleD1Database<any>, scope: CardScope): Promise<Loose[]> {
  const visible = visibleSql(scope);
  if (!visible) return [];
  const { id: tenantId } = scope.workspaces[0];
  const kinds = sql.join([...QUERY_TASK_KINDS, ...FOLLOW_UP_KINDS].filter((k) => k.startsWith("records.")).map((k) => sql`${k}`), sql`, `);
  return db.all<Loose>(sql`
    WITH RECURSIVE loose(id, description_id) AS MATERIALIZED (
      SELECT tasks.id, tasks.subject_id FROM tasks
      WHERE ${tasks.tenantId} = ${tenantId} AND ${openSql} AND tasks.kind IN (${kinds}) AND +tasks.subject_type = 'description' AND tasks.volume_description_id IS NULL AND ${visible}
    ), up(task_id, id, parent_id, depth) AS (
      SELECT loose.id, d.id, d.parent_id, 0 FROM loose CROSS JOIN descriptions d ON d.id = loose.description_id WHERE +d.tenant_id = ${tenantId}
      UNION ALL
      SELECT up.task_id, d.id, d.parent_id, up.depth + 1 FROM up CROSS JOIN descriptions d ON d.id = up.parent_id WHERE +d.tenant_id = ${tenantId} AND up.depth < 30
    ), held(id) AS MATERIALIZED (${sql.join(BOARD_MODULES.map((m) => heldSql(m, tenantId, sql`SELECT DISTINCT id FROM up`)), sql` UNION `)})
    SELECT task_id AS id, id AS volume FROM (
      SELECT up.task_id, up.id, ROW_NUMBER() OVER (PARTITION BY up.task_id ORDER BY up.depth) AS place FROM up JOIN held ON held.id = up.id
    ) WHERE place = 1`);
}

/** The rows of the page asked for, or of the last page when there are fewer. */
async function readRows(db: DrizzleD1Database<any>, scope: CardScope, filter: BoardFilter, page: number, loose: readonly Loose[]): Promise<{ found: Found[]; total: number; page: number }> {
  const { id: tenantId, seesAll } = scope.workspaces[0];
  const visible = visibleSql(scope);
  const modules = filter.held === "" ? BOARD_MODULES : [filter.held];
  const where = sql.join(
    [
      sql`d.tenant_id = ${tenantId}`,
      ...(seesAll ? [] : [heldByProject(tenantId, sql`EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = pv.project_id AND pm.user_id = ${scope.userId})`)]),
      ...(filter.project === "" ? [] : [heldByProject(tenantId, sql`pv.project_id = ${filter.project}`)]),
      ...(filter.q === "" ? [] : [sql`(${matches("d.title", filter.q)} OR ${matches("d.reference_code", filter.q)})`]),
      ...(filter.tasks ? [sql`(d.id IN (${idsOf([...new Set(loose.map((l) => l.volume))])}) OR EXISTS (SELECT 1 FROM tasks WHERE tasks.volume_description_id = d.id AND ${tasks.tenantId} = ${tenantId} AND ${openSql} AND ${visible}))`] : []),
    ],
    sql` AND `,
  );
  // CROSS JOIN keeps the order: from what the modules hold to the descriptions, never through them all.
  const from = sql`WITH held(id) AS (${sql.join(modules.map((m) => heldSql(m, tenantId)), sql` UNION `)}) `;
  const counted = await db.all<{ n: number }>(sql`${from} SELECT COUNT(DISTINCT d.id) AS n FROM held CROSS JOIN descriptions d ON d.id = held.id WHERE ${where}`);
  const total = Number(counted[0]?.n ?? 0);
  const at = Math.min(page, Math.max(1, Math.ceil(total / BOARD_PAGE)));
  const found =
    total === 0
      ? []
      : await db.all<Found>(sql`${from} SELECT DISTINCT d.id AS id, d.title AS title, d.reference_code AS code FROM held CROSS JOIN descriptions d ON d.id = held.id WHERE ${where} ORDER BY d.reference_code, d.id LIMIT ${BOARD_PAGE} OFFSET ${(at - 1) * BOARD_PAGE}`);
  return { found, total, page: at };
}

/** The first open tasks the reader sees on each description, oldest first, and how many each has. */
async function readTasks(db: DrizzleD1Database<any>, scope: CardScope, descriptionIds: string[], now: number, loose: readonly Loose[]): Promise<Map<string, { cards: TaskCardRow[]; total: number }>> {
  const out = new Map<string, { cards: TaskCardRow[]; total: number }>();
  const visible = visibleSql(scope);
  if (!visible || descriptionIds.length === 0) return out;
  const { id: tenantId } = scope.workspaces[0];
  const rows = await db.all<{ id: string; descriptionId: string; total: number }>(sql`
    WITH open(id, description_id, created_at) AS (
      SELECT tasks.id, tasks.volume_description_id, tasks.created_at FROM tasks
      WHERE tasks.volume_description_id IN (${idsOf(descriptionIds)}) AND ${tasks.tenantId} = ${tenantId} AND ${openSql} AND ${visible}
      UNION ALL
      SELECT tasks.id, json_extract(l.value, '$.volume'), tasks.created_at FROM json_each(${JSON.stringify(loose.filter((l) => descriptionIds.includes(l.volume)))}) l
      CROSS JOIN tasks ON tasks.id = json_extract(l.value, '$.id')
    )
    SELECT id, description_id AS descriptionId, total FROM (
      SELECT id, description_id,
        ROW_NUMBER() OVER (PARTITION BY description_id ORDER BY created_at, id) AS place,
        COUNT(*) OVER (PARTITION BY description_id) AS total
      FROM open
    ) WHERE place <= ${ROW_TASKS} ORDER BY place`);
  const cards = new Map((await cardsForTasks(db, scope, rows.map((r) => ({ id: r.id, tenantId })), { now })).map((c) => [c.task.id, c]));
  for (const r of rows) {
    const entry = out.get(r.descriptionId) ?? { cards: [], total: Number(r.total) };
    const card = cards.get(r.id);
    if (card) entry.cards.push(card);
    out.set(r.descriptionId, entry);
  }
  return out;
}

/** Which screens the reader may open from a row. */
interface Opens {
  records: boolean;
  capture: boolean;
  preservation: boolean;
  publish: boolean;
  /** Every project's volumes, or those of the projects they belong to. */
  everyProject: boolean;
  projects: ReadonlySet<string>;
}

async function readOpens(db: DrizzleD1Database<any>, request: Request, context: Ctx, tenant: Tenant, user: User): Promise<Opens> {
  const site = { request, context };
  const capture = tenant.digitizationEnabled && (await captureAccess(db, tenant, user, site)).worker;
  const preservation = (await canOpenPreservation(db, user, tenant, site)) !== null;
  const member = await db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(eq(projects.tenantId, tenant.id), eq(projectMembers.userId, user.id)))
    .all();
  return {
    records: canWorkInArea(user, "records"),
    capture,
    preservation,
    publish: tenant.publishPipelineEnabled && user.isSuperAdmin,
    everyProject: user.isAdmin,
    projects: new Set(member.map((m) => m.id)),
  };
}

function rowOf(d: Found, stages: VolumeStages, open: { cards: TaskCardRow[]; total: number } | undefined, opens: Opens, projectId: string): BoardRow {
  const { capture, pipeline, preservation, cataloguing } = stages;
  const warn = (marks: Partial<Record<BoardWarning, boolean>>) => (Object.keys(marks) as BoardWarning[]).filter((k) => marks[k]);
  // A volume the scanner handed over is on the capture screens, where its processing is followed too.
  const captureHref = opens.capture && capture.screenState !== null ? `/admin/capture/volumes?state=${capture.screenState}` : null;
  const through = cataloguing.projectIds.filter((p) => opens.everyProject || opens.projects.has(p));
  const project = through.includes(projectId) ? projectId : through[0];
  const cards = open?.cards ?? [];
  return {
    id: d.id,
    title: d.title,
    code: d.code,
    href: opens.records ? `/admin/descriptions/${d.id}` : null,
    cells: {
      capture: { stage: capture.stage, warnings: warn({ failing: capture.failing }), href: captureHref },
      processing: { stage: pipeline.stage, warnings: warn({ failing: pipeline.failing, restricted: pipeline.restricted }), href: pipeline.stage === "none" ? null : captureHref },
      preservation: {
        stage: preservation.stage,
        warnings: warn({ failing: preservation.failing, overdue: preservation.overdue }),
        href: opens.preservation && preservation.objectId !== null ? `/admin/preservation/objects/${preservation.objectId}` : null,
      },
      cataloguing: { stage: cataloguing.stage, warnings: [], href: cataloguing.volumeId !== null && project !== undefined ? `/projects/${project}/volumes/${cataloguing.volumeId}` : null },
      export: { stage: stages.export.stage, warnings: warn({ changed: stages.export.changedSinceExport }), href: opens.publish ? "/admin/publish" : null },
    },
    tasks: cards,
    moreTasks: (open?.total ?? 0) - cards.length,
  };
}

async function readBoard(request: Request, context: Ctx, fixedProject: string | null): Promise<{ db: DrizzleD1Database<any>; scope: CardScope; tenant: Tenant; board: VolumeBoardPage }> {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  if (isVolunteerOnly(user)) throw new Response("Forbidden", { status: 403 });
  const db = drizzle(context.cloudflare.env.DB);
  const scope = hereScope(request, tenant, user.id, user.isAdmin || user.isSuperAdmin || user.isCollabAdmin);
  const { page: asked, ...given } = filterOf(new URL(request.url));
  const filter = fixedProject === null ? given : { ...given, project: fixedProject };
  const now = Date.now();
  const loose = await readLoose(db, scope);
  const { found, total, page } = await readRows(db, scope, filter, asked, loose);
  const ids = found.map((d) => d.id);
  const stages = await readVolumeStages(db, tenant.id, ids, now);
  const open = await readTasks(db, scope, ids, now, loose);
  const openable = await openableTasks(db, context, [...open.values()].flatMap((o) => o.cards));
  for (const o of open.values()) o.cards = o.cards.map((c) => (openable.has(c.task.id) ? c : isFollowUpKind(c.task.kind) ? withoutRecord(c) : { ...c, href: null }));
  const opens = await readOpens(db, request, context, tenant, user);
  const rows = found.flatMap((d) => {
    const s = stages.get(d.id);
    return s ? [rowOf(d, s, open.get(d.id), opens, filter.project)] : [];
  });
  return { db, scope, tenant, board: { rows, total, page, pageSize: BOARD_PAGE, filter } };
}

/** The volume board of the request workspace, with the projects its filter offers. */
export async function loadVolumeBoard(request: Request, context: Ctx) {
  const { db, scope, tenant, board } = await readBoard(request, context, null);
  const offered = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(
      and(
        eq(projects.tenantId, tenant.id),
        sql`EXISTS (SELECT 1 FROM project_volumes pv WHERE pv.tenant_id = ${tenant.id} AND pv.project_id = ${projects.id})`,
        scope.workspaces[0].seesAll ? undefined : sql`EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ${projects.id} AND pm.user_id = ${scope.userId})`,
      ),
    )
    .orderBy(asc(projects.name))
    .all();
  return { board, projects: offered };
}

/** The same table for one project's volumes. The caller has checked that the reader may open the project. */
export async function loadProjectBoard(request: Request, context: Ctx, projectId: string) {
  const { db, tenant, board } = await readBoard(request, context, projectId);
  const loose = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(projectVolumes)
    .where(
      and(
        eq(projectVolumes.tenantId, tenant.id),
        eq(projectVolumes.projectId, projectId),
        sql`EXISTS (SELECT 1 FROM volumes v WHERE v.id = ${projectVolumes.volumeId} AND v.tenant_id = ${tenant.id} AND v.description_id IS NULL)`,
      ),
    )
    .get();
  return { board, unlinked: Number(loose?.n ?? 0) };
}

// @version v0.12.0
