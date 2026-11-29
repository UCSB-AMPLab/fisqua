/**
 * Places Admin — Split workbench (full-page)
 *
 * This route is the full-viewport split surface for place authorities
 * (spec §4, handoff surface 2). Every splittable field is assigned
 * Original / Both / New; external identifiers (TGN, HGIS, WHG) are
 * exactly-one- side; coordinates are a deliberate choice rather than
 * the old verbatim copy (spec §2 defect); both halves get distinct
 * names; and linked descriptions are divided by rich context card,
 * grouped by description. The original is updated in place, a new
 * record is inserted, and the required reason lands in the ledger row's
 * `detail.reason`. The original takes a version past the one read,
 * whatever the clock (`nextVersion`), so a save that read it before the
 * split fails after it. The batch opens with a guard that the original
 * is still unmerged and holds the version read, and the original's
 * update is conditioned on that version: a merge or a save that lands
 * between the reads and the batch fails it whole, and the split returns
 * the conflict. A record already merged away is not split.
 *
 * The loader reads the federation's role lists once (`readRolePickers`),
 * and the cards show its labels for the place roles.
 *
 * The new record is written through `composePlaceCreate`, stamped with
 * the person splitting and journalled with a `create` row; the original
 * takes that person as its `updatedBy`.
 *
 * The stewardship journal records the split in its batch: the
 * sibling's `create` row, the original's `update` row of the fields the
 * split changes, under the original's own condition, and an `unlink`
 * and a `link` row for each link moved to the sibling
 * (`composeLinkRepoint`), read from the stored link and written only
 * while the link still points at the original.
 *
 * @version v0.10.0
 */

import { useTranslation } from "react-i18next";
import { placeRoleLabel } from "~/lib/role-options";
import { redirect, useActionData } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import {
  SplitWorkbench,
  type SplitFieldRow,
} from "~/components/admin/split-workbench";
import type { Route } from "./+types/_auth.admin.places.$id.split";
import { pageMeta, heading } from "../lib/page-title";

type Choice = "original" | "both" | "new";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.place?.label,
    heading("authorities:splitHeading"),
    heading("places:title"),
  );
}

export async function loader({ params, context }: Route.LoaderArgs) {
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

  const place = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
    .get();
  if (!place) throw new Response("Not found", { status: 404 });

  const cards = await loadLinkedDescriptionCards(db, {
    recordType: "place",
    ownerId: id,
    displayName: place.displayName,
    tenantId: tenant.id,
  });

  // The role labels come from the federation's lists.
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context);

  return { place, cards, roles };
}

