/**
 * Scripts — links between related descriptions in the command line's descriptions
 *
 * This module deals with the two operations of the descriptions change
 * file (`./change-file.ts`) that add and drop a link between two related
 * descriptions of the tenant (`description_links`, migration 0157):
 *
 *   add-description-link   `reference_code` and `related_code`, the two
 *                          descriptions to relate;
 *   drop-description-link  the same columns, the link to drop.
 *
 * A link holds both ways and is stored once, the lower id first, so the
 * row may name the pair in either order. Its changelog row (`link` or
 * `unlink`) is written against the description of `reference_code`,
 * with the pair row as its content, as the description editor writes it
 * (`composeStoredDescriptionLinkJournal`), under an id made from the
 * tenant, the file's name and the pair (`descriptionLinkJournalId`); an
 * added link's own id is made the same way (`descriptionLinkId`). No
 * link moves either description's version.
 *
 * ## Reads
 *
 * `readLinkState` reads, for the link rows of the file: the descriptions
 * of the tenant holding the codes they name, the pairs stored between
 * those descriptions, and this file's changelog rows for the pairs.
 *
 * ## The plan
 *
 * `planLinks` refuses a row that fills another operation's columns,
 * leaves either code blank, names the same code twice, names a code no
 * description of the tenant holds, names a description the file creates
 * or deletes, or names a pair another row of the file names. Otherwise:
 *
 *   - an add of a pair not stored is `link`; of a pair stored,
 *     `already linked`;
 *   - a drop of a pair stored is `unlink`; of a pair not stored,
 *     `already unlinked`.
 *
 * A row is done by this file (`byThisFile`) when this file's changelog
 * row for the pair is there; only those count as done for the rerun
 * contract of `./plan.ts`, so a file naming a pair someone linked by
 * hand is not taken for a file applied before. A row whose changelog row
 * is there while the pair is not as it left it was applied before and
 * has changed since: refused.
 *
 * ## The statements
 *
 * `buildLinkStatements` opens with guards that every pair a row found
 * already linked is still stored as read and every pair a row found
 * already unlinked is still absent, so a file whose other rows write
 * never lands without them; that every description any link row names,
 * those rows included, still holds its code in the tenant under the id
 * read, that each pair to
 * add is still absent and each pair to drop still stored as read, and
 * that none of the changelog rows is there yet. Then, for an add, the
 * INSERT and its `link` row read from the stored pair; for a drop, the
 * `unlink` row read from the stored pair and the DELETE. It closes with
 * guards that the added pairs are stored, the dropped ones gone and every
 * changelog row there.
 *
 * @version v0.12.0
 */

import { and, eq } from "drizzle-orm";
import { descriptionLinks, type ChangelogActedAs } from "../../../app/db/schema";
import { orderPair } from "../../../app/lib/description-links.server";
import { composeStoredDescriptionLinkJournal } from "../../../app/lib/stewardship.server";
import { newRecordId, type RowReader } from "../authority-links";
import { chunks, composer, guard, idList, matchingGuards, render } from "../authority-merges";
import { escapeSql } from "../sql";
import { appendAll } from "../arrays";
import { changedSince, foreignColumns, opOf, REVIEWER_COLUMNS, type DescriptionChangeRow, type Op } from "./change-file";
import type { RowPlan } from "./plan";

export const LINK_OPS: readonly Op[] = ["add-description-link", "drop-description-link"];

/** The namespaces of the ids of a link a file adds and of the changelog row a file writes for a pair. */
export const LINK_ID_NAMESPACE = "description-link-record";
export const LINK_JOURNAL_ID_NAMESPACE = "description-link-journal";

const pairKey = (a: string, b: string) => `${a}|${b}`;

/** The id of the link a file adds between two descriptions, by their ids in the stored order. */
export function descriptionLinkId(tenantId: string, file: string, a: string, b: string): Promise<string> {
  return newRecordId("", tenantId, file, pairKey(a, b), LINK_ID_NAMESPACE);
}

/** The id of the changelog row a file writes for a pair, by the ids in the stored order. */
export function descriptionLinkJournalId(tenantId: string, file: string, a: string, b: string): Promise<string> {
  return newRecordId("", tenantId, file, pairKey(a, b), LINK_JOURNAL_ID_NAMESPACE);
}

export const isLinkRow = (r: DescriptionChangeRow) => LINK_OPS.includes(opOf(r.cells) as Op);

