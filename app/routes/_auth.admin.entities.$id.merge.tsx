/**
 * Entities Admin — Merge workbench (full-page)
 *
 * This route is the full-viewport merge surface for entity authorities
 * (spec §4, handoff surface 1), replacing the old modal. The `:id`
 * record is the one that will be merged away; the survivor is chosen
 * via the `?survivor=<id>` query param (typeahead selection, list
 * two-row select, or direction swap all navigate here). The loader
 * renders the server-side field comparison for the pair; the action
 * performs the soft merge — the loser keeps its page with `mergedInto`
 * set — and writes the steward's optional note into the ledger row's
 * `detail.reason`, null when none is given.
 *
 * A merge needs evidence: at least one independent fact and one cited
 * description on each side, linked to that side's record
 * (`checkMergeEvidence`), since a shared name is never evidence. The
 * action refuses a merge without it, writing nothing, and returns the
 * refusal's evidence code; the evidence goes into the ledger row's
 * `detail.evidence`, and the batch opens with a guard that every cited
 * link is still there, so a citation removed since the check returns
 * `evidence_stale`. The workbench has no "keep both": a pair without
 * evidence is kept apart in a possible-duplicate task.
 *
 * Gated on the `authorities` capability like the other authority admin
 * routes; the mutation additionally follows the authority ownership
 * rule (migration 0067) — no steward needed when this tenant owns both
 * the survivor and the loser, steward-gated otherwise.
 *
 * Both merge sides load rich linked-description context cards
 * (`loadLinkedDescriptionCards`); the survivor's cards are read-only.
 *
 * Every one of the loser's function rows goes to the survivor in the
 * merge's batch, whatever links the cataloguer picked: a row of a
 * function the survivor does not hold moves, and a row of one it holds
 * fills the held row's empty fields and is deleted
 * (`arrivingEntityFunctions`). The ledger row names the rows moved
 * (`movedFunctions`) and gives the rows folded (`foldedFunctions`), as a
 * possible duplicate's merge does. The survivor's `updated_at` is set on every merge, even when
 * no names fold and no rows move, since the survivor publishes the
 * loser's retired codes and current code among its own former codes.
 *
 * A record merged away is never a side of a merge. A loser merged away
 * sends the reader to its final survivor (`finalSurvivorId`, which
 * follows `merged_into` on the tenant's scope); a survivor merged away
 * is replaced by its final survivor, or by none when its chain loops or
 * ends at the loser. The loader does this for the ids in the URL, and
 * the action, finding either merged away since the page was loaded,
 * redirects to the page the loader would give. The batch runs only
 * while both are unmerged and hold the version and the function rows
 * read; an edit that lands between
 * the action's reads and its batch returns the conflict, as a stale
 * form does. A merge whose relation repoints would leave two links under
 * one key of the unique index is refused before the batch
 * (`linkCollisions`), and the page names the description, the entity and
 * the role.
 *
 * The loader reads the federation's role lists once (`readRolePickers`),
 * and the cards show its labels for the document and place roles, a
 * relation side's from the relation roles.
 * A refusal for two links that would name the same link gives the role
 * its relation role's label.
 *
 * The page passes the workbench each record's linked descriptions, as
 * its cards list them, for the evidence panel, and shows a refusal for
 * the evidence as a sentence above the comparison.
 *
 * When the merge drops a link, the survivor's link in its place is given
 * the less certain of the two attribution certainties
 * (`composeKeptCertainty`, through `composeLinkDrop`), in the same
 * batch, before the drop.
 *
 * Every update this page makes for a person stamps `updatedBy` with that
 * person (migration 0137); the stamp is attribution, not content, and is
 * left out of the journal diff.
 *
 * The stewardship journal records the merge in its batch: each link
 * moved is an `unlink` and a `link` row, the moves made as one set after
 * a guard that every link chosen is still the loser's (`composeLinksMove`;
 * a link gone since the read refuses the merge as a conflict), each link
 * dropped an `unlink` row (`composeLinkDrop`), read from the stored
 * link and written only while the link is still the loser's; the
 * loser's pointer and provenance line, and the survivor's folded names
 * when they change, are `update` rows with the steward's note.
 *
 * The links the form selects are taken in dependency order (a link that
 * names another before the link it names), so a drop never meets the
 * foreign key on `related_to`, whatever order the form gives.
 *
 * The batch also moves every entry link to the loser to the survivor
 * (`composeEntryLinkMerge`), and withdraws the loser's open
 * possible-duplicate, split and query tasks (`composeWithdrawForRecords`),
 * with the note "Record merged".
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";
import { entryLinkRefusalMessage } from "~/lib/entry-link-merge-refusal";
import { entityRoleLabel, placeRoleLabel } from "~/lib/role-options";
import { redirect } from "react-router";
import { useActionData } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { formatIsoDateTime, requestTimeZone } from "~/lib/format";
import {
  MergeWorkbench,
  type ComparisonField,
} from "~/components/admin/merge-workbench";
import type { Route } from "./+types/_auth.admin.entities.$id.merge";
import { evidenceErrorKey, evidenceShape, type EvidenceSide } from "~/components/admin/merge-evidence-panel";
import type { LinkedDescriptionCardList } from "~/lib/authority-linked-context.server";
import { isEvidenceError } from "~/lib/merge-facts";
import { provenanceLine } from "~/lib/provenance-line";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.loser?.displayName,
    heading("authorities:mergeHeading"),
    heading("entities:title"),
  );
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq } = await import("drizzle-orm");
  const { entities } = await import("~/db/schema");
  const { loadLinkedDescriptionCards } = await import(
    "~/lib/authority-linked-context.server"
  );

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const db = drizzle(context.cloudflare.env.DB);
  const id = params.id;
  const url = new URL(request.url);
  const survivorId = url.searchParams.get("survivor");

  const loser = await db
    .select()
    .from(entities)
    .where(and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, id)))
    .get();
  if (!loser) throw new Response("Not found", { status: 404 });

  // A loser merged away is merged no further: the reader goes to its
  // final survivor.
  const { finalSurvivorId } = await import("~/lib/pair-merge.server");
  if (loser.mergedInto) {
    throw redirect(`/admin/entities/${(await finalSurvivorId(db, tenant, "entity", id)) ?? id}`);
  }

  const loserCards = await loadLinkedDescriptionCards(db, {
    recordType: "entity",
    ownerId: id,
    displayName: loser.displayName,
    tenantId: tenant.id,
  });

  let survivor: typeof loser | null = null;
  let survivorCards: Awaited<ReturnType<typeof loadLinkedDescriptionCards>> | null =
    null;
  // A survivor merged away is replaced by its final survivor, or by none
  // when its chain loops or ends at the loser.
  const finalId = survivorId ? await finalSurvivorId(db, tenant, "entity", survivorId) : null;
  if (finalId && finalId !== id) {
    survivor =
      (await db
        .select()
        .from(entities)
        .where(
          and(
            authorityScope(entities, tenant.federationId, tenant.id),
            eq(entities.id, finalId),
          ),
        )
        .get()) ?? null;
    if (survivor) {
      survivorCards = await loadLinkedDescriptionCards(db, {
        recordType: "entity",
        ownerId: survivor.id,
        displayName: survivor.displayName,
        tenantId: tenant.id,
      });
    }
  }

  // The role labels come from the federation's lists.
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context);

  return {
    // The page shows no sources, and they can name a record the reader cannot open.
    loser: { ...loser, sources: null },
    loserCards,
    survivor: survivor && { ...survivor, sources: null },
    survivorCards,
    roles,
  };
}

/** The reads a refused merge batch may make to tell its cause, besides one per dropped link. */
const MERGE_DIAGNOSIS_READS = 20;

