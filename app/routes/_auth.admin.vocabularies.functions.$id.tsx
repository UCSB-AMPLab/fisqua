/**
 * Vocabularies — Function Detail
 *
 * This page is the detail view for one function-style vocabulary term: label in every
 * active locale, linked descriptions, current status, and the full
 * audit trail. Mutations route through the shared admin dialogs
 * (merge, split, link-description) so each workflow stays consistent
 * with the rest of the vocabularies hub.
 *
 * Authority scope is the federation (migrations 0045-0048). Every
 * read/update/delete of `entities` (linked-entity reads,
 * primaryFunction reassignment, count subqueries) and every vocabulary
 * term read/mutation (save/merge/split/deprecate) is filtered by
 * `tenant.federationId`. Migration 0067 narrowed that scope one level:
 * the filter is now `authorityScope(...)`, the federation plus the
 * ownership arm (shared records, or this tenant's own), spelt out at
 * each query site. Nothing changes while every record is shared. The
 * stored entity counts a merge or split writes are the exception: both
 * terms are recounted in its batch over every entity of the federation
 * naming them (`composeTermCounts`), while the page's own count shows
 * the entities this workspace sees.
 *
 * Save feedback runs through the shared `SaveFeedbackBanner` /
 * `SaveButton` pair. The page previously confirmed a save by echoing
 * the button's own label followed by a check mark ("Save term ✓"),
 * which reads as a restated control rather than as an outcome, and
 * carried no live region for screen readers. This page discriminates
 * its forms on `intent` rather than `_action`, hence the field
 * override on `isPendingSubmission`.
 *
 * A merge or split of a function term moves the entities it reassigns
 * to their new term in one statement, and each takes a version in
 * milliseconds strictly past the one it holds when the statement writes
 * it (`nextVersionSql`), so an entity editor form that read it before
 * fails its version check. It moves the entities of the form that name
 * the term when it reads them, and its batch opens with the guard that
 * each still holds the version read and the term
 * (`entitiesOnTermAsReadGuards`): an edit that lands between the read and
 * the batch fails it whole, and the merge or split answers `conflict`.
 * A save that changes the term's canonical
 * name moves, the same way and in the same batch, the version of every
 * entity whose primary function is the term, since each publishes that
 * name.
 *
 * A merge takes two distinct terms, neither merged nor deprecated, and
 * answers `conflict` otherwise; its batch opens, whether or not it moves
 * any entity, with a guard that both terms still hold the state read, so
 * a merge or ruling on either term that lands first fails it whole
 * (`vocabulary-merge.server.ts`, shared with the review's merge). An
 * identical, missing or foreign term answers `conflict` through the
 * same check. The merge dialog carries the source's status as the page
 * showed it and the target's as its search result showed it; either
 * changed since answers `conflict` before the batch, and the guard
 * holds both as shown. The target must be approved, so a merge never
 * leaves a proposed survivor.
 *
 * The dialogs show the term's full number of entities. "Select all"
 * chooses every entity on the term, loaded on the page or not; a row
 * unticked after it is excluded, and ticking it again takes it back. It
 * is submitted as `selectAll` with the number the dialog showed and the
 * excluded ids (`parseSelection`); the merge or split then moves every
 * entity on the term but the excluded ones in one set-based statement,
 * with the exclusions as one JSON parameter, behind a guard that their
 * number is still the one shown and every excluded entity is still on
 * the term (`composeAllOnTermGuard`). An exclusion list longer than
 * `MAX_EXCLUDED_BYTES` is refused as malformed. A split moves at least one entity: an empty
 * selection answers `selection_required` and makes no term.
 *
 * The save carries the fields its form edits as the form loaded them
 * (`editableSnapshot`). A save of a term merged since, or with any of
 * those fields written since, answers `conflict`, and its batch opens
 * with a guard that compares each of them with the stored row, so a
 * rename in the same second as the load still refuses it; a recount,
 * which writes none of them, refuses nothing. The deprecation and the
 * split carry the status the page showed. A deprecation runs only while
 * the term is unmerged, not yet deprecated, and in the status shown. A
 * split runs only from such a term, and only while every entity it was
 * confirmed for is still on it; its batch opens with both checks, and
 * a refusal writes nothing, no new term included. The deprecation
 * submits as a route form, so its result, failure included, reaches the
 * page's banner as a save's does.
 *
 * The edit form is keyed to the term and a digest of the fields it
 * edits as loaded (`editFormKey`), so loader data for another term, or
 * for this one with an edited field written since, remounts it with the
 * values read and the snapshot of them, while a recount or an answer
 * such as `invalid_input` leaves the person's draft as it is. The merge
 * and split dialogs close when the page moves to another term, and
 * their confirmations stay disabled from submission until the
 * navigation ends. A conflict on a term merged since sends the person
 * to the survivor's page with `?conflict=1`; the page shows it on its
 * banner for the literal 1 only, takes it out of the address without a
 * new history entry, and ties it to that visit's location key, so it is
 * not shown again on returning through the history. Every form submits
 * to the term's clean address. Every redirect from a merged term to its
 * survivor replaces the merged term's entry in the history, so Back
 * does not keep returning to an address that sends the person forward.
 *
 * Every update this page makes for a person stamps `updatedBy` with that
 * person (migration 0137); the stamp is attribution, not content, and is
 * left out of the journal diff.
 *
 * Each entity a merge or split remaps gets an `update` row of the
 * stewardship journal, its `primaryFunctionId` from the old term to the
 * new, in the batch of the remap and under the remap's own condition
 * (`composeEntityFunctionRemap`).
 *
 * @version v0.12.0
 */