/** A pair as stored. */
export interface StoredPair {
  id: string;
  tenant_id: string;
  description_a_id: string;
  description_b_id: string;
  created_by: string | null;
  created_at: number;
}

export interface LinkState {
  /** The codes the link rows name, to the id of the tenant's description holding each. */
  codeIds: Map<string, string>;
  /** The pairs stored between those descriptions, by `a|b`. */
  pairs: Map<string, StoredPair>;
  /** For each pair the rows could name: the added link's id and this file's changelog row's id. */
  ids: Map<string, { linkId: string; journalId: string }>;
  /** Of those changelog rows, the ones the changelog holds. */
  journalFound: Set<string>;
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

async function readIn(rows: RowReader, values: string[], query: (part: string) => string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const part of chunks([...new Set(values)].filter(Boolean), 100)) if (part.length > 0) appendAll(out, await rows(query(idList(part))));
  return out;
}

/** What the link rows need: the descriptions they name, the pairs stored and this file's changelog rows. */
export async function readLinkState(rows: RowReader, input: { file: string; rows: DescriptionChangeRow[] }, tenantId: string): Promise<LinkState> {
  const T = escapeSql(tenantId);
  const linkRows = input.rows.filter(isLinkRow);
  const codeIds = new Map<string, string>();
  for (const r of await readIn(rows, linkRows.flatMap((x) => [x.cells.reference_code, x.cells.related_code]), (p) =>
    `SELECT id, reference_code FROM descriptions WHERE tenant_id = ${T} AND reference_code IN (${p})`,
  )) {
    codeIds.set(text(r.reference_code), text(r.id));
  }
  const ids = new Set(codeIds.values());
  const pairs = new Map<string, StoredPair>();
  for (const r of await readIn(rows, [...ids], (p) =>
    `SELECT id, tenant_id, description_a_id, description_b_id, created_by, created_at FROM description_links WHERE tenant_id = ${T} AND description_a_id IN (${p})`,
  )) {
    if (!ids.has(text(r.description_b_id))) continue;
    pairs.set(pairKey(text(r.description_a_id), text(r.description_b_id)), {
      id: text(r.id), tenant_id: text(r.tenant_id), description_a_id: text(r.description_a_id), description_b_id: text(r.description_b_id),
      created_by: r.created_by === null || r.created_by === undefined ? null : text(r.created_by), created_at: Number(r.created_at),
    });
  }
  const pairIds = new Map<string, { linkId: string; journalId: string }>();
  for (const x of linkRows) {
    const from = codeIds.get(x.cells.reference_code);
    const to = codeIds.get(x.cells.related_code);
    if (!from || !to || from === to) continue;
    const [a, b] = orderPair(from, to);
    const key = pairKey(a, b);
    if (pairIds.has(key)) continue;
    pairIds.set(key, { linkId: await descriptionLinkId(tenantId, input.file, a, b), journalId: await descriptionLinkJournalId(tenantId, input.file, a, b) });
  }
  const journalFound = new Set<string>();
  for (const r of await readIn(rows, [...pairIds.values()].map((v) => v.journalId), (p) => `SELECT id FROM changelog WHERE id IN (${p})`)) {
    journalFound.add(text(r.id));
  }
  return { codeIds, pairs, ids: pairIds, journalFound };
}

/** A link row, once planned. */
export interface LinkRowPlan {
  op: "add-description-link" | "drop-description-link";
  /** The description of `reference_code`, which the changelog row is against, and the other. */
  fromId: string;
  fromCode: string;
  toId: string;
  toCode: string;
  /** The pair's ids in the stored order. */
  a: string;
  b: string;
  linkId: string;
  journalId: string;
  /** The pair as stored, for a drop of a stored pair. */
  stored: StoredPair | null;
  /** Whether this file's changelog row for the pair is there. */
  byThisFile: boolean;
}

/**
 * Plans the link rows (module header). `created` and `deleted` give the
 * line of the row that creates or deletes each code of the file.
 */