export async function action({ params, request, context }: Route.ActionArgs) {
  const { authorityScope, requireAuthorityMutation } = await import(
    "~/lib/authority-ownership.server"
  );
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq, inArray, sql } = await import("drizzle-orm");
  const { entities, descriptionEntities, descriptions } = await import("~/db/schema");
  const { logAuthorityOperation } = await import(
    "~/lib/authority-operations.server"
  );

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");
  // Every statement the action prepares is counted, so the whole merge is
  // weighed before it is written (`fitsInvocation`).
  const { countInvocationQueries, fitsInvocation, REQUEST_MIDDLEWARE_READS } = await import("~/lib/invocation-queries.server");
  const counter = countInvocationQueries(context.cloudflare.env.DB);
  const db = drizzle(counter.d1);

  const formData = await request.formData();
  // The steward's note, optional: the evidence carries the reason.
  const reason = (formData.get("reason") as string)?.trim() || null;

  const loserId = (formData.get("loserId") as string) || params.id;
  const survivorId = formData.get("survivorId") as string;
  if (!survivorId) return { ok: false as const, error: "survivor" as const };
  // A record merged into itself would lose every link as its own collision.
  if (survivorId === loserId) return { ok: false as const, error: "entry_link_refusal" as const, refusal: { code: "self_merge" as const } };

  // A merge rewrites BOTH sides, so the pair rule applies: no steward is
  // needed only when this tenant owns the survivor AND the loser.
  // Merging an owned record into a shared one changes what the shared
  // record is, so that combination stays steward-gated; a record owned
  // by another tenant 404s rather than admitting it exists.
  await requireAuthorityMutation(db, user, tenant, "entity", [
    survivorId,
    loserId,
  ]);

  const addVariants = formData.get("addVariants") === "true";
  let linkIds: string[] = [];
  try {
    linkIds = JSON.parse((formData.get("linkIds") as string) || "[]");
  } catch {
    linkIds = [];
  }
  // Each link once: a posted list that names one twice moves it once and
  // counts it once in the ledger.
  linkIds = Array.isArray(linkIds) ? [...new Set(linkIds.filter((l): l is string => typeof l === "string"))] : [];

  const survivor = await db
    .select()
    .from(entities)
    .where(and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, survivorId)))
    .get();
  const loser = await db
    .select()
    .from(entities)
    .where(and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, loserId)))
    .get();
  if (!survivor || !loser) return { ok: false as const, error: "generic" as const };

  // A record merged away since the page was loaded is neither a loser
  // nor a survivor. A loser merged away sends the reader to its final
  // survivor; a survivor merged away is replaced on the reopened page by
  // its final survivor, or by none when its chain loops or ends at the
  // loser.
  if (loser.mergedInto || survivor.mergedInto) {
    const { finalSurvivorId } = await import("~/lib/pair-merge.server");
    if (loser.mergedInto) {
      const to = await finalSurvivorId(db, tenant, "entity", loserId);
      return redirect(`/admin/entities/${to ?? loserId}`);
    }
    const to = await finalSurvivorId(db, tenant, "entity", survivorId);
    return redirect(
      to && to !== loserId
        ? `/admin/entities/${loserId}/merge?survivor=${to}`
        : `/admin/entities/${loserId}/merge`,
    );
  }

  // The evidence for the merge: a fact and a cited description on each
  // side, linked as read. Without it the merge is refused, nothing written.
  const { checkMergeEvidence, evidenceFromForm, evidenceStillLinked, evidenceStillLinkedGuard } = await import(
    "~/lib/merge-evidence.server"
  );
  const checked = await checkMergeEvidence(db, tenant.id, loserId, survivorId, evidenceFromForm(formData));
  if (!checked.ok) return { ok: false as const, error: checked.error };
  const evidence = checked.evidence;

  // Optimistic lock on the loser (the record being mutated to mergedInto).
  const formUpdatedAt = formData.get("_updatedAt") as string;
  const forceOverwrite = formData.get("_force") === "true";
  if (!forceOverwrite && formUpdatedAt && String(loser.updatedAt) !== formUpdatedAt) {
    return {
      ok: false as const,
      error: "conflict" as const,
      modifiedAt: loser.updatedAt,
    };
  }

  // Resolve each selected link before the batch: reassignments become
  // UPDATEs; rows colliding with the survivor's (descriptionId, entityId,
  // role) unique index are captured in full for the ledger, then deleted.
  // Each link must belong to the LOSER — a crafted linkId pointing at
  // another record's junction row is skipped, never repointed.
  // Only the request tenant's description links are touched: a link
  // whose description belongs to another tenant stays where it is,
  // whatever ids the form names.
  const tenantDescriptions = db
    .select({ id: descriptions.id })
    .from(descriptions)
    .where(eq(descriptions.tenantId, tenant.id));
  const linkStatements: any[] = [];
  const droppedLinks: unknown[] = [];
  const repointed: Array<{ droppedId: string; keptId: string }> = [];
  // The entity each moved link holds once the batch is made, for the
  // collision check below.
  const movedTo = new Map<string, string>();
  // Each move and drop journals itself, read from the stored link at its
  // point in the batch, and only while the link is still the loser's
  // (`link-writes.server.ts`).
  const { composeLinkDrop, composeLinksMove } = await import("~/lib/link-writes.server");
  const linkJournal = { userId: user.id, now: Date.now() };
  // The survivor's link each drop keeps in its place, as read.
  const keptLinks: Array<import("~/lib/link-writes.server").KeptLink> = [];
  // Each drop's guard, which the batch checks before any relation
  // repoint: a repoint this merge plans can change a kept link.
  const { composeKeptGuard } = await import("~/lib/link-writes.server");
  const dropGuards: any[] = [];
  const readLinks: Array<typeof descriptionEntities.$inferSelect> = [];
  let movedLinks = 0;
  // A link the form names may itself be named by another (a relation
  // side's `related_to`); the foreign key refuses dropping it while that
  // other still names it. So the links are taken in dependency order: a
  // link that names another selected link before the link it names,
  // whatever order the form gives.
  const named = linkIds.length > 0
    ? await db
        .select({ id: descriptionEntities.id, relatedTo: descriptionEntities.relatedTo })
        .from(descriptionEntities)
        // One JSON parameter, however many links the form selects: a
        // parameter per id would pass D1's limit on bound values.
        .where(sql`${descriptionEntities.id} IN (SELECT value FROM json_each(${JSON.stringify(linkIds)}))`)
        .all()
    : [];
  const namesOf = new Map(named.map((r) => [r.id, r.relatedTo]));
  const { dependencyOrder, composeCycleDrops } = await import("~/lib/link-writes.server");
  const order = dependencyOrder(linkIds.map((id) => ({ id, relatedTo: namesOf.get(id) ?? null })));
  const ordered = order.ordered.map((l) => l.id);
  // Drops of links that name each other in a cycle go together, last.
  const cycleDrops: Array<import("~/lib/link-writes.server").KeptLink> = [];
  // The selected links and the survivor's links on their descriptions, in two reads however many are selected.
  const selected = ordered.length
    ? await db
        .select()
        .from(descriptionEntities)
        .where(
          and(
            sql`${descriptionEntities.id} IN (SELECT value FROM json_each(${JSON.stringify(ordered)}))`,
            eq(descriptionEntities.entityId, loserId),
            inArray(descriptionEntities.descriptionId, tenantDescriptions),
          ),
        )
        .all()
    : [];
  const selectedById = new Map(selected.map((l) => [l.id, l]));
  const onDescriptions = [...new Set(selected.map((l) => l.descriptionId))];
  const survivorLinks = onDescriptions.length
    ? await db
        .select({ id: descriptionEntities.id, descriptionId: descriptionEntities.descriptionId, role: descriptionEntities.role, relatedTo: descriptionEntities.relatedTo })
        .from(descriptionEntities)
        .where(and(eq(descriptionEntities.entityId, survivorId), sql`${descriptionEntities.descriptionId} IN (SELECT value FROM json_each(${JSON.stringify(onDescriptions)}))`))
        .orderBy(descriptionEntities.id)
        .all()
    : [];
  // Every link chosen must still be the loser's: a merge never moves fewer than were chosen.
  if (selected.length !== new Set(linkIds).size) {
    return { ok: false as const, error: "conflict" as const, modifiedAt: loser.updatedAt };
  }
  const moving: string[] = [];
  for (const linkId of ordered) {
    const link = selectedById.get(linkId);
    if (!link) continue;
    readLinks.push(link);
    // The unique index takes the link a relation side names
    // (migration 0125): a side only sharing a role is no collision.
    const conflict = survivorLinks.find((k) => k.descriptionId === link.descriptionId && k.role === link.role && k.relatedTo === link.relatedTo);
    if (conflict) {
      droppedLinks.push(link);
      repointed.push({ droppedId: linkId, keptId: conflict.id });
      const kept = { id: conflict.id, recordId: survivorId, descriptionId: link.descriptionId, role: link.role, relatedTo: link.relatedTo, donorId: linkId, donorRecordId: loserId };
      keptLinks.push(kept);
      dropGuards.push(composeKeptGuard(db, "entity", kept));
      if (order.cyclic.has(linkId)) cycleDrops.push(kept);
      else linkStatements.push(...composeLinkDrop(db, { junction: "entity", kept, withGuard: false }, linkJournal));
    } else {
      movedLinks += 1;
      movedTo.set(linkId, survivorId);
      moving.push(linkId);
    }
  }

  // The moves as one set, journalled, guarded that every one is still the loser's.
  linkStatements.push(...composeLinksMove(db, { junction: "entity", ids: moving, fromId: loserId, toId: survivorId }, linkJournal));
  linkStatements.push(...composeCycleDrops(db, cycleDrops, linkJournal));

  // The other side of each relation whose loser side was dropped names
  // the survivor's link instead, in the same batch (migration 0125).
  let incoming: { deletedIds: string[]; readIds: string[]; keptIds: string[] } | undefined;
  if (repointed.length > 0) {
    const { composeRepoints, linkCollisions, linkCollisionError, linksNaming } = await import("~/lib/pair-merge.server");
    const pointing = new Map<string, any[]>();
    const ids = repointed.map((r) => r.droppedId);
    const pointingRows = await linksNaming(db, ids, tenant.id);
    for (const p of pointingRows) pointing.set(p.relatedTo as string, [...(pointing.get(p.relatedTo as string) ?? []), p]);
    const repoints = composeRepoints(db, repointed, pointing, new Set(ids), user.id, linkJournal.now);
    // A repoint must not leave two links under one key of the unique
    // index; the batch would fail whole and say nothing of which links.
    // The links that could share a key with a moved or repointed link are
    // those read here and those naming a link the repoints name.
    const keptIds = [...new Set(repointed.map((r) => r.keptId))];
    const collisions = linkCollisions(
      [...readLinks, ...pointingRows, ...(await linksNaming(db, keptIds, tenant.id))],
      { entityOf: movedTo, relatedToOf: new Map(repoints.rows.map((r) => [r.id, r.relatedTo])), dropped: new Set(ids) },
    );
    if (collisions.length > 0) {
      const { collision } = await linkCollisionError(db, collisions[0], tenant.id);
      return { ok: false as const, error: "relation_collision" as const, collision };
    }
    // The repoints go first: the foreign key on `related_to` refuses the
    // delete of a link that is still named, so each link naming a dropped
    // one must name the kept one before the drop; nothing has moved yet.
    linkStatements.unshift(...repoints.statements);
    incoming = {
      deletedIds: ids,
      readIds: [...pointing.values()].flat().map((p) => p.id),
      keptIds: [...new Set(repointed.map((r) => r.keptId))],
    };
  }

  // Fold the loser's names into the survivor's variants when requested.
  let survivorVariants = survivor.nameVariants;
  if (addVariants) {
    let existing: string[] = [];
    try {
      existing = JSON.parse(survivor.nameVariants || "[]");
    } catch {
      existing = [];
    }
    let loserVariants: string[] = [];
    try {
      loserVariants = JSON.parse(loser.nameVariants || "[]");
    } catch {
      loserVariants = [];
    }
    const merged = new Set([...existing, loser.displayName, ...loserVariants]);
    survivorVariants = JSON.stringify(Array.from(merged));
  }

  // Links left behind on the loser = this tenant's live links on it minus those
  // actually reassigned or conflict-dropped (not the raw client count,
  // which may contain ids that were skipped as not the loser's).
  const [{ count: loserLinkCount }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(descriptionEntities)
    .where(
      and(
        eq(descriptionEntities.entityId, loserId),
        inArray(descriptionEntities.descriptionId, tenantDescriptions),
      ),
    )
    .all();
  const leftBehind = Math.max(
    0,
    loserLinkCount - movedLinks - droppedLinks.length,
  );

  // The loser's function rows all go to the survivor: a row of a
  // function the survivor does not hold moves, and a row of one it holds
  // fills the held row's empty fields and is deleted. The batch opens
  // with a guard that both records are still unmerged and hold the
  // version and the rows read, and the moves are followed by a guard that the
  // loser holds no rows; an edit between these reads and the batch fails
  // it whole and comes back as the conflict.
  const {
    arrivingEntityFunctions,
    entitiesAsReadGuard,
    entitiesStillAsRead,
    entityLeftWithoutFunctionsGuard,
    nextVersion,
    planFunctionArrivals,
    readEntityFunctionRows,
  } = await import("~/lib/entity-functions.server");
  const loserFunctions = await readEntityFunctionRows(db, loserId);
  const survivorFunctions = await readEntityFunctionRows(db, survivorId);
  const functions = planFunctionArrivals(survivorFunctions, loserFunctions);
  const movedFunctions = functions.moved;
  const asRead = [
    { id: loserId, version: loser.updatedAt, unmerged: true, functionIds: loserFunctions.map((r) => r.id) },
    { id: survivorId, version: survivor.updatedAt, unmerged: true, functionIds: survivorFunctions.map((r) => r.id) },
  ];

  // The entry links: refused before anything is written when a workspace
  // has no access to the survivor or two links on one entry disagree.
  const { planEntryLinkMerge, composeEntryLinkMergePlan, entryLinkMergeLedger, EntryLinkMergeRefusal, ENTRY_LINKS_CHANGED } = await import("~/lib/entry-link-merge.server");
  let entryLinks: Awaited<ReturnType<typeof planEntryLinkMerge>>;
  try {
    entryLinks = await planEntryLinkMerge(db, "entity", loserId, survivorId, { tenant, user, confined: await (await import("~/lib/volunteer.server")).isConfinedVolunteer(db, context) });
  } catch (e) {
    if (e instanceof EntryLinkMergeRefusal) return { ok: false as const, error: "entry_link_refusal" as const, refusal: { code: e.code, ...e.detail } };
    throw e;
  }
  const timestamp = Date.now();
  // Each record's new version is past the one read, whatever the clock,
  // so a save that read it before the merge fails after it.
  const loserVersion = nextVersion(loser.updatedAt, timestamp);
  const survivorVersion = nextVersion(survivor.updatedAt, timestamp);
  // The provenance line's date is the acting member's calendar day.
  const now = formatIsoDateTime(timestamp, requestTimeZone(request)).slice(0, 10);
  const sourceNote = provenanceLine("Merged into", survivor.displayName, survivor.entityCode, now);

  const loserSources = loser.sources ? `${loser.sources}\n${sourceNote}` : sourceNote;
  const { composeJournalEntry } = await import("~/lib/stewardship.server");
  const scope = authorityScope(entities, tenant.federationId, tenant.id);
  const { incomingReferencesAsReadGuard, incomingReferencesStillAsRead } = await import("~/lib/pair-merge.server");
  const { deferForeignKeys } = await import("~/lib/link-writes.server");
  const batch: any[] = [
    // A cycle of dropped links is deleted whole, its foreign keys checked at the commit.
    ...(cycleDrops.length > 0 ? [deferForeignKeys(db)] : []),
    // The cited links are as read: one removed since fails the merge whole.
    evidenceStillLinkedGuard(db, tenant.id, evidence),
    entitiesAsReadGuard(db, asRead),
    // The links naming a link the batch drops are the ones read.
    ...(incoming ? [incomingReferencesAsReadGuard(db, incoming)] : []),
    ...dropGuards,
    ...linkStatements,
    ...arrivingEntityFunctions(db, loserId, survivorId, functions, scope, timestamp),
    entityLeftWithoutFunctionsGuard(db, loserId),
    db
      .update(entities)
      .set({
        mergedInto: survivorId,
        sources: loserSources,
        updatedBy: user.id,
        updatedAt: loserVersion,
      })
      .where(and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, loserId))),
    // The loser's row, shaped as the pair merge shapes it: the pointer
    // and the provenance line. The guard above makes the values read the
    // stored ones.
    composeJournalEntry(db, {
      recordId: loserId,
      recordType: "entity",
      userId: user.id,
      kind: "update",
      diff: {
        mergedInto: { old: loser.mergedInto, new: survivorId },
        sources: { old: loser.sources, new: loserSources },
      },
      note: reason,
      now: timestamp,
    }),
  ];
  // The survivor's version moves on every merge: it publishes the
  // loser's retired codes and current code as its own `former_codes`,
  // and takes its function rows, whether or not names fold.
  batch.push(
    db
      .update(entities)
      .set(
        addVariants
          ? { nameVariants: survivorVariants, updatedBy: user.id, updatedAt: survivorVersion }
          : { updatedBy: user.id, updatedAt: survivorVersion },
      )
      .where(
        and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, survivorId)),
      ),
  );
  // The survivor's row only when its names changed; otherwise only its
  // version moves, which is not journalled.
  if (addVariants && survivorVariants !== survivor.nameVariants) {
    batch.push(
      composeJournalEntry(db, {
        recordId: survivorId,
        recordType: "entity",
        userId: user.id,
        kind: "update",
        diff: { nameVariants: { old: survivor.nameVariants, new: survivorVariants } },
        note: reason,
        now: timestamp,
      }),
    );
  }
  batch.push(
    logAuthorityOperation(db, {
      federationId: tenant.federationId,
      recordType: "entity",
      operation: "merge",
      sourceId: loserId,
      targetId: survivorId,
      userId: user.id,
      detail: { reason, movedLinks, droppedLinks, addVariants, leftBehind, movedFunctions, foldedFunctions: functions.folded, evidence, ...entryLinkMergeLedger(entryLinks) },
    }),
  );

  // The loser's open possible-duplicate, split and query tasks go with it.
  const { composeWithdrawForEntityLinks, composeWithdrawForRecords } = await import("~/lib/tasks/program-withdraw");
  // Every entry link to the record merged away names the survivor.
  batch.push(...composeEntryLinkMergePlan(db, entryLinks));
  batch.push(...composeWithdrawForRecords(db, { recordType: "entity", ids: [loserId], gone: "merged", now: timestamp }));
  // The open queries on the loser's links go before the links move, while they still name it.
  batch.splice(cycleDrops.length > 0 ? 1 : 0, 0, ...composeWithdrawForEntityLinks(db, { entityId: loserId, now: timestamp }));

  // The whole merge, its batch and the reads that tell a refused batch's
  // cause (one per dropped link, and a few more), within what one request
  // may make; otherwise nothing is written.
  if (!fitsInvocation(counter, batch.length + keptLinks.length + MERGE_DIAGNOSIS_READS + REQUEST_MIDDLEWARE_READS)) {
    return { ok: false as const, error: "too_large" as const };
  }

  try {
    await db.batch(batch as any);
  } catch (err) {
    const { isBatchGuardError } = await import("~/lib/batch-guard.server");
    if (isBatchGuardError(err, ENTRY_LINKS_CHANGED)) return { ok: false as const, error: "entry_link_refusal" as const, refusal: { code: "changed" as const } };
    if (!(await evidenceStillLinked(db, tenant.id, evidence))) {
      return { ok: false as const, error: "evidence_stale" as const };
    }
    const { keptLinksHold } = await import("~/lib/link-writes.server");
    const keptHold = await keptLinksHold(db, "entity", keptLinks);
    if (
      keptHold &&
      (await entitiesStillAsRead(db, asRead)) &&
      (!incoming || (await incomingReferencesStillAsRead(db, incoming)))
    ) {
      // A guard refused the batch: answered as the conflict, never raw.
      const { isGuardRefusal } = await import("~/lib/link-writes.server");
      if (!isGuardRefusal(err)) throw err;
    }
    const current = await db
      .select({ updatedAt: entities.updatedAt })
      .from(entities)
      .where(eq(entities.id, loserId))
      .get();
    return {
      ok: false as const,
      error: "conflict" as const,
      modifiedAt: current?.updatedAt ?? loser.updatedAt,
    };
  }
  return redirect(`/admin/entities/${survivorId}`);
}