export async function action({ params, request, context }: Route.ActionArgs) {
  const { authorityScope, requireAuthorityMutation } = await import(
    "~/lib/authority-ownership.server"
  );
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq } = await import("drizzle-orm");
  const { places, descriptionPlaces, descriptions } = await import("~/db/schema");
  const { generateUniqueCode } = await import("~/lib/codes.server");
  const { logAuthorityOperation } = await import(
    "~/lib/authority-operations.server"
  );

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");
  const db = drizzle(context.cloudflare.env.DB);
  // The source record's ownership governs the split (see the entity
  // split for the reasoning).
  await requireAuthorityMutation(db, user, tenant, "place", [params.id]);

  const id = params.id;
  const formData = await request.formData();

  const reason = (formData.get("reason") as string)?.trim() || "";
  if (!reason) return { ok: false as const, error: "reason" as const };

  const nameA = (formData.get("nameA") as string)?.trim() || "";
  const nameB = (formData.get("nameB") as string)?.trim() || "";
  if (!nameA || !nameB || nameA === nameB) {
    return { ok: false as const, error: "names" as const };
  }

  let choices: Record<string, Choice> = {};
  try {
    choices = JSON.parse((formData.get("choices") as string) || "{}");
  } catch {
    choices = {};
  }

  let linkIds: string[] = [];
  try {
    linkIds = JSON.parse((formData.get("linkIds") as string) || "[]");
  } catch {
    linkIds = [];
  }
  // Each link once: a posted list that names one twice moves it once and
  // counts it once in the ledger.
  linkIds = Array.isArray(linkIds) ? [...new Set(linkIds.filter((l): l is string => typeof l === "string"))] : [];

  const source = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
    .get();
  if (!source) return { ok: false as const, error: "generic" as const };

  const formUpdatedAt = formData.get("_updatedAt") as string;
  const forceOverwrite = formData.get("_force") === "true";
  if (!forceOverwrite && formUpdatedAt && String(source.updatedAt) !== formUpdatedAt) {
    return { ok: false as const, error: "conflict" as const, modifiedAt: source.updatedAt };
  }
  // A record merged away is not split: its links live on its survivor.
  if (source.mergedInto !== null) {
    return { ok: false as const, error: "conflict" as const, modifiedAt: source.updatedAt };
  }

  let sourceVariants: string[] = [];
  try {
    sourceVariants = JSON.parse(source.nameVariants || "[]");
  } catch {
    sourceVariants = [];
  }

  // Full-assignment enforcement: rebuild the expected field-key set
  // server-side (the same enumerated assignable rows the loader
  // renders) and require every key to carry a valid choice. A missing
  // key rejects — an empty `choices` object must not silently null out
  // the surviving original's fields. External-ID rows are exactly-one-
  // side (spec §4): "both" is rejected for them.
  const threeStateKeys = [
    "coordinates",
    ...sourceVariants.map((_, i) => `variant:${i}`),
  ];
  const twoSidedKeys = ["tgnId", "hgisId", "whgId"];
  for (const key of threeStateKeys) {
    const c = choices[key];
    if (c !== "original" && c !== "both" && c !== "new") {
      return { ok: false as const, error: "unassigned" as const };
    }
  }
  for (const key of twoSidedKeys) {
    const c = choices[key];
    if (c === "both") {
      return { ok: false as const, error: "invalid_choice" as const };
    }
    if (c !== "original" && c !== "new") {
      return { ok: false as const, error: "unassigned" as const };
    }
  }

  const toNew = (key: string) => choices[key] === "new" || choices[key] === "both";
  const toOrig = (key: string) => choices[key] === "original" || choices[key] === "both";
  const origVariants: string[] = [];
  const newVariants: string[] = [];
  sourceVariants.forEach((v, i) => {
    const key = `variant:${i}`;
    if (toOrig(key)) origVariants.push(v);
    if (toNew(key)) newVariants.push(v);
  });

  // Each link must belong to the record BEING SPLIT — a crafted linkId
  // pointing at another record's junction row is skipped, never
  // repointed (the same ownership discipline as the merge action).
  // An empty selection reads nothing, so it is not read. The ledger's
  // movedLinks counts only verified rows.
  let verifiedLinkIds: string[] = [];
  if (linkIds.length > 0) {
    const { inArray, sql } = await import("drizzle-orm");
    const owned = await db
      .select({ id: descriptionPlaces.id })
      .from(descriptionPlaces)
      .where(
        and(
          // One JSON parameter, however many links are selected.
          sql`${descriptionPlaces.id} IN (SELECT value FROM json_each(${JSON.stringify(linkIds)}))`,
          eq(descriptionPlaces.placeId, id),
          // Only links whose description is the request tenant's move.
          inArray(
            descriptionPlaces.descriptionId,
            db
              .select({ id: descriptions.id })
              .from(descriptions)
              .where(eq(descriptions.tenantId, tenant.id)),
          ),
        ),
      )
      .all();
    verifiedLinkIds = owned.map((r) => r.id);
  }

  // The sibling inherits the source's ownership (see the insert below),
  // and with it the agency whose mark goes on its code: the federation's
  // prefix for a shared record, the owning tenant's for an owned one.
  const { resolveAuthorityCodePrefix } = await import("~/lib/codes.server");
  const newCode = await generateUniqueCode(
    db,
    await resolveAuthorityCodePrefix(
      db,
      "place",
      tenant.federationId,
      source.tenantId,
    ),
    places,
    places.placeCode,
  );
  const newId = crypto.randomUUID();
  const timestamp = Date.now();
  const { nextVersion } = await import("~/lib/record-version.server");
  const { composePlaceCreate } = await import("~/lib/authority-create.server");
  const { sql } = await import("drizzle-orm");
  // The batch runs only while the original is unmerged and holds the
  // version read, and each link the split moves still points at it: a
  // merge or a save that lands between these reads and the batch, or an
  // unlink of a link chosen to move (which leaves the place's version
  // alone), fails it whole (`json()` of text that is not JSON raises),
  // and the split returns the conflict. The link ids go as one JSON
  // parameter.
  const unmergedAtVersion = sql`EXISTS (SELECT 1 FROM ${places} WHERE ${places.id} = ${id} AND ${places.updatedAt} = ${source.updatedAt} AND ${places.mergedInto} IS NULL)`;
  const linksStillOnPlace = sql`NOT EXISTS (
    SELECT 1 FROM json_each(${JSON.stringify(verifiedLinkIds)}) r
    WHERE NOT EXISTS (
      SELECT 1 FROM ${descriptionPlaces}
      WHERE ${descriptionPlaces.id} = r.value AND ${descriptionPlaces.placeId} = ${id}
    )
  )`;
  const stillAsRead = sql`${unmergedAtVersion} AND ${linksStillOnPlace}`;
  const asRead = db
    .select({
      asRead: sql<number>`CASE WHEN ${stillAsRead} THEN 1 ELSE json('the place or its links changed since they were read') END`,
    })
    .from(sql`(SELECT 1)`);

  // The original's fields after the split, without the stamp and the
  // version, which the journal leaves out.
  const originalFields = {
    label: nameA,
    displayName: nameA,
    nameVariants: JSON.stringify(origVariants),
    latitude: toOrig("coordinates") ? source.latitude : null,
    longitude: toOrig("coordinates") ? source.longitude : null,
    coordinatePrecision: toOrig("coordinates") ? source.coordinatePrecision : null,
    tgnId: choices.tgnId === "original" ? source.tgnId : null,
    hgisId: choices.hgisId === "original" ? source.hgisId : null,
    whgId: choices.whgId === "original" ? source.whgId : null,
  };
  const originalWhere = and(
    authorityScope(places, tenant.federationId, tenant.id),
    eq(places.id, id),
    eq(places.updatedAt, source.updatedAt),
  )!;
  const { computeDiff, composeGuardedJournalEntry } = await import("~/lib/stewardship.server");
  const { composeLinkRepoint } = await import("~/lib/link-writes.server");
  const originalDiff = computeDiff(source as unknown as Record<string, unknown>, originalFields);

  const batch = [
    asRead,
    // The new record, stamped with the person splitting, and its create row.
    ...composePlaceCreate(db, {
      federationId: tenant.federationId,
      // The sibling inherits the source's ownership rather than the
      // federation's minting default, so both halves of a split stay
      // under the same mutation rule.
      tenantId: source.tenantId,
      id: newId,
      placeCode: newCode,
      label: nameB,
      displayName: nameB,
      placeType: source.placeType,
      nameVariants: JSON.stringify(newVariants),
      parentId: source.parentId,
      latitude: toNew("coordinates") ? source.latitude : null,
      longitude: toNew("coordinates") ? source.longitude : null,
      coordinatePrecision: toNew("coordinates") ? source.coordinatePrecision : null,
      mergedInto: null,
      tgnId: choices.tgnId === "new" ? source.tgnId : null,
      hgisId: choices.hgisId === "new" ? source.hgisId : null,
      whgId: choices.whgId === "new" ? source.whgId : null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }, { userId: user.id, now: timestamp }),
    // The original, renamed and keeping the fields assigned to it, with
    // its journal row just before it, under its own condition.
    ...(originalDiff
      ? [
          composeGuardedJournalEntry(
            db,
            { recordId: id, recordType: "place", userId: user.id, kind: "update", diff: originalDiff, note: reason, now: timestamp },
            sql`EXISTS (SELECT 1 FROM ${places} WHERE ${originalWhere})`,
          ),
        ]
      : []),
    db
      .update(places)
      .set({
        ...originalFields,
        updatedBy: user.id,
        // Past the version read, whatever the clock, so a save that read
        // the original before the split fails after it.
        updatedAt: nextVersion(source.updatedAt, timestamp),
      })
      .where(originalWhere),
    // Each link moves to the sibling only while it still points at the
    // original, journalled as `unlink` + `link`.
    ...verifiedLinkIds.flatMap((linkId) =>
      composeLinkRepoint(db, { junction: "place", linkId, fromId: id, toId: newId }, { userId: user.id, now: timestamp }),
    ),
    logAuthorityOperation(db, {
      federationId: tenant.federationId,
      recordType: "place",
      operation: "split",
      sourceId: id,
      targetId: newId,
      userId: user.id,
      detail: { reason, choices, movedLinks: verifiedLinkIds.length, nameA, nameB },
    }),
  ];

  try {
    await db.batch(batch as any);
  } catch (err) {
    const check = await db
      .select({ asRead: sql<number>`CASE WHEN ${stillAsRead} THEN 1 ELSE 0 END` })
      .from(sql`(SELECT 1)`)
      .get();
    if (check?.asRead === 1) throw err;
    const current = await db
      .select({ updatedAt: places.updatedAt })
      .from(places)
      .where(eq(places.id, id))
      .get();
    return {
      ok: false as const,
      error: "conflict" as const,
      modifiedAt: current?.updatedAt ?? source.updatedAt,
    };
  }

  return redirect(`/admin/places/${id}`);
}