export function planLinks(
  plans: RowPlan[],
  links: LinkState | null,
  scope: { tenantSlug: string; created: Map<string, number>; deleted: Map<string, number> },
  refuse: (r: DescriptionChangeRow, reason: string) => void,
): void {
  const no = (p: RowPlan, reason: string) => {
    refuse(p.row, reason);
    p.status = "refused";
  };
  const named = new Map<string, number>();
  for (const p of plans) {
    if (!isLinkRow(p.row)) continue;
    const c = p.row.cells;
    const op = opOf(c) as LinkRowPlan["op"];
    const given = foreignColumns(op).filter((col) => c[col] !== "");
    if (given.length > 0) { no(p, `a ${op} row fills only its own columns; this one gives ${given.join(", ")}`); continue; }
    if (!c.reference_code) { no(p, "reference_code is blank"); continue; }
    if (!c.related_code) { no(p, "related_code is blank"); continue; }
    if (Object.entries(c).some(([k, v]) => !(REVIEWER_COLUMNS as readonly string[]).includes(k) && /[�\u0000]/.test(v))) {
      no(p, "a value holds U+FFFD (the replacement character) or NUL, the trace of a file read in the wrong encoding");
      continue;
    }
    if (c.reference_code === c.related_code) { no(p, `${c.reference_code} is named as its own related description`); continue; }
    const missing = [c.reference_code, c.related_code].find((code) => !links?.codeIds.has(code));
    const created = [c.reference_code, c.related_code].find((code) => scope.created.has(code));
    if (created) { no(p, `${created} is created by line ${scope.created.get(created)}; link it in another file`); continue; }
    if (missing) { no(p, `no description of ${scope.tenantSlug} has the reference code ${missing}`); continue; }
    const deleted = [c.reference_code, c.related_code].find((code) => scope.deleted.has(code));
    if (deleted) { no(p, `${deleted} is deleted by line ${scope.deleted.get(deleted)}`); continue; }
    const fromId = links!.codeIds.get(c.reference_code)!;
    const toId = links!.codeIds.get(c.related_code)!;
    const [a, b] = orderPair(fromId, toId);
    const key = pairKey(a, b);
    const twice = named.get(key);
    if (twice) { no(p, `the pair ${c.reference_code} and ${c.related_code} is named again (line ${twice})`); continue; }
    named.set(key, p.row.line);
    const { linkId, journalId } = links!.ids.get(key)!;
    const stored = links!.pairs.get(key) ?? null;
    const byThisFile = links!.journalFound.has(journalId);
    p.descriptionLink = { op, fromId, fromCode: c.reference_code, toId, toCode: c.related_code, a, b, linkId, journalId, stored, byThisFile };
    if (op === "add-description-link") {
      if (stored) { p.status = "already linked"; continue; }
      if (byThisFile) { no(p, changedSince(p.row, `this file's changelog row for the pair is written, and the pair is not stored`)); continue; }
      p.status = "link";
    } else {
      if (!stored) { p.status = "already unlinked"; continue; }
      if (byThisFile) { no(p, changedSince(p.row, `this file's changelog row for the pair is written, and the pair is stored`)); continue; }
      p.status = "unlink";
    }
  }
}

/** Whether a row counts as done for the rerun contract: a link row only when this file's changelog row is there. */
export const doneByThisFile = (p: RowPlan) => !p.descriptionLink || p.descriptionLink.byThisFile;

export const LINK_GUARD_MESSAGES = {
  named: "a description a link row names has changed its reference code since it was read",
  absent: "a pair the file links is already stored",
  stored: "a pair the file unlinks has changed since it was read",
  journal: "a changelog row the file writes for a pair is already there",
  stillLinked: "a pair the file found already linked has changed since it was read",
  stillUnlinked: "a pair the file found already unlinked has been linked since it was read",
} as const;