/** A record's side of the evidence panel: its linked descriptions, as the cards list them. */
function evidenceSide(
  record: { id: string; displayName: string; entityCode: string | null },
  role: "survivor" | "retired",
  cards: LinkedDescriptionCardList,
): EvidenceSide {
  return {
    entityId: record.id,
    name: record.displayName,
    code: record.entityCode ?? undefined,
    role,
    descriptions: cards.cards.map((c) => ({
      id: c.descriptionId,
      code: c.referenceCode,
      date: c.dateExpression ?? c.dateStart,
      title: c.title,
    })),
  };
}

export default function EntityMergeWorkbench({
  loaderData,
}: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { t: te } = useTranslation("entities");
  const actionData = useActionData<typeof action>();
  const { loser, loserCards, survivor, survivorCards, roles } = loaderData;

  const comparisonFields: ComparisonField[] = [
    { key: "displayName", label: te("field.displayName") },
    { key: "entityCode", label: te("field.entityCode") },
    { key: "datesOfExistence", label: te("field.datesOfExistence") },
    { key: "wikidataId", label: te("field.wikidataId") },
    { key: "viafId", label: te("field.viafId") },
    { key: "dbeId", label: te("field.dbeId") },
    { key: "linkCount", label: t("mergeLinksHeading") },
  ];

  const toFields = (
    r: typeof loser | null,
    linkCount: number,
  ): Record<string, string | null> =>
    r
      ? {
          displayName: r.displayName,
          entityCode: r.entityCode,
          datesOfExistence: r.datesOfExistence,
          wikidataId: r.wikidataId,
          viafId: r.viafId,
          dbeId: r.dbeId,
          linkCount: String(linkCount),
        }
      : {};

  const conflictModifiedAt =
    actionData && "error" in actionData && actionData.error === "conflict"
      ? actionData.modifiedAt
      : null;
  const evidenceError =
    actionData && "error" in actionData && isEvidenceError(actionData.error)
      ? t(evidenceErrorKey(actionData.error, evidenceShape(loser.entityType, survivor?.entityType)))
      : null;
  const refusal = evidenceError ??
    (actionData && "error" in actionData && actionData.error === "entry_link_refusal"
      ? entryLinkRefusalMessage(t, actionData.refusal, (code) => entityRoleLabel(roles.labels, code, true))
      : null) ??
    (actionData && "error" in actionData && actionData.error === "relation_collision"
      ? t("mergeErrorRelationCollision", {
          description: actionData.collision.referenceCode,
          entity: actionData.collision.entityCode,
          role: actionData.collision.role ? entityRoleLabel(roles.labels, actionData.collision.role, true) : "",
        })
      : null) ??
    (actionData && "error" in actionData && actionData.error === "too_large" ? t("mergeTooLarge") : null);

  return (
    <MergeWorkbench
      eyebrow={t("mergeEyebrowEntities")}
      basePath="/admin/entities"
      searchEndpoint="/admin/entities"
      loser={{
        id: loser.id,
        name: loser.displayName,
        code: loser.entityCode ?? "",
        fields: toFields(loser, loserCards.totalLinks),
      }}
      loserUpdatedAt={loser.updatedAt}
      survivor={
        survivor
          ? {
              id: survivor.id,
              name: survivor.displayName,
              code: survivor.entityCode ?? "",
              fields: toFields(survivor, survivorCards?.totalLinks ?? 0),
            }
          : null
      }
      loserCards={loserCards}
      survivorCards={survivorCards}
      showAsRecorded
      roleLabel={(role, relationSide) => entityRoleLabel(roles.labels, role, relationSide)}
      placeRoleLabel={(role) => placeRoleLabel(roles.labels, role)}
      comparisonFields={comparisonFields}
      conflictModifiedAt={conflictModifiedAt}
      refusal={refusal}
      evidence={
        survivor && survivorCards
          ? {
              sides: [
                evidenceSide(loser, "retired", loserCards),
                evidenceSide(survivor, "survivor", survivorCards),
              ],
              shape: evidenceShape(loser.entityType, survivor.entityType),
            }
          : null
      }
      t={t}
    />
  );
}

/* @version v0.12.0 */