export default function PlaceSplitWorkbench({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { t: tp } = useTranslation("places");
  const actionData = useActionData<typeof action>();
  const { place, cards, roles } = loaderData;

  const coordValue =
    place.latitude != null && place.longitude != null
      ? `${place.latitude}, ${place.longitude}`
      : null;

  const fieldRows: SplitFieldRow[] = [
    { key: "coordinates", label: tp("field.latitude"), value: coordValue, mode: "three" },
    { key: "tgnId", label: tp("field.tgnId"), value: place.tgnId, mode: "twoSided" },
    { key: "hgisId", label: tp("field.hgisId"), value: place.hgisId, mode: "twoSided" },
    { key: "whgId", label: tp("field.whgId"), value: place.whgId, mode: "twoSided" },
  ];

  let variants: string[] = [];
  try {
    variants = JSON.parse(place.nameVariants || "[]");
  } catch {
    variants = [];
  }
  const nameVariantRows: SplitFieldRow[] = variants.map((v, i) => ({
    key: `variant:${i}`,
    label: `${tp("field.nameVariants")}: ${v}`,
    value: null,
    mode: "three",
  }));

  const conflictModifiedAt =
    actionData && "error" in actionData && actionData.error === "conflict"
      ? actionData.modifiedAt
      : null;

  return (
    <SplitWorkbench
      eyebrow={t("mergeEyebrowPlaces")}
      record={place.displayName}
      recordCode={place.placeCode ?? ""}
      cards={cards}
      showAsRecorded={false}
      roleLabel={(role) => placeRoleLabel(roles.labels, role)}
      placeRoleLabel={(role) => placeRoleLabel(roles.labels, role)}
      fieldRows={fieldRows}
      nameVariantRows={nameVariantRows}
      initialName={place.displayName}
      nameLabel={tp("field.displayName")}
      recordUpdatedAt={place.updatedAt}
      conflictModifiedAt={conflictModifiedAt}
      t={t}
    />
  );
}

// @version v0.10.0