/** The guards and writes of the link rows that write. */
export function buildLinkStatements(
  plans: RowPlan[],
  opts: { userId: string; now: number; tenantId: string; actedAs?: ChangelogActedAs | null },
): { before: string[]; writes: string[]; after: string[] } {
  const db = composer();
  const T = escapeSql(opts.tenantId);
  const adds = plans.filter((p) => p.status === "link").map((p) => ({ p, l: p.descriptionLink! }));
  const drops = plans.filter((p) => p.status === "unlink").map((p) => ({ p, l: p.descriptionLink! }));
  const before: string[] = [];
  const writes: string[] = [];
  const after: string[] = [];
  const all = [...adds, ...drops];
  const STORED = ["id", "tenant_id", "description_a_id", "description_b_id", "created_by", "created_at"] as const;
  // The rows already satisfied hold only while their pairs stay as read:
  // a pair already linked is still stored, a pair already unlinked still
  // absent, or the file would land without them.
  const linked = plans.filter((p) => p.status === "already linked").map((p) => p.descriptionLink!);
  const unlinked = plans.filter((p) => p.status === "already unlinked").map((p) => p.descriptionLink!);
  appendAll(before, matchingGuards("description_links", STORED, linked.map((l) => STORED.map((c) => l.stored![c])), LINK_GUARD_MESSAGES.stillLinked));
  for (const part of chunks(unlinked, 100)) {
    before.push(guard(
      `NOT EXISTS (SELECT 1 FROM description_links t JOIN (VALUES ${part.map((l) => `(${escapeSql(l.a)}, ${escapeSql(l.b)})`).join(", ")}) v ` +
        `ON t.description_a_id = v.column1 AND t.description_b_id = v.column2)`,
      LINK_GUARD_MESSAGES.stillUnlinked,
    ));
  }
  // Every description a row names, the already-satisfied rows' included,
  // still holds its code in the tenant: a row's pair holds only between
  // the descriptions it was read for.
  const named = new Map<string, string>();
  for (const l of [...all.map(({ l }) => l), ...linked, ...unlinked]) {
    named.set(l.fromId, l.fromCode);
    named.set(l.toId, l.toCode);
  }
  appendAll(before, matchingGuards("descriptions", ["id", "tenant_id", "reference_code"], [...named].map(([id, code]) => [id, opts.tenantId, code]), LINK_GUARD_MESSAGES.named));
  if (all.length === 0) return { before, writes, after };
  for (const part of chunks(adds, 100)) {
    before.push(guard(
      // A VALUES table joined on the pair keeps the expression depth flat, within D1's limit of 100.
      `NOT EXISTS (SELECT 1 FROM description_links t JOIN (VALUES ${part.map(({ l }) => `(${escapeSql(l.a)}, ${escapeSql(l.b)})`).join(", ")}) v ` +
        `ON t.description_a_id = v.column1 AND t.description_b_id = v.column2)` +
        ` AND NOT EXISTS (SELECT 1 FROM description_links WHERE id IN (${idList(part.map(({ l }) => l.linkId))}))`,
      LINK_GUARD_MESSAGES.absent,
    ));
  }
  appendAll(before, matchingGuards("description_links", STORED, drops.map(({ l }) => STORED.map((c) => l.stored![c])), LINK_GUARD_MESSAGES.stored));
  const journalIds = all.map(({ l }) => l.journalId);
  for (const ids of chunks(journalIds, 200)) {
    before.push(guard(`NOT EXISTS (SELECT 1 FROM changelog WHERE id IN (${idList(ids)}))`, LINK_GUARD_MESSAGES.journal));
  }

  const journal = (p: RowPlan) => ({ userId: opts.userId, now: opts.now, actedAs: opts.actedAs ?? null, note: p.row.cells.changelog_note || null });
  // The composer returns a batch item; it is an insert builder, which renders.
  const asRendered = (item: unknown) => render(item as Parameters<typeof render>[0]);
  for (const { p, l } of adds) {
    writes.push(render(db.insert(descriptionLinks).values({
      id: l.linkId, tenantId: opts.tenantId, descriptionAId: l.a, descriptionBId: l.b, createdBy: opts.userId, createdAt: opts.now,
    })));
    writes.push(asRendered(composeStoredDescriptionLinkJournal(db, {
      ...journal(p), where: eq(descriptionLinks.id, l.linkId), recordId: l.fromId, kind: "link", id: l.journalId,
    })));
  }
  for (const { p, l } of drops) {
    const here = and(eq(descriptionLinks.id, l.stored!.id), eq(descriptionLinks.tenantId, opts.tenantId))!;
    writes.push(asRendered(composeStoredDescriptionLinkJournal(db, { ...journal(p), where: here, recordId: l.fromId, kind: "unlink", id: l.journalId })));
    writes.push(render(db.delete(descriptionLinks).where(here)));
  }

  for (const part of chunks(adds, 100)) {
    after.push(guard(`(SELECT count(*) FROM description_links WHERE tenant_id = ${T} AND id IN (${idList(part.map(({ l }) => l.linkId))})) = ${part.length}`, "a pair the file links is not stored"));
  }
  for (const part of chunks(drops, 100)) {
    after.push(guard(`NOT EXISTS (SELECT 1 FROM description_links WHERE id IN (${idList(part.map(({ l }) => l.stored!.id))}))`, "a pair the file unlinks is still stored"));
  }
  for (const ids of chunks(journalIds, 200)) {
    after.push(guard(`(SELECT count(*) FROM changelog WHERE id IN (${idList(ids)})) = ${ids.length}`, "a changelog row the file writes for a pair is not there"));
  }
  return { before, writes, after };
}

// @version v0.12.0
