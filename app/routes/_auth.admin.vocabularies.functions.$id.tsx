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
 * each query site. Nothing changes while every record is shared.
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
 * name. The save runs only while the term holds the name and version it
 * read; one that another save or rename landed before writes nothing and
 * answers `conflict`.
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
 * @version v0.10.0
 */

import { useState, useEffect, useMemo } from "react";
import { Form, Link, redirect, useFetcher, useNavigation } from "react-router";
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

export async function loader({ params, context }: Route.LoaderArgs) {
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

  // If merged, redirect to the target
  if (term.mergedInto) {
    throw redirect(`/admin/vocabularies/functions/${term.mergedInto}`);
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

export async function action({ params, request, context }: Route.ActionArgs) {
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

    // A new canonical name is every entity's published `primary_function`
    // that names this term, so their versions move in the same batch, in
    // milliseconds (`nextVersionSql`), while the term keeps its seconds.
    // The batch opens with a guard that the term still holds the name and
    // version read: a save or rename that landed in between fails the
    // batch whole (`json()` of text that is not JSON raises), and this
    // save answers with the conflict.
    const termAsRead = db
      .select({
        asRead: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM vocabulary_terms t WHERE t.id = ${id} AND t.canonical = ${existing.canonical} AND t.updated_at = ${existing.updatedAt}) THEN 1 ELSE json('the term changed since it was read') END`,
      })
      .from(sql`(SELECT 1)`);
    try {
      await db.batch([
        termAsRead,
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
      const current = await db
        .select({ canonical: vocabularyTerms.canonical, updatedAt: vocabularyTerms.updatedAt })
        .from(vocabularyTerms)
        .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
        .get();
      if (current && current.canonical === existing.canonical && current.updatedAt === existing.updatedAt) throw err;
      return { error: "conflict" };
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
    if (targetId === id) return { error: "merge_into_self" };

    const target = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, targetId), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    if (!target) return { error: "target_not_found" };

    const source = await db
      .select()
      .from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)))
      .get();
    if (!source) return { error: "source_not_found" };

    // Parse selected entity IDs
    const linkIdsRaw = formData.get("linkIds") as string;
    let entityIds: string[] = [];
    try {
      entityIds = JSON.parse(linkIdsRaw || "[]");
    } catch {
      entityIds = [];
    }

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
    const mergeStatements: any[] = [];
    if (moved.length > 0) {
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
        detail: { movedLinks: moved.length },
        now: Date.now(),
      })
    );
    try {
      await db.batch(mergeStatements as any);
    } catch (err) {
      if (await entitiesOnTermStillAsRead(db, id, moved)) throw err;
      return { error: "conflict" };
    }

    // Update entity counts on both. The counts are tenant-scoped so
    // they reflect the calling tenant only; vocabulary_terms itself
    // does not carry a tenantId in the current schema.
    const [{ count: targetCount }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(entities)
      .where(
        and(
          authorityScope(entities, tenant.federationId, tenant.id),
          eq(entities.primaryFunctionId, targetId)
        )
      )
      .all();
    await db
      .update(vocabularyTerms)
      .set({ entityCount: targetCount, updatedAt: now })
      .where(and(eq(vocabularyTerms.id, targetId), eq(vocabularyTerms.federationId, tenant.federationId)));

    const [{ count: sourceCount }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(entities)
      .where(
        and(
          authorityScope(entities, tenant.federationId, tenant.id),
          eq(entities.primaryFunctionId, id)
        )
      )
      .all();
    await db
      .update(vocabularyTerms)
      .set({ entityCount: sourceCount, updatedAt: now })
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)));

    // Changelog
    await db.insert(changelog).values({
      id: crypto.randomUUID(),
      recordId: id,
      recordType: "vocabulary_term",
      userId: user.id,
      note: `Merged "${source.canonical}" into "${target.canonical}" (${moved.length} entities reassigned)`,
      diff: JSON.stringify({
        mergedInto: { old: null, new: targetId },
        status: { old: source.status, new: "deprecated" },
      }),
      createdAt: now,
    });

    throw redirect(`/admin/vocabularies/functions/${targetId}`);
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

    // Parse selected entity IDs
    const linkIdsRaw = formData.get("linkIds") as string;
    let entityIds: string[] = [];
    try {
      entityIds = JSON.parse(linkIdsRaw || "[]");
    } catch {
      entityIds = [];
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
    const newId = crypto.randomUUID();
    const splitStatements: any[] = [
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
    if (moved.length > 0) {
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
        detail: { movedLinks: moved.length },
        now: Date.now(),
      })
    );
    try {
      await db.batch(splitStatements as any);
    } catch (err) {
      if (await entitiesOnTermStillAsRead(db, id, moved)) throw err;
      return { error: "conflict" };
    }

    // Update entity counts on both
    const [{ count: sourceCount }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(entities)
      .where(
        and(
          authorityScope(entities, tenant.federationId, tenant.id),
          eq(entities.primaryFunctionId, id)
        )
      )
      .all();
    await db
      .update(vocabularyTerms)
      .set({ entityCount: sourceCount, updatedAt: now })
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)));

    const [{ count: newCount }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(entities)
      .where(
        and(
          authorityScope(entities, tenant.federationId, tenant.id),
          eq(entities.primaryFunctionId, newId)
        )
      )
      .all();
    await db
      .update(vocabularyTerms)
      .set({ entityCount: newCount, updatedAt: now })
      .where(and(eq(vocabularyTerms.id, newId), eq(vocabularyTerms.federationId, tenant.federationId)));

    // Changelog
    await db.insert(changelog).values({
      id: crypto.randomUUID(),
      recordId: id,
      recordType: "vocabulary_term",
      userId: user.id,
      note: `Split "${source.canonical}": created "${parsed.data.canonical}" with ${moved.length} entities`,
      diff: JSON.stringify({
        split: { newTermId: newId, newCanonical: parsed.data.canonical, entitiesMoved: moved.length },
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

    await db
      .update(vocabularyTerms)
      .set({ status: "deprecated", updatedAt: now })
      .where(and(eq(vocabularyTerms.id, id), eq(vocabularyTerms.federationId, tenant.federationId)));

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
  merge_into_self: "error.merge_into_self",
  target_not_found: "error.target_not_found",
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
  const fetcher = useFetcher();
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
  const feedbackSource = useMemo(() => {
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
  }, [actionData, t]);

  // Merge dialog state
  const [showMerge, setShowMerge] = useState(false);

  // Split dialog state
  const [showSplit, setShowSplit] = useState(false);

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
      <Form method="post" className="mt-6 rounded-lg border border-stone-200 p-6">
        <input type="hidden" name="intent" value="save" />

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
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="deprecate" />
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
        </fetcher.Form>
      </div>

      {/* Merge dialog (shared admin component) */}
      <MergeDialog
        isOpen={showMerge}
        onClose={() => setShowMerge(false)}
        sourceId={term.id}
        sourceName={term.canonical}
        entityType="vocabulary"
        links={descLinks}
        searchEndpoint="/admin/vocabularies/functions"
        i18nNamespace="vocabularies"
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
      />
    </div>
  );
}

// @version v0.10.0
