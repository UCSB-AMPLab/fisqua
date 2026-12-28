/**
 * Places Admin — Merge workbench (full-page)
 *
 * This route is the full-viewport merge surface for place authorities
 * (spec §4, handoff surface 1), the place counterpart of the entities
 * merge workbench. The `:id` record is merged away; the survivor arrives
 * via `?survivor=<id>`. Places carry no free-text `sources` note field,
 * so the ledger row (with the required `detail.reason`) is the sole
 * durable record of the merge.
 *
 * Gated on the `authorities` capability; the mutation follows the
 * authority ownership rule (migration 0067): no steward needed when this
 * tenant owns both sides of the pair, steward-gated otherwise.
 *
 * Both merge sides load rich linked-description context cards
 * (`loadLinkedDescriptionCards`); the survivor's cards are read-only.
 *
 * The survivor's `updated_at` is set on every merge, even when no names
 * fold, since the survivor publishes the loser's retired codes and
 * current code among its own former codes. Each side's version moves past the one it holds,
 * whatever the clock. A pair either side of which has been merged away
 * since the workbench opened is refused with the conflict response, and
 * nothing is written: the action checks the rows it reads, and the batch
 * opens with a guard that fails it whole when either is merged, or saved,
 * by the time it writes.
 *
 * The loader reads the federation's role lists once (`readRolePickers`),
 * and the cards show its labels for the place roles.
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
 * The batch runs only while both places are unmerged and hold the
 * versions read, so a save of either since the read returns the
 * conflict, as in the entity merge. The stewardship journal records the
 * merge in the same batch: each link moved is an `unlink` and a `link`
 * row, the moves made as one set after a guard that every link chosen
 * is still the loser's (`composeLinksMove`; a link gone since the read
 * refuses the merge as a conflict), each link dropped an `unlink` row
 * (`composeLinkDrop`), read from the stored link and written only while
 * the link is still the loser's; the loser's pointer, and the
 * survivor's folded names when they change, are `update` rows with the
 * steward's note.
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
import { placeRoleLabel } from "~/lib/role-options";
import { redirect, useActionData } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import {
  MergeWorkbench,
  type ComparisonField,
} from "~/components/admin/merge-workbench";
import type { Route } from "./+types/_auth.admin.places.$id.merge";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.loser?.label,
    heading("authorities:mergeHeading"),
    heading("places:title"),
  );
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq } = await import("drizzle-orm");
  const { places } = await import("~/db/schema");
  const { loadLinkedDescriptionCards } = await import(
    "~/lib/authority-linked-context.server"
  );

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const db = drizzle(context.cloudflare.env.DB);
  const id = params.id;
  const survivorId = new URL(request.url).searchParams.get("survivor");

  const loser = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
    .get();
  if (!loser) throw new Response("Not found", { status: 404 });

  const loserCards = await loadLinkedDescriptionCards(db, {
    recordType: "place",
    ownerId: id,
    displayName: loser.displayName,
    tenantId: tenant.id,
  });

  let survivor: typeof loser | null = null;
  let survivorCards: Awaited<ReturnType<typeof loadLinkedDescriptionCards>> | null =
    null;
  if (survivorId) {
    survivor =
      (await db
        .select()
        .from(places)
        .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, survivorId)))
        .get()) ?? null;
    if (survivor) {
      survivorCards = await loadLinkedDescriptionCards(db, {
        recordType: "place",
        ownerId: survivorId,
        displayName: survivor.displayName,
        tenantId: tenant.id,
      });
    }
  }

  // The role labels come from the federation's lists.
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context);

  return { loser, loserCards, survivor, survivorCards, roles };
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
  const { places, descriptionPlaces, descriptions } = await import("~/db/schema");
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
  const reason = (formData.get("reason") as string)?.trim() || "";
  if (!reason) return { ok: false as const, error: "reason" as const };

  const loserId = (formData.get("loserId") as string) || params.id;
  const survivorId = formData.get("survivorId") as string;
  if (!survivorId) return { ok: false as const, error: "survivor" as const };
  // A record merged into itself would lose every link as its own collision.
  if (survivorId === loserId) return { ok: false as const, error: "entry_link_refusal" as const, refusal: { code: "self_merge" as const } };

  // Pair rule (see the entity merge): both sides must be this tenant's
  // own for the steward gate to be skipped.
  await requireAuthorityMutation(db, user, tenant, "place", [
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
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, survivorId)))
    .get();
  const loser = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, loserId)))
    .get();
  if (!survivor || !loser) return { ok: false as const, error: "generic" as const };
  // Neither side may have been merged away since the workbench opened: a
  // survivor merged into another record would take the loser's links and
  // codes off the published set, and a loser merged already has nothing
  // left to give. The reload shows the pair as it now stands.
  if (survivor.mergedInto || loser.mergedInto) {
    return {
      ok: false as const,
      error: "conflict" as const,
      modifiedAt: survivor.mergedInto ? survivor.updatedAt : loser.updatedAt,
    };
  }

  const formUpdatedAt = formData.get("_updatedAt") as string;
  const forceOverwrite = formData.get("_force") === "true";
  if (!forceOverwrite && formUpdatedAt && String(loser.updatedAt) !== formUpdatedAt) {
    return { ok: false as const, error: "conflict" as const, modifiedAt: loser.updatedAt };
  }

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
  let movedLinks = 0;
  // Each move and drop journals itself, read from the stored link at its
  // point in the batch, and only while the link is still the loser's
  // (`link-writes.server.ts`).
  const { composeLinkDrop, composeLinksMove } = await import("~/lib/link-writes.server");
  const linkJournal = { userId: user.id, now: Date.now() };
  // The survivor's link each drop keeps in its place, as read.
  const keptLinks: Array<import("~/lib/link-writes.server").KeptLink> = [];
  // The selected links and the survivor's links on their descriptions, in two reads however many are selected.
  const selected = linkIds.length
    ? await db
        .select()
        .from(descriptionPlaces)
        .where(
          and(
            sql`${descriptionPlaces.id} IN (SELECT value FROM json_each(${JSON.stringify(linkIds)}))`,
            eq(descriptionPlaces.placeId, loserId),
            inArray(descriptionPlaces.descriptionId, tenantDescriptions),
          ),
        )
        .all()
    : [];
  const selectedById = new Map(selected.map((l) => [l.id, l]));
  const onDescriptions = [...new Set(selected.map((l) => l.descriptionId))];
  const survivorLinks = onDescriptions.length
    ? await db
        .select({ id: descriptionPlaces.id, descriptionId: descriptionPlaces.descriptionId, role: descriptionPlaces.role })
        .from(descriptionPlaces)
        .where(and(eq(descriptionPlaces.placeId, survivorId), sql`${descriptionPlaces.descriptionId} IN (SELECT value FROM json_each(${JSON.stringify(onDescriptions)}))`))
        .orderBy(descriptionPlaces.id)
        .all()
    : [];
  // Every link chosen must still be the loser's: a merge never moves fewer than were chosen.
  if (selected.length !== new Set(linkIds).size) {
    return { ok: false as const, error: "conflict" as const, modifiedAt: loser.updatedAt };
  }
  const moving: string[] = [];
  for (const linkId of linkIds) {
    const link = selectedById.get(linkId);
    if (!link) continue;
    const conflict = survivorLinks.find((k) => k.descriptionId === link.descriptionId && k.role === link.role);
    if (conflict) {
      droppedLinks.push(link);
      const kept = { id: conflict.id, recordId: survivorId, descriptionId: link.descriptionId, role: link.role, donorId: linkId, donorRecordId: loserId };
      keptLinks.push(kept);
      linkStatements.push(...composeLinkDrop(db, { junction: "place", kept }, linkJournal));
    } else {
      movedLinks += 1;
      moving.push(linkId);
    }
  }
  // The moves as one set, journalled, guarded that every one is still the loser's.
  linkStatements.push(...composeLinksMove(db, { junction: "place", ids: moving, fromId: loserId, toId: survivorId }, linkJournal));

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
    survivorVariants = JSON.stringify(
      Array.from(new Set([...existing, loser.displayName, ...loserVariants])),
    );
  }

  // Links left behind = the loser's live links minus those actually
  // reassigned or conflict-dropped (not the raw client count).
  const [{ count: loserLinkCount }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(descriptionPlaces)
    .where(
      and(
        eq(descriptionPlaces.placeId, loserId),
        inArray(descriptionPlaces.descriptionId, tenantDescriptions),
      ),
    )
    .all();
  const leftBehind = Math.max(
    0,
    loserLinkCount - movedLinks - droppedLinks.length,
  );

  // The entry links: refused before anything is written when a workspace
  // has no access to the survivor or two links on one entry disagree.
  const { planEntryLinkMerge, composeEntryLinkMergePlan, entryLinkMergeLedger, EntryLinkMergeRefusal, ENTRY_LINKS_CHANGED } = await import("~/lib/entry-link-merge.server");
  let entryLinks: Awaited<ReturnType<typeof planEntryLinkMerge>>;
  try {
    entryLinks = await planEntryLinkMerge(db, "place", loserId, survivorId, { tenant, user, confined: await (await import("~/lib/volunteer.server")).isConfinedVolunteer(db, context) });
  } catch (e) {
    if (e instanceof EntryLinkMergeRefusal) return { ok: false as const, error: "entry_link_refusal" as const, refusal: { code: e.code, ...e.detail } };
    throw e;
  }
  const timestamp = Date.now();
  // Each record's new version is past the one it holds, whatever the
  // clock, so a save that read it before the merge fails after it.
  const { nextVersionSql } = await import("~/lib/record-version.server");
  // The batch opens with a guard that both records are still unmerged
  // and hold the versions read when it writes: `json()` of text that is
  // not JSON raises the error that fails the batch, and D1 runs a batch
  // as one transaction, so a merge or a save that lands between the
  // reads above and this batch leaves nothing of it written, and the
  // journal's `old` values are the ones overwritten.
  const asRead = (placeId: string, version: number) =>
    sql`EXISTS (SELECT 1 FROM ${places} WHERE ${places.id} = ${placeId} AND ${places.mergedInto} IS NULL AND ${places.updatedAt} = ${version})`;
  const bothAsReadGuard = db
    .select({
      asRead: sql<number>`CASE WHEN ${asRead(loserId, loser.updatedAt)} AND ${asRead(survivorId, survivor.updatedAt)} THEN 1 ELSE json('a place changed since it was read') END`,
    })
    .from(sql`(SELECT 1)`);
  const { composeJournalEntry } = await import("~/lib/stewardship.server");
  const batch: any[] = [
    bothAsReadGuard,
    ...linkStatements,
    db
      .update(places)
      .set({ mergedInto: survivorId, updatedBy: user.id, updatedAt: nextVersionSql(places.updatedAt, timestamp) })
      .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, loserId))),
    composeJournalEntry(db, {
      recordId: loserId,
      recordType: "place",
      userId: user.id,
      kind: "update",
      diff: { mergedInto: { old: loser.mergedInto, new: survivorId } },
      note: reason,
      now: timestamp,
    }),
  ];
  // The survivor's version moves on every merge, since it publishes the
  // loser's retired codes and current code as its own `former_codes`,
  // whether or not names fold; its row is written only when its names
  // change.
  batch.push(
    db
      .update(places)
      .set(
        addVariants
          ? { nameVariants: survivorVariants, updatedBy: user.id, updatedAt: nextVersionSql(places.updatedAt, timestamp) }
          : { updatedBy: user.id, updatedAt: nextVersionSql(places.updatedAt, timestamp) },
      )
      .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, survivorId))),
  );
  if (addVariants && survivorVariants !== survivor.nameVariants) {
    batch.push(
      composeJournalEntry(db, {
        recordId: survivorId,
        recordType: "place",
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
      recordType: "place",
      operation: "merge",
      sourceId: loserId,
      targetId: survivorId,
      userId: user.id,
      detail: { reason, movedLinks, droppedLinks, addVariants, leftBehind, ...entryLinkMergeLedger(entryLinks) },
    }),
  );

  // The loser's open possible-duplicate, split and query tasks go with it.
  const { composeWithdrawForRecords } = await import("~/lib/tasks/program-withdraw");
  // Every entry link to the record merged away names the survivor.
  batch.push(...composeEntryLinkMergePlan(db, entryLinks));
  batch.push(...composeWithdrawForRecords(db, { recordType: "place", ids: [loserId], gone: "merged", now: timestamp }));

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
    // The guard failed when either record is now merged away or holds
    // another version: the same conflict as when the reads found it so.
    const now = await db
      .select({ id: places.id, mergedInto: places.mergedInto, updatedAt: places.updatedAt })
      .from(places)
      .where(and(authorityScope(places, tenant.federationId, tenant.id), inArray(places.id, [survivorId, loserId])))
      .all();
    const read = new Map([[loserId, loser.updatedAt], [survivorId, survivor.updatedAt]]);
    const changed = now.find((p) => p.mergedInto !== null || p.updatedAt !== read.get(p.id));
    const { keptLinksHold } = await import("~/lib/link-writes.server");
    if (!changed && !(await keptLinksHold(db, "place", keptLinks))) {
      return { ok: false as const, error: "conflict" as const, modifiedAt: loser.updatedAt };
    }
    if (!changed) {
      // A guard refused the batch: answered as the conflict, never raw.
      const { isGuardRefusal } = await import("~/lib/link-writes.server");
      if (!isGuardRefusal(err)) throw err;
      return { ok: false as const, error: "conflict" as const, modifiedAt: loser.updatedAt };
    }
    return { ok: false as const, error: "conflict" as const, modifiedAt: changed.updatedAt };
  }
  return redirect(`/admin/places/${survivorId}`);
}

export default function PlaceMergeWorkbench({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { t: tp } = useTranslation("places");
  const actionData = useActionData<typeof action>();
  const { loser, loserCards, survivor, survivorCards, roles } = loaderData;

  const coords = (r: typeof loser | null) =>
    r && r.latitude != null && r.longitude != null
      ? `${r.latitude}, ${r.longitude}`
      : "";

  const comparisonFields: ComparisonField[] = [
    { key: "displayName", label: tp("field.displayName") },
    { key: "placeCode", label: tp("field.placeCode") },
    { key: "coordinates", label: tp("field.latitude") },
    { key: "tgnId", label: tp("field.tgnId") },
    { key: "hgisId", label: tp("field.hgisId") },
    { key: "whgId", label: tp("field.whgId") },
    { key: "linkCount", label: t("mergeLinksHeading") },
  ];

  const toFields = (
    r: typeof loser | null,
    linkCount: number,
  ): Record<string, string | null> =>
    r
      ? {
          displayName: r.displayName,
          placeCode: r.placeCode,
          coordinates: coords(r),
          tgnId: r.tgnId,
          hgisId: r.hgisId,
          whgId: r.whgId,
          linkCount: String(linkCount),
        }
      : {};

  const conflictModifiedAt =
    actionData && "error" in actionData && actionData.error === "conflict"
      ? actionData.modifiedAt
      : null;
  const refusal =
    actionData && "error" in actionData && actionData.error === "entry_link_refusal"
      ? entryLinkRefusalMessage(t, actionData.refusal, (code) => placeRoleLabel(roles.labels, code))
      : actionData && "error" in actionData && actionData.error === "too_large"
        ? t("mergeTooLarge")
        : null;

  return (
    <MergeWorkbench
      eyebrow={t("mergeEyebrowPlaces")}
      basePath="/admin/places"
      searchEndpoint="/admin/places"
      loser={{
        id: loser.id,
        name: loser.displayName,
        code: loser.placeCode ?? "",
        fields: toFields(loser, loserCards.totalLinks),
      }}
      loserUpdatedAt={loser.updatedAt}
      refusal={refusal}
      survivor={
        survivor
          ? {
              id: survivor.id,
              name: survivor.displayName,
              code: survivor.placeCode ?? "",
              fields: toFields(survivor, survivorCards?.totalLinks ?? 0),
            }
          : null
      }
      loserCards={loserCards}
      survivorCards={survivorCards}
      showAsRecorded={false}
      roleLabel={(role) => placeRoleLabel(roles.labels, role)}
      placeRoleLabel={(role) => placeRoleLabel(roles.labels, role)}
      comparisonFields={comparisonFields}
      conflictModifiedAt={conflictModifiedAt}
      t={t}
    />
  );
}

// @version v0.12.0
