/**
 * Task kinds — the page check of a processed volume
 *
 * This module deals with the capture module's second kind of task:
 * looking at the pages a run made of a captured volume, beside the
 * original capture, before the volume is published
 * (`capture.page-check`). The subject is one check
 * (`pipeline_page_checks`), which belongs to one run, so a volume
 * processed again has a check, and a task, of its own.
 * `../../pipeline/page-check.server.ts` opens the checks, files their
 * tasks in the workspace's standing capture project and finishes them.
 *
 * The work lives in the check's answers, so review comes after the work
 * (`review: "after"`): finishing moves the volume on whoever reviews the
 * task later. For that reason a finished check cannot be sent back
 * (`onSendBack` refuses). Finishing needs the version of the answers the
 * person saw and their confirmation, which the envelope does not carry,
 * so the contract registered here answers that nothing is done, and
 * `finishCheck` submits with a copy of it that knows both.
 *
 * Checks are for staff, not volunteers. A release back to the backlog
 * carries a note. The task covers the check and its volume with `work`
 * access. The card's label is the volume's title, else its reference
 * code; its link is the volume's viewer, showing its processed pages.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { TaskHookRefusal, type SubjectFacts, type SubjectLabel, type TaskKindContract } from "../contract";
import { PAGE_CHECK_KIND } from "../types";

export { PAGE_CHECK_KIND };

const READ_CHUNK = 90;

/** The subject type, and the covered record type, of a check. */
export const PAGE_CHECK_SUBJECT = "page_check";
export const PAGE_CHECK_RECORD = "page-check";
const PIPELINE_VOLUME_RECORD = "pipeline-volume";

/** The viewer of a pipeline volume, showing the check of its processed pages. */
export const pageCheckPath = (volumeId: string, checkId: string) => `/admin/capture/qc/${encodeURIComponent(volumeId)}?view=check&check=${encodeURIComponent(checkId)}`;

interface CheckFacts {
  id: string;
  volume_id: string;
  description_id: string | null;
  reference_code: string;
  title: string | null;
}

async function readChecks(db: DrizzleD1Database<any>, tenantId: string, ids: readonly string[]): Promise<CheckFacts[]> {
  const out: CheckFacts[] = [];
  const all = [...new Set(ids)];
  for (let i = 0; i < all.length; i += READ_CHUNK) {
    const part = JSON.stringify(all.slice(i, i + READ_CHUNK));
    out.push(
      ...(await db.all<CheckFacts>(sql`SELECT c.id, v.id AS volume_id, v.description_id, v.reference_code, ds.title
        FROM pipeline_page_checks c
        JOIN pipeline_volumes v ON v.tenant_id = c.tenant_id AND v.id = c.pipeline_volume_id
        LEFT JOIN descriptions ds ON ds.tenant_id = c.tenant_id AND ds.id = v.description_id
        WHERE c.tenant_id = ${tenantId} AND c.origin = 'run' AND c.id IN (SELECT value FROM json_each(${part}))`)),
    );
  }
  return out;
}

const labelOf = (c: CheckFacts) => c.title?.trim() || c.reference_code;

export const pageCheckKind: TaskKindContract<null> = {
  kind: PAGE_CHECK_KIND,
  labelKey: "work:kind.capture.page-check",
  module: "capture",
  requires: ["digitization"],
  subjectTypes: [PAGE_CHECK_SUBJECT],
  review: "after",
  oneOpenPerSubject: true,
  volunteers: false,
  releaseNote: "required",
  result: null,

  mayReviewKind(actor) {
    return actor.areaAdmin.has("capture");
  },

  async readSubject(db, tenant, ref) {
    return (await pageCheckKind.readSubjects!(db, tenant, [ref])).get(ref.id) ?? null;
  },

  async readSubjects(db, tenant, refs) {
    const out = new Map<string, SubjectFacts>();
    for (const c of await readChecks(db, tenant.id, refs.map((r) => r.id))) {
      out.set(c.id, {
        ref: { type: PAGE_CHECK_SUBJECT, id: c.id },
        scope: "workspace",
        volumeDescriptionId: c.description_id,
        records: [
          { type: PAGE_CHECK_RECORD, id: c.id, access: "work" },
          { type: PIPELINE_VOLUME_RECORD, id: c.volume_id, access: "work" },
        ],
        label: labelOf(c),
      });
    }
    return out;
  },

  startableSql(tenantId, ref) {
    return sql`EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = ${tenantId} AND c.id = ${ref.id}
      AND c.origin = 'run' AND c.finished_at IS NULL AND c.superseded_at IS NULL)`;
  },

  async isDone() {
    return false;
  },

  async onApply() {
    return [];
  },

  async onSendBack() {
    throw new TaskHookRefusal("already_ruled");
  },

  async labelSubjects(db, tenantId, ids) {
    const out = new Map<string, SubjectLabel>();
    for (const c of await readChecks(db, tenantId, ids)) {
      out.set(c.id, { label: labelOf(c), code: c.reference_code, href: pageCheckPath(c.volume_id, c.id) });
    }
    return out;
  },

  card(facts) {
    const volume = facts.records.find((r) => r.type === PIPELINE_VOLUME_RECORD);
    return { titleKey: "work:kind.capture.page-check", params: { label: facts.label }, href: volume ? pageCheckPath(volume.id, facts.ref.id) : "/admin/capture/volumes" };
  },
};

// @version v0.12.0