import { useState, useEffect, useMemo, useRef } from "react";
import { Form, Link, redirect, replace, useLocation, useNavigation, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { FUNCTION_CATEGORIES } from "~/lib/validation/enums";
import { CollapsibleSection } from "~/components/admin/collapsible-section";
import { VocabularyStatusBadge } from "~/components/admin/vocabulary-status-badge";
import { MergeDialog } from "~/components/admin/merge-dialog";
import { SplitDialog } from "~/components/admin/split-dialog";
import {
  SaveButton,
  SaveFeedbackBanner,
  isPendingSubmission,
} from "~/components/admin/save-feedback";
import type { Route } from "./+types/_auth.admin.vocabularies.functions.$id";
import { pageMeta, heading } from "../lib/page-title";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface VocabTerm {
  id: string;
  canonical: string;
  category: string | null;
  status: string;
  entityCount: number;
  notes: string | null;
  mergedInto: string | null;
  proposedBy: string | null;
  updatedAt: number;
}

/** The search parameter that carries a conflict across the redirect to a merged term's survivor. */
export const CONFLICT_PARAM = "conflict";

/**
 * The fields the edit form edits, as loaded: the snapshot the form
 * carries (`asRead`), which the save compares with the stored row.
 */
export function editableSnapshot(term: Pick<VocabTerm, "canonical" | "category" | "status" | "notes">): string {
  return JSON.stringify({ canonical: term.canonical, category: term.category ?? null, status: term.status, notes: term.notes ?? null });
}

/**
 * The edit form's key: the term and a digest of its editable fields as
 * loaded (FNV-1a of `editableSnapshot`). Loader data for another term,
 * or for this term with an edited field written since, remounts the
 * form, so its visible values and the snapshot it carries are always the
 * ones read together; a write to the count alone leaves the key, and the
 * person's draft, as they are.
 */
export function editFormKey(term: Pick<VocabTerm, "id" | "canonical" | "category" | "status" | "notes">): string {
  let hash = 0x811c9dc5;
  for (const ch of editableSnapshot(term)) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${term.id}:${hash.toString(16)}`;
}

interface LinkedEntity {
  id: string;
  displayName: string;
  entityType: string;
  entityCode: string | null;
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.term?.canonical,
    heading("vocabularies:vocab_primary_functions"),
    heading("vocabularies:page_title"),
  );
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq, sql } = await import("drizzle-orm");
  const { vocabularyTerms, entities } = await import("~/db/schema");

  const user = context.get(userContext);
  requireAreaWork(user, "records");
  const tenant = context.get(tenantContext);
  // Checked here as well as in the layout: a data request for this
  // route alone runs this loader or action without the layout's.
  requireCapability(tenant, "vocabulary_hub");

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const id = params.id;

  const term = await db
    .select()
    .from(vocabularyTerms)
    .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
    .get();

  if (!term) {
    throw new Response("Not found", { status: 404 });
  }

  // If merged, redirect to the target, keeping a conflict being carried
  // to the survivor (`CONFLICT_PARAM`) across a chain of merges.
  if (term.mergedInto) {
    const carried = new URL(request.url).searchParams.get(CONFLICT_PARAM) === "1" ? `?${CONFLICT_PARAM}=1` : "";
    // A merged term's page no longer exists, so the survivor replaces it
    // in the history: Back never returns to an address that redirects
    // forward again.
    throw replace(`/admin/vocabularies/functions/${term.mergedInto}${carried}`);
  }

  // Fetch linked entities (first page)
  const pageSize = 25;
  const linkedEntities = (await db
    .select({
      id: entities.id,
      displayName: entities.displayName,
      entityType: entities.entityType,
      entityCode: entities.entityCode,
    })
    .from(entities)
    .where(
      and(
        authorityScope(entities, tenant.federationId, tenant.id),
        eq(entities.primaryFunctionId, id)
      )
    )
    .limit(pageSize)
    .all()) as LinkedEntity[];

  // Count total linked entities
  const [{ count: totalLinked }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(entities)
    .where(
      and(
        authorityScope(entities, tenant.federationId, tenant.id),
        eq(entities.primaryFunctionId, id)
      )
    )
    .all();

  return { term: term as VocabTerm, linkedEntities, totalLinked };
}

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

/**
 * A conflict on a term merged since the page was read sends the person
 * to the survivor's page with the conflict in its search parameters,
 * which the page shows on its banner: the loader would redirect there
 * anyway, and a redirect drops the action's own answer.
 */
export async function action(args: Route.ActionArgs) {
  const result = await runAction(args);
  if (result && typeof result === "object" && "error" in result && result.error === "conflict") {
    const { drizzle } = await import("drizzle-orm/d1");
    const { and, eq } = await import("drizzle-orm");
    const { vocabularyTerms } = await import("~/db/schema");
    const tenant = args.context.get(tenantContext);
    const row = await drizzle(args.context.cloudflare.env.DB)
      .select({ mergedInto: vocabularyTerms.mergedInto })
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, args.params.id), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    if (row?.mergedInto) throw replace(`/admin/vocabularies/functions/${row.mergedInto}?${CONFLICT_PARAM}=1`);
  }
  return result;
}

/** The longest exclusion list a "select all" submission may carry, in bytes of JSON. */
const MAX_EXCLUDED_BYTES = 50_000; // UTF-8 bytes

/**
 * The entities a merge or split dialog chose: every entity on the term
 * but the unticked ones (`selectAll=1`, with the count the dialog showed
 * as `expectedCount` and the unticked ids as `excludedIds`), or the
 * listed ids (`linkIds`). Ids are deduplicated. Null when the submission
 * is malformed, or its exclusion list is longer than
 * `MAX_EXCLUDED_BYTES` (the dialog can only exclude the entities loaded
 * on the page, far fewer).
 */
export function parseSelection(formData: FormData): { all: true; expected: number; excluded: string[] } | { all: false; ids: string[] } | null {
  const idList = (raw: FormDataEntryValue | null): string[] | null => {
    const text = typeof raw === "string" && raw ? raw : "[]";
    // UTF-8 bytes, not UTF-16 code units: an accented id takes more than one.
    if (new TextEncoder().encode(text).length > MAX_EXCLUDED_BYTES) return null;
    try {
      const v: unknown = JSON.parse(text);
      return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))] : null;
    } catch {
      return null;
    }
  };
  if (formData.get("selectAll") === "1") {
    const expected = Number(formData.get("expectedCount"));
    const excluded = idList(formData.get("excludedIds"));
    if (!Number.isInteger(expected) || expected < 0 || !excluded || excluded.length > expected) return null;
    return { all: true, expected, excluded };
  }
  const ids = idList(formData.get("linkIds"));
  return ids ? { all: false, ids } : null;
}

async function runAction({ params, request, context }: Route.ActionArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq, sql } = await import("drizzle-orm");
  const { vocabularyTerms, entities, changelog } = await import("~/db/schema");
  const { vocabularyTermSchema } = await import("~/lib/validation/vocabulary");
  const { logAuthorityOperation } = await import(
    "~/lib/authority-operations.server"
  );

  const user = context.get(userContext);
  requireAreaWork(user, "records");
  const tenant = context.get(tenantContext);
  // Checked here as well as in the layout: a data request for this
  // route alone runs this loader or action without the layout's.
  requireCapability(tenant, "vocabulary_hub");

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // Authority mutation gate (ruled 2026-07-08): every intent here (save,
  // merge, split, deprecate) is a canonical vocabulary mutation subject
  // to federation steward review. Behaviour-neutral today (lead admin =
  // steward); denies member-tenant admins once member tenants exist.
  const { requireFederationSteward } = await import("~/lib/federation.server");
  await requireFederationSteward(db, user, tenant);

  const formData = await request.formData();
  // The shared admin MergeDialog/SplitDialog submit the discriminator as
  // `_action`; the legacy vocab forms use `intent`. Accept either spelling.
  const intent = (formData.get("intent") ?? formData.get("_action")) as string;
  // vocabulary_terms and changelog keep second-precision times; an
  // entity's version is always milliseconds (`nextVersionSql`).
  const now = Math.floor(Date.now() / 1000);
  const { nextVersionSql } = await import("~/lib/record-version.server");
  const id = params.id;

  // ---------------------------------------------------------------------------
  // Save
  // ---------------------------------------------------------------------------
  if (intent === "save") {
    const canonical = (formData.get("canonical") as string)?.trim();
    const category = (formData.get("category") as string) || null;
    const status = (formData.get("status") as string) || "approved";
    const notes = (formData.get("notes") as string)?.trim() || null;

    const parsed = vocabularyTermSchema.safeParse({
      canonical,
      category: category || undefined,
      status,
      notes,
    });
    if (!parsed.success) {
      return { error: "invalid_input", fieldErrors: parsed.error.format() };
    }

    const existing = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    if (!existing) return { error: "term_not_found" };
    // The form carries the fields it edits as it loaded them (`asRead`).
    // A term merged since, or with any of those fields written since (a
    // rename, an approval or a rejection in the review, a save from
    // another page), is not saved from that form: the save answers
    // `conflict`, and its batch opens with a guard that compares each
    // field with the stored row, so a write in the same second as the
    // load, which `updated_at` cannot tell apart, still refuses it. A
    // recount writes none of those fields and refuses nothing.
    const { parseEditableAsRead, sameEditable, composeEditableAsReadGuard, isTermsMovedError } = await import("~/lib/vocabulary-merge.server");
    const asRead = parseEditableAsRead(formData.get("asRead"));
    if (!asRead || existing.mergedInto !== null || !sameEditable(existing, asRead)) return { error: "conflict" };

    // A new canonical name is every entity's published `primary_function`
    // that names this term, so their versions move in the same batch, in
    // milliseconds (`nextVersionSql`), while the term keeps its seconds.
    try {
      await db.batch([
        composeEditableAsReadGuard(db, tenant.federationId, id, asRead),
        db
          .update(vocabularyTerms)
          .set({
            canonical: parsed.data.canonical,
            category: parsed.data.category ?? null,
            status: parsed.data.status,
            notes: parsed.data.notes ?? null,
            updatedAt: now,
          })
          .where(
            and(
              eq(vocabularyTerms.id, id),
              eq(vocabularyTerms.federationId, tenant.federationId),
              eq(vocabularyTerms.canonical, existing.canonical),
            ),
          ),
        ...(existing.canonical !== parsed.data.canonical
          ? [
              db
                .update(entities)
                .set({ updatedAt: nextVersionSql(entities.updatedAt) })
                .where(and(eq(entities.federationId, tenant.federationId), eq(entities.primaryFunctionId, id))),
            ]
          : []),
      ] as any);
    } catch (err) {
      if (isTermsMovedError(err)) return { error: "conflict" };
      throw err;
    }

    // Changelog
    const diff: Record<string, { old: unknown; new: unknown }> = {};
    if (existing.canonical !== parsed.data.canonical) {
      diff.canonical = { old: existing.canonical, new: parsed.data.canonical };
    }
    if (existing.category !== (parsed.data.category ?? null)) {
      diff.category = { old: existing.category, new: parsed.data.category ?? null };
    }
    if (existing.status !== parsed.data.status) {
      diff.status = { old: existing.status, new: parsed.data.status };
    }
    if (existing.notes !== (parsed.data.notes ?? null)) {
      diff.notes = { old: existing.notes, new: parsed.data.notes ?? null };
    }

    if (Object.keys(diff).length > 0) {
      await db.insert(changelog).values({
        id: crypto.randomUUID(),
        recordId: id,
        recordType: "vocabulary_term",
        userId: user.id,
        note: `Updated: ${parsed.data.canonical}`,
        diff: JSON.stringify(diff),
        createdAt: now,
      });
    }

    return { success: true };
  }

  // ---------------------------------------------------------------------------
  // Merge
  // ---------------------------------------------------------------------------
  if (intent === "merge") {
    const targetId = formData.get("targetId") as string;
    if (!targetId) return { error: "missing_target" };

    const target = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, targetId), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();

    const source = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    // Two distinct terms of this federation, neither merged nor deprecated, as the review's
    // merge requires (vocabulary-merge.server.ts): a page read before
    // another merge or ruling on either term answers `conflict` rather
    // than closing a circle. The batch opens with a guard that both still
    // hold the state read, whether or not it moves any entity.
    // The dialog carries the source's status as the page showed it
    // (`statusAsRead`) and the target's as its search result showed it
    // (`targetStatusAsRead`); either changed since answers `conflict`,
    // and the batch guard holds both as shown. The target is always an
    // approved term, so a merge never leaves a proposed survivor.
    const { mergeRefusal, composeTermsAsReadGuard, composeAllOnTermGuard, allOnTermAsShown, exceptExcluded, isTermsMovedError } = await import("~/lib/vocabulary-merge.server");
    if (mergeRefusal(source, target) || !source || !target) return { error: "conflict" };
    if (
      formData.get("statusAsRead") !== source.status ||
      formData.get("targetStatusAsRead") !== target.status ||
      target.status !== "approved"
    ) {
      return { error: "conflict" };
    }

    const selection = parseSelection(formData);
    if (!selection) return { error: "conflict" };
    const entityIds = selection.all ? [] : selection.ids;

    // Reassignment + deprecation + the ledger row commit in one batch so
    // the ledger cannot fall out of step with the mutation. Entity
    // reassignment is federation-scoped so a cross-tenant id-guess in the
    // linkIds payload cannot move entities between federations, and moves
    // the entities of the form that are linked to the source term when
    // read here. The batch opens with the guard that each of them still
    // holds the version read and the source term: an edit that lands
    // between this read and the batch fails it whole, and the merge
    // answers `conflict`. Each entity moved takes `nextVersionSql`, in
    // milliseconds, past the version it holds when the statement writes
    // it, so an editor form that read it before fails its version check.
    // The ledger is always epoch ms (Date.now()), not the
    // second-precision `now` this route uses for
    // vocabulary_terms.updated_at.
    const {
      readEntitiesOnTerm,
      entitiesOnTermAsReadGuards,
      entityChunks,
      entitiesOnTermStillAsRead,
      entityIdsRead,
      composeEntityFunctionRemap,
    } = await import("~/lib/entity-functions.server");
    const scope = authorityScope(entities, tenant.federationId, tenant.id);
    const remapNow = Date.now();
    const moved = entityIds.length > 0 ? await readEntitiesOnTerm(db, id, scope, entityIds) : [];
    const mergeStatements: any[] = [composeTermsAsReadGuard(db, tenant.federationId, [source, target])];
    // Every entity on the term but the unticked ones ("select all"): the
    // number on it must still be the one the dialog showed, with every
    // unticked one still among them, and one set-based remap moves the
    // rest, however many.
    let movedCount = moved.length;
    if (selection.all) {
      if (!(await allOnTermAsShown(db, id, scope, selection.expected, selection.excluded))) return { error: "conflict" };
      movedCount = selection.expected - selection.excluded.length;
      mergeStatements.push(
        composeAllOnTermGuard(db, id, scope, selection.expected, selection.excluded),
        ...composeEntityFunctionRemap(db, {
          scope,
          fromTermId: id,
          toTermId: targetId,
          only: exceptExcluded(selection.excluded),
          journal: { userId: user.id, now: remapNow },
        }),
      );
    } else if (moved.length > 0) {
      mergeStatements.push(
        ...entitiesOnTermAsReadGuards(db, id, moved),
        // One `update` row of the journal per entity remapped, under the
        // remap's own condition, a chunk at a time.
        ...entityChunks(moved).flatMap((chunk) =>
          composeEntityFunctionRemap(db, {
            scope,
            fromTermId: id,
            toTermId: targetId,
            only: entityIdsRead(chunk),
            journal: { userId: user.id, now: remapNow },
          })
        )
      );
    }
    mergeStatements.push(
      db
        .update(vocabularyTerms)
        .set({
          mergedInto: targetId,
          status: "deprecated",
          updatedAt: now,
        })
        .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
    );
    mergeStatements.push(
      logAuthorityOperation(db, {
        federationId: tenant.federationId,
        recordType: "vocabulary_term",
        operation: "merge",
        sourceId: id,
        targetId,
        userId: user.id,
        detail: { movedLinks: movedCount },
        now: Date.now(),
      })
    );
    // Both terms' counts, read as the batch runs (function-term.server.ts).
    mergeStatements.push(...(await import("~/lib/function-term.server")).composeTermCounts(db, tenant.federationId, [targetId, id], now));
    try {
      await db.batch(mergeStatements as any);
    } catch (err) {
      if (isTermsMovedError(err)) return { error: "conflict" };
      if (await entitiesOnTermStillAsRead(db, id, moved)) throw err;
      return { error: "conflict" };
    }

    // Changelog
    await db.insert(changelog).values({
      id: crypto.randomUUID(),
      recordId: id,
      recordType: "vocabulary_term",
      userId: user.id,
      note: `Merged "${source.canonical}" into "${target.canonical}" (${movedCount} entities reassigned)`,
      diff: JSON.stringify({
        mergedInto: { old: null, new: targetId },
        status: { old: source.status, new: "deprecated" },
      }),
      createdAt: now,
    });

    // The merged term's page no longer exists: the survivor replaces it in the history.
    throw replace(`/admin/vocabularies/functions/${targetId}`);
  }

  // ---------------------------------------------------------------------------
  // Split
  // ---------------------------------------------------------------------------
  if (intent === "split") {
    const newName = (formData.get("newName") as string)?.trim();
    if (!newName) return { error: "name_required" };

    const parsed = vocabularyTermSchema.safeParse({ canonical: newName });
    if (!parsed.success) return { error: "invalid_name" };

    const source = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    if (!source) return { error: "source_not_found" };

    // A split moves at least one entity: an empty selection, which
    // would make a new term with nothing on it (and, repeated, several),
    // is refused.
    const selection = parseSelection(formData);
    if (!selection) return { error: "conflict" };
    if (selection.all ? selection.expected - selection.excluded.length <= 0 : selection.ids.length === 0) return { error: "selection_required" };
    const entityIds = selection.all ? [] : selection.ids;

    // A split is made only from a term unmerged, not deprecated, and in
    // the status the dialog's page showed (`statusAsRead`), and only of
    // entities all still on it: a page read before a merge or ruling on
    // the term, or before any of its selected entities moved, answers
    // `conflict` and writes nothing, no new term included. The batch
    // opens with the same two checks (`composeTermsAsReadGuard`,
    // `composeSelectionOnTermGuard`).
    const { composeTermsAsReadGuard, composeSelectionOnTermGuard, composeAllOnTermGuard, allOnTermAsShown, exceptExcluded, isTermsMovedError } = await import("~/lib/vocabulary-merge.server");
    if (source.mergedInto !== null || source.status === "deprecated" || formData.get("statusAsRead") !== source.status) {
      return { error: "conflict" };
    }

    // Term creation + entity moves + the ledger row commit in one batch so
    // the ledger cannot fall out of step with the mutation. Entity moves
    // are federation-scoped to prevent cross-federation reassignment via a
    // crafted linkIds payload, and move the entities of the form that are
    // linked to the source term when read here, behind the same guard as
    // the merge's: an edit between this read and the batch fails it whole
    // and the split answers `conflict`. Each entity moved takes
    // `nextVersionSql`, in milliseconds, past the version it holds when
    // the statement writes it. The ledger is always epoch ms (Date.now()),
    // not the second-precision `now` this route uses for vocabulary_terms.
    const {
      readEntitiesOnTerm,
      entitiesOnTermAsReadGuards,
      entityChunks,
      entitiesOnTermStillAsRead,
      entityIdsRead,
      composeEntityFunctionRemap,
    } = await import("~/lib/entity-functions.server");
    const scope = authorityScope(entities, tenant.federationId, tenant.id);
    const remapNow = Date.now();
    const moved = entityIds.length > 0 ? await readEntitiesOnTerm(db, id, scope, entityIds) : [];
    if (moved.length !== entityIds.length) return { error: "conflict" };
    if (selection.all && !(await allOnTermAsShown(db, id, scope, selection.expected, selection.excluded))) return { error: "conflict" };
    const movedCount = selection.all ? selection.expected - selection.excluded.length : moved.length;
    const newId = crypto.randomUUID();
    const splitStatements: any[] = [
      composeTermsAsReadGuard(db, tenant.federationId, [source]),
      selection.all
        ? composeAllOnTermGuard(db, id, scope, selection.expected, selection.excluded)
        : composeSelectionOnTermGuard(db, id, scope, entityIds),
      ...entitiesOnTermAsReadGuards(db, id, moved),
      db.insert(vocabularyTerms).values({
        id: newId,
        federationId: tenant.federationId,
        canonical: parsed.data.canonical,
        category: source.category,
        status: "approved",
        entityCount: 0,
        createdAt: now,
        updatedAt: now,
      }),
    ];
    if (selection.all) {
      splitStatements.push(
        ...composeEntityFunctionRemap(db, {
          scope,
          fromTermId: id,
          toTermId: newId,
          only: exceptExcluded(selection.excluded),
          journal: { userId: user.id, now: remapNow },
        }),
      );
    } else if (moved.length > 0) {
      splitStatements.push(
        // One `update` row of the journal per entity moved to the new
        // term, under the move's own condition, a chunk at a time.
        ...entityChunks(moved).flatMap((chunk) =>
          composeEntityFunctionRemap(db, {
            scope,
            fromTermId: id,
            toTermId: newId,
            only: entityIdsRead(chunk),
            journal: { userId: user.id, now: remapNow },
          })
        )
      );
    }
    splitStatements.push(
      logAuthorityOperation(db, {
        federationId: tenant.federationId,
        recordType: "vocabulary_term",
        operation: "split",
        sourceId: id,
        targetId: newId,
        userId: user.id,
        detail: { movedLinks: movedCount },
        now: Date.now(),
      })
    );
    // Both terms' counts, read as the batch runs (function-term.server.ts).
    splitStatements.push(...(await import("~/lib/function-term.server")).composeTermCounts(db, tenant.federationId, [id, newId], now));
    try {
      await db.batch(splitStatements as any);
    } catch (err) {
      if (isTermsMovedError(err)) return { error: "conflict" };
      if (await entitiesOnTermStillAsRead(db, id, moved)) throw err;
      return { error: "conflict" };
    }

    // Changelog
    await db.insert(changelog).values({
      id: crypto.randomUUID(),
      recordId: id,
      recordType: "vocabulary_term",
      userId: user.id,
      note: `Split "${source.canonical}": created "${parsed.data.canonical}" with ${movedCount} entities`,
      diff: JSON.stringify({
        split: { newTermId: newId, newCanonical: parsed.data.canonical, entitiesMoved: movedCount },
      }),
      createdAt: now,
    });

    throw redirect(`/admin/vocabularies/functions/${newId}`);
  }

  // ---------------------------------------------------------------------------
  // Deprecate
  // ---------------------------------------------------------------------------
  if (intent === "deprecate") {
    const existing = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    if (!existing) return { error: "term_not_found" };

    // Only a term unmerged, not yet deprecated, and in the status the
    // page showed is deprecated (`deprecationWhere`).
    const { deprecationWhere, rowsChanged } = await import("~/lib/vocabulary-merge.server");
    const statusAsShown = formData.get("statusAsRead");
    if (typeof statusAsShown !== "string" || statusAsShown !== existing.status) return { error: "conflict" };
    const deprecated = await db
      .update(vocabularyTerms)
      .set({ status: "deprecated", updatedAt: now })
      .where(deprecationWhere(tenant.federationId, id, statusAsShown));
    if (rowsChanged(deprecated) === 0) return { error: "conflict" };

    await db.insert(changelog).values({
      id: crypto.randomUUID(),
      recordId: id,
      recordType: "vocabulary_term",
      userId: user.id,
      note: `Deprecated: ${existing.canonical}`,
      diff: JSON.stringify({
        status: { old: existing.status, new: "deprecated" },
      }),
      createdAt: now,
    });

    return { success: true };
  }

  return { error: "unknown_intent" };
}

// ---------------------------------------------------------------------------
// Entity type badge styles (reused from entities page)
// ---------------------------------------------------------------------------

const TYPE_BADGE_STYLES: Record<string, string> = {
  person: "bg-indigo-tint text-indigo",
  family: "bg-verdigris-tint text-verdigris",
  corporate: "bg-indigo-tint text-indigo",
};

// Action error tokens → `vocabularies`-namespace keys. The action
// returns stable tokens, never prose; a token outside this map falls
// back to the banner's generic failure label.
const ACTION_ERROR_KEYS: Record<string, string> = {
  invalid_input: "error.invalid_input",
  term_not_found: "error.term_not_found",
  missing_target: "error.missing_target",
  source_not_found: "error.source_not_found",
  name_required: "error.name_required",
  invalid_name: "error.invalid_name",
  unknown_intent: "error.unknown_intent",
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function AdminVocabularyFunctionDetailPage({
  loaderData,
  actionData,
}: Route.ComponentProps) {
  const { term, linkedEntities, totalLinked } = loaderData;
  const { t } = useTranslation("vocabularies");
  const navigation = useNavigation();
  const savingTerm = isPendingSubmission(
    navigation.state,
    navigation.formData ?? undefined,
    "save",
    "intent",
  );

  // Translate the action's coded errors into the shape the shared
  // banner reads, so the copy stays in the locale bundle rather than
  // in the action.
  // A conflict carried here from a term merged into this one
  // (`?conflict=1`) is shown on the one visit that carried it: the page
  // takes the parameter out of the address without a new history entry
  // and ties the notice to that entry's location key, so leaving the
  // term, coming back to it through the history, reloading, or any
  // answer from an action on this page shows nothing more. Only the
  // literal 1 is a notice, and only on the term it was carried to: a
  // person who goes to another term before the parameter is taken out
  // is shown nothing there. Every form here submits to the term's clean
  // address (`termPath`), so a submission made before the parameter is
  // gone still ends without it.
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const carriedConflict = searchParams.get(CONFLICT_PARAM) === "1";
  const noticeFor = useRef<string | null>(null);
  const [noticeKey, setNoticeKey] = useState<string | null>(null);
  useEffect(() => {
    const carried = searchParams.get(CONFLICT_PARAM);
    if (carried !== null) {
      noticeFor.current = carried === "1" ? location.pathname : null;
      const rest = new URLSearchParams(searchParams);
      rest.delete(CONFLICT_PARAM);
      setSearchParams(rest, { replace: true, preventScrollReset: true });
      return;
    }
    const pending = noticeFor.current;
    noticeFor.current = null;
    if (pending === location.pathname) {
      setNoticeKey(location.key);
      return;
    }
    setNoticeKey((key) => (key === location.key ? key : null));
    // `searchParams` is read from this same location.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);
  const showConflictNotice = !actionData && (carriedConflict || noticeKey === location.key);
  const termPath = `/admin/vocabularies/functions/${term.id}`;
  const feedbackSource = useMemo(() => {
    if (showConflictNotice) return { error: t("common:save.failed") };
    if (
      !actionData ||
      !("error" in actionData) ||
      typeof actionData.error !== "string"
    ) {
      return actionData;
    }
    const key = ACTION_ERROR_KEYS[actionData.error];
    return {
      ...actionData,
      error: key ? t(key) : t("common:save.failed"),
    };
  }, [actionData, showConflictNotice, t]);

  // Merge and split dialog state. A move to another term's page closes
  // both, so a merge or split confirmed for one term is never submitted
  // against another.
  const [showMerge, setShowMerge] = useState(false);
  const [showSplit, setShowSplit] = useState(false);
  const dialogsFor = useRef(term.id);
  useEffect(() => {
    if (dialogsFor.current === term.id) return;
    dialogsFor.current = term.id;
    setShowMerge(false);
    setShowSplit(false);
  }, [term.id]);

  // Check URL for action=merge (linked from listing kebab menu)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("action") === "merge") {
      setShowMerge(true);
    }
  }, []);

  // Map the linked entities into the shared dialogs' DescriptionLink
  // shape. `role` carries the entity type (person/family/corporate) —
  // the most meaningful per-row chip, since entityCode is frequently
  // null and is an opaque identifier rather than a human-readable label.
  const descLinks = linkedEntities.map((e) => ({
    id: e.id,
    descriptionTitle: e.displayName,
    role: e.entityType,
  }));

  return (
    <div className="mx-auto max-w-4xl px-8 py-12">
      {/* Breadcrumb */}
      <nav className="mb-4 text-sm text-stone-500">
        <Link to="/admin/vocabularies" className="hover:underline">
          {t("page_title")}
        </Link>
        <span className="mx-1">/</span>
        <Link to="/admin/vocabularies/functions" className="hover:underline">
          {t("vocab_primary_functions")}
        </Link>
        <span className="mx-1">/</span>
        <span className="text-stone-700">{term.canonical}</span>
      </nav>

      {/* Page heading */}
      <div className="flex items-center gap-3">
        <h1 className="font-serif text-lg font-semibold text-stone-700">
          {term.canonical}
        </h1>
        <VocabularyStatusBadge
          status={term.status as "approved" | "proposed" | "deprecated"}
        />
      </div>

      {/* Save feedback — transient on success, persistent on failure. */}
      <SaveFeedbackBanner
        source={feedbackSource}
        pending={savingTerm}
        labels={{
          success: t("common:save.saved"),
          error: t("common:save.failed"),
        }}
        className="mt-4"
      />

      {/* Edit form card */}
      <Form key={editFormKey(term)} method="post" action={termPath} className="mt-6 rounded-lg border border-stone-200 p-6">
        <input type="hidden" name="intent" value="save" />
        <input type="hidden" name="asRead" value={editableSnapshot(term)} />

        <div className="space-y-4">
          {/* Canonical label */}
          <div>
            <label
              htmlFor="canonical"
              className="block text-sm font-medium text-indigo"
            >
              {t("field_canonical")}
            </label>
            <input
              id="canonical"
              name="canonical"
              type="text"
              defaultValue={term.canonical}
              required
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>

          {/* Category */}
          <div>
            <label
              htmlFor="category"
              className="block text-sm font-medium text-indigo"
            >
              {t("field_category")}
            </label>
            <select
              id="category"
              name="category"
              defaultValue={term.category ?? ""}
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            >
              <option value="">{"\u2014"}</option>
              {FUNCTION_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {t(`cat_${cat}`)}
                </option>
              ))}
            </select>
          </div>

          {/* Status */}
          <div>
            <label
              htmlFor="status"
              className="block text-sm font-medium text-indigo"
            >
              {t("field_status")}
            </label>
            <select
              id="status"
              name="status"
              defaultValue={term.status}
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            >
              <option value="approved">{t("status_approved")}</option>
              <option value="proposed">{t("status_proposed")}</option>
              <option value="deprecated">{t("status_deprecated")}</option>
            </select>
          </div>

          {/* Notes */}
          <div>
            <label
              htmlFor="notes"
              className="block text-sm font-medium text-indigo"
            >
              {t("field_notes")}
            </label>
            <textarea
              id="notes"
              name="notes"
              defaultValue={term.notes ?? ""}
              rows={3}
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>
        </div>

        {/* Save button */}
        <div className="mt-6">
          <SaveButton
            pending={savingTerm}
            label={t("save_term")}
            pendingLabel={t("common:save.saving")}
          />
        </div>
      </Form>

      {/* Linked entities section */}
      <div className="mt-8">
        <CollapsibleSection title={`${t("linked_entities")} (${totalLinked})`}>
          {linkedEntities.length === 0 ? (
            <p className="py-4 text-sm text-stone-500">
              {t("no_linked_entities")}
            </p>
          ) : (
            <div className="space-y-2">
              {linkedEntities.map((entity) => (
                <div
                  key={entity.id}
                  className="flex items-center gap-3 rounded border border-stone-200 px-3 py-2"
                >
                  <span
                    className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                      TYPE_BADGE_STYLES[entity.entityType] ?? ""
                    }`}
                  >
                    {entity.entityType}
                  </span>
                  <Link
                    to={`/admin/entities/${entity.id}`}
                    className="text-sm font-semibold text-indigo-deep hover:underline"
                  >
                    {entity.displayName}
                  </Link>
                  {entity.entityCode && (
                    <span className="text-xs text-stone-500">
                      {entity.entityCode}
                    </span>
                  )}
                </div>
              ))}
              {totalLinked > linkedEntities.length && (
                <p className="py-2 text-xs text-stone-500">
                  {t("linked_more", {
                    count: totalLinked - linkedEntities.length,
                  })}
                </p>
              )}
            </div>
          )}
        </CollapsibleSection>
      </div>

      {/* Action buttons */}
      <div className="mt-8 flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => setShowMerge(true)}
          className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
        >
          {t("merge_into")}
        </button>
        <button
          type="button"
          onClick={() => setShowSplit(true)}
          className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
        >
          {t("split_term")}
        </button>
        {/* A route form, so its result reaches the page's banner. */}
        <Form method="post" action={termPath}>
          <input type="hidden" name="intent" value="deprecate" />
          <input type="hidden" name="statusAsRead" value={term.status} />
          <button
            type="submit"
            className="rounded-md border border-madder-deep px-4 py-2 text-sm font-semibold text-madder-deep hover:bg-madder-tint"
            onClick={(e) => {
              if (
                !confirm(
                  t("deprecate_confirm", {
                    term: term.canonical,
                    count: totalLinked,
                  })
                )
              ) {
                e.preventDefault();
              }
            }}
          >
            {t("deprecate_term")}
          </button>
        </Form>
      </div>

      {/* Merge dialog (shared admin component) */}
      <MergeDialog
        isOpen={showMerge}
        onClose={() => setShowMerge(false)}
        sourceId={term.id}
        sourceName={term.canonical}
        entityType="vocabulary"
        links={descLinks}
        totalLinks={totalLinked}
        searchEndpoint="/admin/vocabularies/functions"
        i18nNamespace="vocabularies"
        formAction={termPath}
        hiddenFields={{ statusAsRead: term.status }}
      />

      {/* Split dialog (shared admin component) */}
      <SplitDialog
        isOpen={showSplit}
        onClose={() => setShowSplit(false)}
        sourceId={term.id}
        sourceName={term.canonical}
        entityType="vocabulary"
        links={descLinks}
        i18nNamespace="vocabularies"
        splitNameField={{
          label: t("splitNameLabel"),
          placeholder: t("splitNamePlaceholder"),
        }}
        hiddenFields={{ statusAsRead: term.status }}
        totalLinks={totalLinked}
        formAction={termPath}
        requireSelection
      />
    </div>
  );
}

// @version v0.12.0
