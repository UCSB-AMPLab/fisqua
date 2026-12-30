/**
 * Places Admin — record detail (two-column redesign)
 *
 * This route is the authority record page for a single place (spec §5
 * redesign, mockup 2026-07-11): a ~420px left column carries the record
 * itself — Identity, Geography (the shipped map preview ALWAYS on
 * screen; the shipped coordinate editor plus a geocoding search in edit
 * mode), and Linked open data (TGN/HGIS/WHG as external links) — while
 * the right column serves the linked descriptions as a WORKLIST:
 * server-side search over title/reference code (`?dq=`), role pills
 * with real GROUP BY counts (spec §11's per-record role filter), sort
 * by date/title/reference code, and honest offset pagination with a
 * user-selectable page size (25/50/100). The loader ships ONE filtered
 * page, never the whole link set. Narrow screens stack record-first.
 *
 * Edit swaps the left column to the existing inline form in place —
 * same fields, same autosave drafts, same optimistic lock, the
 * coordinate editor replacing the preview — without remounting the
 * right column. Merge and split live on their own workbench routes;
 * this action handles update/delete/autosave and the description-link
 * intents. An update writes only the editable fields the request
 * carries; a column the form does not edit (legacy_ids, place_code,
 * fclass, merged_into) keeps its stored value, and a blank field whose
 * stored value is already blank is left as stored.
 *
 * Authority scope is the federation (migrations 0045-0048). Every
 * read/update/delete of `places` is filtered by `tenant.federationId`.
 * The description-search subquery stays `tenant.id`-scoped
 * (descriptions remain tenant-scoped). Migration 0067 narrowed that scope one level:
 * the filter is now `authorityScope(...)`, the federation plus the
 * ownership arm (shared records, or this tenant's own), spelt out at
 * each query site. Nothing changes while every record is shared.
 *
 * The header's "Add to handlist" is the browse-time half of how a
 * handlist gets built: one record at a time, through the same
 * type-matched picker the search page's selection bar opens. It offers
 * only handlists that hold places, and it reports the resulting count
 * rather than a bare "Added".
 *
 * A save's UPDATE runs only while the record holds the version the
 * save read, so a save that another lands between the version check and
 * the write changes nothing, logs nothing and gets the conflict
 * response. A successful save returns the new version, and the form
 * submits the version its field values were loaded from
 * (`useFormVersion`), which a loader revalidation does not move.
 *
 * After an edit conflict, the overwrite resubmits the editor's fields
 * with `_force=true`. A forced update that carries none of the editable
 * fields is refused, and a save deletes the autosaved draft only when
 * it carried fields.
 *
 * A hard delete runs only while the record holds the version the
 * delete read and no record names it in `merged_into`: a record others
 * were merged into is refused (`merge_survivor`), and one changed
 * between the delete's reads and its batch gets the conflict response.
 * The batch opens with a guard on both, so a merge or a save that lands
 * between the reads and the batch fails it whole.
 *
 * The loader reads the federation's role lists once (`readRolePickers`).
 * The link dialogs offer its approved place roles, the worklist and the
 * context cards show its labels, and the worklist's role filter takes
 * any code its place roles hold.
 *
 * The link actions write a role only while the federation's list
 * approves it, checked inside the INSERT or UPDATE
 * (`link-roles.server.ts`); an edit may keep the link's current code
 * even when the list has deprecated it, and a refused role gets the
 * generic refusal.
 *
 * Every link this page makes, edits, reorders or removes leaves its
 * `link` or `unlink` row in the journal, in the batch of the write and
 * read from the stored junction row, so a write the database refuses
 * leaves no row (`composeStoredLinkJournal`).
 *
 * A save stamps `updatedBy` with the editor (migration 0137); the stamp
 * is attribution, not content, and is left out of the save's diff.
 *
 * A save's `update` row of the stewardship journal, the fields it
 * changed with the commit note, goes in the batch of the save, just
 * before the UPDATE and under the UPDATE's own condition, so a refused
 * save leaves no row.
 *
 * A record that an entry in the project description editor names is not
 * deleted (`has_entries`): the delete counts every workspace's entry
 * links first, and the page disables Delete while any exist.
 *
 * A hard delete writes the `delete` row of the stewardship journal,
 * every field the record had, beside the ledger row, in the batch of
 * the delete and under its condition, so a refused delete leaves none.
 *
 * Read, not edited, a passage selected in one of the place's name or
 * note fields raises a query (`RaiseQueryArea`) when the workspace has
 * the work system and authorities on.
 *
 * With the work system on, "Make a task" in the header actions files a
 * split task on the record, or a possible-duplicate task on it and the
 * record whose code is given (`MakeTaskMenu`). A delete withdraws the
 * record's open possible-duplicate, split and query tasks in its batch,
 * with the note "Record deleted".
 *
 * A shared record that the person cannot change offers "Propose a change"
 * (`ProposeChangeWindow`, intent `propose_change`), which files a
 * record proposal for the federation's stewards. A save goes through
 * `composeAuthorityUpdate`. The Geography edit uses the map's centre
 * pin and records the radius of uncertainty and the written location.
 *
 * @version v0.12.0
 */

import { PendingProposals } from "~/components/authorities/pending-proposals";
import { ProposeChangeWindow } from "~/components/authorities/propose-change-window";
import { useCorrectionSelection } from "~/components/authorities/correction-selection";
import { MakeTaskMenu } from "~/components/admin/make-task-menu";
import { RaiseQueryArea } from "~/components/queries/raise-query";
import { useState, useEffect } from "react";
import { Form, useActionData, redirect } from "react-router";
import { useTranslation } from "react-i18next";
import { MapPin } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { useFormatters } from "~/lib/use-formatters";
import { StatusBand } from "~/components/admin/status-band";
import {
  PlaceMapPreview,
  CoordinateMapEditor,
  NoCoordinatesWell,
} from "~/components/admin/place-maps";
import { NameVariantInput } from "~/components/forms/name-variant-input";
import { LodLinkField, SERVICE_URLS } from "~/components/forms/lod-link-field";
import { DraftsBanner } from "~/components/admin/drafts-banner";
import {
  AdminBreadcrumb,
  AuthorityDetailHeader,
} from "~/components/admin/authority-detail-header";
import { HandlistPicker } from "~/components/handlists/handlist-picker";
import { ConflictDialog } from "~/components/admin/conflict-dialog";
import { useAutosaveDraft } from "~/components/admin/use-autosave-draft";
import { useFormVersion, useRecordEditMode } from "~/lib/use-form-version";
import { FieldDisplay } from "~/components/admin/field-display";
import { EditField } from "~/components/admin/edit-field";
import {
  TwoColumnDetail,
  DetailCard,
  VariantChips,
  NotesCards,
  NotesEditFields,
} from "~/components/admin/authority-detail-layout";
import { LinkedDescriptionsWorklist } from "~/components/admin/linked-descriptions-worklist";
import { GeocodeSearch } from "~/components/admin/geocode-search";
import { precisionAfterRadius, radiusAfterPrecision } from "~/components/admin/map-centre";
import { RadiusKmInput } from "~/components/authorities/radius-km-input";
import { CoordinateInput } from "~/components/authorities/coordinate-input";
import { parseDecimal, parseRadiusMetres } from "~/lib/radius";
import { parseWorklistParams } from "~/lib/worklist-params";
import {
  PLACE_TYPES,
  type PLACE_ROLES,
  COORDINATE_PRECISIONS,
} from "~/lib/validation/enums";
import { placeRoleLabel } from "~/lib/role-options";
import type { Route } from "./+types/_auth.admin.places.$id";
import type { BatchItem } from "drizzle-orm/batch";
import { pageMeta, heading } from "../lib/page-title";

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.place?.label,
    heading("places:title"),
  );
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq, or, like, asc, sql } = await import("drizzle-orm");
  const { places, descriptionPlaces, descriptions, repositories } =
    await import("~/db/schema");

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const id = params.id;

  const place = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
    .get();

  if (!place) {
    throw new Response("Not found", { status: 404 });
  }

  // Click-to-unfold context card (spec §5 worklist enhancement):
  // fetched on demand by junction id, never eager-loaded for the page.
  // Ownership is enforced in the helper — a junction id belonging to
  // another place resolves to null (an IDOR surface), so the response
  // carries `card: null` rather than a foreign record's scope text.
  const cardUrl = new URL(request.url);
  const cardJunctionId = cardUrl.searchParams.get("card");
  if (cardJunctionId) {
    // "Show all" (`&full=1`): the full OCR transcript for that junction,
    // fetched only on that click — never eager-shipped (transcripts reach
    // 89 KB). Ownership is enforced in the helper identically to the card.
    if (cardUrl.searchParams.get("full") === "1") {
      const { loadJunctionOcrText } = await import(
        "~/lib/authority-linked-context.server"
      );
      const ocrFull = await loadJunctionOcrText(db, {
        recordType: "place",
        ownerId: id,
        junctionId: cardJunctionId,
        tenantId: tenant.id,
      });
      // A link that is not this record's, or whose description is not
      // this tenant's, has no transcript to show.
      if (ocrFull === null) throw new Response("Not found", { status: 404 });
      return Response.json({ ocrFull });
    }
    const { loadLinkedDescriptionCard } = await import(
      "~/lib/authority-linked-context.server"
    );
    const card = await loadLinkedDescriptionCard(db, {
      recordType: "place",
      ownerId: id,
      displayName: place.displayName,
      junctionId: cardJunctionId,
      tenantId: tenant.id,
    });
    return Response.json({ card });
  }

  // This tenant's link total — drives the header count and the
  // delete-blocked affordance. The delete action still counts every
  // tenant's links before it deletes, and refuses while any remain.
  const [{ count: descLinkCount }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(descriptionPlaces)
    .innerJoin(descriptions, eq(descriptionPlaces.descriptionId, descriptions.id))
    .where(and(eq(descriptionPlaces.placeId, id), eq(descriptions.tenantId, tenant.id)))
    .all();

  // Entry links in every workspace: the record is not deleted while an entry names it.
  const { countRecordEntryLinks } = await import("~/lib/entry-links.server");
  const entryLinkCount = await countRecordEntryLinks(db, "place", id);

  // ---- Linked-descriptions worklist (spec §5 redesign; round-3 filters) ----
  const sp = new URL(request.url).searchParams;
  const wl = parseWorklistParams(sp);
  // The federation's role pickers and labels, read once. A role param
  // its place roles do not hold is ignored, never an empty worklist.
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context);
  const role =
    wl.role && Object.hasOwn(roles.labels.place, wl.role)
      ? (wl.role as (typeof PLACE_ROLES)[number])
      : null;

  // The record's OWN repository ids (unfiltered): drives repo-pill
  // progressive disclosure (shown only when the links span > 1 repo) and
  // validates the `?repo=` param — an id that is not one of the record's
  // is ignored, never an empty worklist. Keyed by id, not label.
  const recordRepoRows = await db
    .select({ repositoryId: descriptions.repositoryId })
    .from(descriptionPlaces)
    .innerJoin(
      descriptions,
      eq(descriptionPlaces.descriptionId, descriptions.id),
    )
    .where(and(eq(descriptionPlaces.placeId, id), eq(descriptions.tenantId, tenant.id)))
    .groupBy(descriptions.repositoryId)
    .all();
  const recordRepoIds = new Set(recordRepoRows.map((r) => r.repositoryId));
  const repoSpan = recordRepoIds.size;
  const repo = wl.repo && recordRepoIds.has(wl.repo) ? wl.repo : null;

  // Search predicate over the joined description (title + reference
  // code), shared by the counts, the filtered total, and the page.
  // A shared record can be linked from several tenants' descriptions;
  // every list, count and card here reads only the request tenant's.
  const dqConditions: any[] = [
    eq(descriptionPlaces.placeId, id),
    eq(descriptions.tenantId, tenant.id),
  ];
  if (wl.dq) {
    const pat = `%${wl.dq}%`;
    dqConditions.push(
      or(
        like(descriptions.title, pat),
        like(descriptions.referenceCode, pat),
      )!,
    );
  }

  // Cross-honest counts (spec §3): role counts are computed under the
  // search AND the repository filter; repo counts under the search AND
  // the role filter — each pill shows what selecting it would yield given
  // everything else already chosen.
  const roleCountConditions = repo
    ? [...dqConditions, eq(descriptions.repositoryId, repo)]
    : dqConditions;
  const roleCounts = await db
    .select({
      role: descriptionPlaces.role,
      count: sql<number>`count(*)`,
    })
    .from(descriptionPlaces)
    .innerJoin(
      descriptions,
      eq(descriptionPlaces.descriptionId, descriptions.id),
    )
    .where(and(...roleCountConditions))
    .groupBy(descriptionPlaces.role)
    .orderBy(sql`count(*) DESC`)
    .all();
  const allCount = roleCounts.reduce((sum, rc) => sum + rc.count, 0);

  // Repo pills: GROUP BY repository id, labelled short_name → code → name
  // (COALESCE(NULLIF(...)) — the AHRB repository's short_name is empty at
  // 13k-link scale), under the search + role filter.
  const repoCountConditions = role
    ? [...dqConditions, eq(descriptionPlaces.role, role)]
    : dqConditions;
  const repoCounts = await db
    .select({
      repositoryId: descriptions.repositoryId,
      label: sql<string>`COALESCE(NULLIF(${repositories.shortName}, ''), NULLIF(${repositories.code}, ''), ${repositories.name})`,
      count: sql<number>`count(*)`,
    })
    .from(descriptionPlaces)
    .innerJoin(
      descriptions,
      eq(descriptionPlaces.descriptionId, descriptions.id),
    )
    .innerJoin(repositories, eq(descriptions.repositoryId, repositories.id))
    .where(and(...repoCountConditions))
    .groupBy(descriptions.repositoryId)
    .orderBy(sql`count(*) DESC`)
    .all();

  // Honest filtered total (search + role + repo) from a real COUNT.
  const filterConditions: any[] = [...dqConditions];
  if (role) filterConditions.push(eq(descriptionPlaces.role, role));
  if (repo) filterConditions.push(eq(descriptions.repositoryId, repo));
  const [{ count: total }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(descriptionPlaces)
    .innerJoin(
      descriptions,
      eq(descriptionPlaces.descriptionId, descriptions.id),
    )
    .where(and(...filterConditions))
    .all();

  // One page, sorted server-side. Date sorts newest-first with undated
  // rows last; title and reference code sort ascending. The junction id
  // breaks ties so paging is stable.
  const orderBy =
    wl.sort === "title"
      ? [asc(descriptions.title), asc(descriptionPlaces.id)]
      : wl.sort === "code"
        ? [asc(descriptions.referenceCode), asc(descriptionPlaces.id)]
        : [
            sql`${descriptions.dateStart} IS NULL`,
            sql`${descriptions.dateStart} DESC`,
            asc(descriptionPlaces.id),
          ];
  const links = await db
    .select({
      id: descriptionPlaces.id,
      descriptionId: descriptionPlaces.descriptionId,
      role: descriptionPlaces.role,
      roleNote: descriptionPlaces.roleNote,
      attributionCertainty: descriptionPlaces.attributionCertainty,
      descriptionTitle: descriptions.title,
      referenceCode: descriptions.referenceCode,
      descriptionLevel: descriptions.descriptionLevel,
      dateExpression: descriptions.dateExpression,
      dateStart: descriptions.dateStart,
      dateEnd: descriptions.dateEnd,
      creatorDisplay: descriptions.creatorDisplay,
      placeDisplay: descriptions.placeDisplay,
    })
    .from(descriptionPlaces)
    .innerJoin(
      descriptions,
      eq(descriptionPlaces.descriptionId, descriptions.id),
    )
    .where(and(...filterConditions))
    .orderBy(...orderBy)
    .limit(wl.size)
    .offset((wl.page - 1) * wl.size)
    .all();

  // Fetch merge target label if merged
  let mergeTarget: { id: string; label: string } | null = null;
  let mergeBand: { createdAt: number; user: string } | null = null;
  if (place.mergedInto) {
    const target = await db
      .select({ id: places.id, label: places.label })
      .from(places)
      .where(
        and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, place.mergedInto))
      )
      .get();
    if (target) mergeTarget = target;
    const { getOperationActor } = await import(
      "~/lib/authority-workbench.server"
    );
    const actor = await getOperationActor(db, {
      recordType: "place",
      operation: "merge",
      sourceId: params.id,
      targetId: place.mergedInto,
    });
    if (actor) {
      mergeBand = { createdAt: actor.createdAt, user: actor.userName ?? "" };
    }
  }

  // Informational split bands (spec §4 — both halves stay live and
  // editable). The merged band takes precedence when the record was
  // later merged away.
  let splitIntoBand: {
    createdAt: number;
    user: string;
    targets: { id: string; label: string }[];
  } | null = null;
  let splitFromBand: {
    createdAt: number;
    user: string;
    parent: { id: string; label: string };
  } | null = null;
  if (!place.mergedInto) {
    const { getOperationActor, getSplitTargets } = await import(
      "~/lib/authority-workbench.server"
    );
    const { inArray } = await import("drizzle-orm");

    const targetIds = await getSplitTargets(db, "place", id);
    if (targetIds.length > 0) {
      const targets = await db
        .select({ id: places.id, label: places.label })
        .from(places)
        .where(
          and(
            authorityScope(places, tenant.federationId, tenant.id),
            inArray(places.id, targetIds),
          ),
        )
        .all();
      const actor = await getOperationActor(db, {
        recordType: "place",
        operation: "split",
        sourceId: id,
      });
      if (targets.length > 0 && actor) {
        splitIntoBand = {
          createdAt: actor.createdAt,
          user: actor.userName ?? "",
          targets,
        };
      }
    }

    const fromActor = await getOperationActor(db, {
      recordType: "place",
      operation: "split",
      targetId: id,
    });
    if (fromActor) {
      const parent = await db
        .select({ id: places.id, label: places.label })
        .from(places)
        .where(
          and(
            authorityScope(places, tenant.federationId, tenant.id),
            eq(places.id, fromActor.sourceId),
          ),
        )
        .get();
      if (parent) {
        splitFromBand = {
          createdAt: fromActor.createdAt,
          user: fromActor.userName ?? "",
          parent,
        };
      }
    }
  }

  // Check for another user's draft on this record. Places are
  // federation-shared (migrations 0045-0048), so the conflicting editor may
  // legitimately live in ANY tenant of the session tenant's federation —
  // resolve their name through the tenants join scoped to the
  // federation, not to the session tenant alone (a same-federation
  // cross-tenant editor must not render as "Unknown").
  const { getConflictDraft } = await import("~/lib/drafts.server");
  const { users, tenants } = await import("~/db/schema");
  const conflictRaw = await getConflictDraft(db, tenant.id, id, "place", user.id);
  let conflictDraft: { userName: string; updatedAt: number } | null = null;
  if (conflictRaw) {
    const conflictUser = await db
      .select({ name: users.name })
      .from(users)
      .innerJoin(tenants, eq(users.tenantId, tenants.id))
      .where(
        and(
          eq(tenants.federationId, tenant.federationId),
          eq(users.id, conflictRaw.userId)
        )
      )
      .get();
    conflictDraft = {
      userName: conflictUser?.name || "Unknown",
      updatedAt: conflictRaw.updatedAt,
    };
  }

  const { countHoldingHandlists } = await import("~/lib/handlists.server");
  const holdingHandlists = await countHoldingHandlists(db, tenant, user, id);

  // A shared record that this person cannot change takes a proposed
  // change instead, for the federation's stewards to review.
  const { isFederationSteward } = await import("~/lib/federation.server");
  const proposeChange = place.tenantId === null && !(await isFederationSteward(db, user, tenant));

  // The change proposals of this workspace's people on the record that
  // wait: in review, or sent back with the steward's note, which their
  // proposer corrects and resends here.
  const { pendingChangesFor } = await import("~/lib/proposal-form.server");
  const changeProposals = (await pendingChangesFor(db, tenant.id, "place", id)).map((p) => ({ ...p, mine: p.proposerId === user.id }));

  const { threadCount } = await import("~/lib/record-threads.server");
  const openThreads = await threadCount(db, user, tenant, { type: "place", id });

  return {
    openThreads,
    proposeChange,
    changeProposals,
    // A passage of a field can raise a query when the work system and authorities are on.
    queriesEnabled: tenant.workSystemEnabled && tenant.authoritiesEnabled,
    place,
    // How many handlists this person can reach already hold it.
    holdingHandlists,
    descLinkCount,
    entryLinkCount,
    mergeTarget,
    mergeBand,
    splitIntoBand,
    splitFromBand,
    links,
    total,
    allCount,
    roleCounts,
    repoCounts,
    repoSpan,
    roles,
    wl: {
      dq: wl.dq,
      role,
      repo,
      sort: wl.sort,
      size: wl.size,
      page: wl.page,
    },
    conflictDraft,
    maptilerKey: env.MAPTILER_KEY,
  };
}

// The loader has two shapes: the full page payload and the on-demand
// card JSON (`?card=`). The card branch returns a bare Response, so the
// page-render helpers narrow to the object form.
type PlaceLoaderData = Exclude<Awaited<ReturnType<typeof loader>>, Response>;

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

export async function action({ params, request, context }: Route.ActionArgs) {
  const receivedAt = Date.now();
  const { authorityScope, requireAuthorityMutation } = await import(
    "~/lib/authority-ownership.server"
  );
  const { requireArea, requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and, inArray, sql } = await import("drizzle-orm");
  const { places, descriptionPlaces, descriptions } = await import("~/db/schema");
  const { updatePlaceSchema } = await import("~/lib/validation/place");
  const { submittedFields, fieldsToWrite } = await import(
    "~/lib/validation/update-schema"
  );
  const { logAuthorityOperation } = await import(
    "~/lib/authority-operations.server"
  );

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const id = params.id;

  // Authority mutation gate helper (2026-07-08 rule as reworked by
  // migration 0067). Applied per-intent below to the canonical place
  // mutations (update, delete, merge, split). It reads the record's OWNER
  // and branches: this tenant's own record needs only the ordinary admin
  // rights already checked above; a federation-shared record still needs
  // a steward; another tenant's record 404s. NOT applied to autosave
  // (drafts), the read search, or the description-link intents, which
  // stay open to member-tenant admins (READ + member-side junction ops).

  const formData = await request.formData();
  const intent = formData.get("_action") as string;

  // The description-link intents act on this page's place, which must be
  // one this tenant can see, and on links whose description is the
  // request tenant's. A link row named by id is reached only through
  // both, so another tenant's links can be neither changed nor removed.
  const notFound = () => new Response("Not found", { status: 404 });
  const tenantDescriptions = db
    .select({ id: descriptions.id })
    .from(descriptions)
    .where(eq(descriptions.tenantId, tenant.id));
  const linkHere = (linkId: string) =>
    and(
      eq(descriptionPlaces.id, linkId),
      eq(descriptionPlaces.placeId, id),
      inArray(descriptionPlaces.descriptionId, tenantDescriptions),
    );
  if (
    intent === "link_description" ||
    intent === "edit_description_link" ||
    intent === "unlink_description"
  ) {
    const visible = await db
      .select({ id: places.id })
      .from(places)
      .where(and(eq(places.id, id), authorityScope(places, tenant.federationId, tenant.id)))
      .get();
    if (!visible) throw notFound();
  }

  switch (intent) {
    case "propose_change": {
      // A change to a shared record, proposed for the stewards' review
      // (proposal-form.server.ts); the record must be one this
      // workspace sees.
      const { changeProposalFromForm, fileProposalFromRequest, recordForChange } = await import("~/lib/proposal-form.server");
      const visible = await db
        .select({ id: places.id })
        .from(places)
        .where(and(eq(places.id, id), authorityScope(places, tenant.federationId, tenant.id)))
        .get();
      if (!visible) throw notFound();
      const record = await recordForChange(db, "place", id);
      if (!record) throw notFound();
      const raw = await changeProposalFromForm(db, tenant.id, "place", record, formData);
      const out = await fileProposalFromRequest(db, tenant, user, raw, ((formData.get("note") as string) ?? "").trim());
      return out.ok ? { ok: true as const, message: "proposal_filed" as const } : { ok: false as const, reason: out.reason };
    }

    case "resubmit_change": {
      // A change sent back to its proposer, corrected and resent from the record's page.
      const { changeProposalFromForm, resubmitProposalFromRequest, recordForChange } = await import("~/lib/proposal-form.server");
      const { proposalTasks } = await import("~/db/schema");
      const taskId = ((formData.get("taskId") as string) ?? "").trim();
      const row = await db
        .select({ taskId: proposalTasks.taskId })
        .from(proposalTasks)
        .where(and(eq(proposalTasks.taskId, taskId), eq(proposalTasks.proposerTenantId, tenant.id), eq(proposalTasks.recordType, "place"), eq(proposalTasks.recordId, id)))
        .get();
      if (!row) throw notFound();
      const record = await recordForChange(db, "place", id);
      if (!record) throw notFound();
      const raw = await changeProposalFromForm(db, tenant.id, "place", record, formData);
      const out = await resubmitProposalFromRequest(db, tenant, user, taskId, ((formData.get("writeId") as string) ?? "").trim(), raw, ((formData.get("note") as string) ?? "").trim());
      return out.ok ? { ok: true as const, message: "proposal_resent" as const } : { ok: false as const, reason: out.reason };
    }

    case "autosave": {
      const { formOpenedAtOf, saveDraft } = await import("~/lib/drafts.server");
      const snapshot = formData.get("snapshot") as string;
      if (snapshot) {
        const saved = await saveDraft(db, tenant.id, id, "place", user.id, snapshot, formOpenedAtOf(formData));
        // A tab opened later holds the draft: the page does not say this one was saved.
        if (!saved) return { ok: true as const };
      }
      return { ok: true as const, autosaved: true };
    }

    case "update": {
      await requireAuthorityMutation(db, user, tenant, "place", [id]);
      // Only the fields the edit form carries and the user can edit are
      // read, and each only when the request carries it: a field absent
      // from the request is absent from the parsed values and is never
      // written. legacyIds, placeCode, fclass and mergedInto are not
      // edited here. A blank text input or select reaches the schema as
      // null (not recorded), which also keeps an unset precision ("",
      // not a vocabulary member) away from the z.enum.
      const { has, trimmed } = submittedFields(formData);
      const input: Record<string, unknown> = { id };
      // label and displayName are NOT NULL: blank leaves them as stored.
      for (const name of ["label", "displayName"] as const) {
        if (has(name)) input[name] = trimmed(name) || undefined;
      }
      for (const name of [
        "placeType",
        "parentId",
        "coordinatePrecision",
        "tgnId",
        "hgisId",
        "whgId",
        "notes",
        "internalNotes",
        "locationText",
      ] as const) {
        if (has(name)) input[name] = trimmed(name) || null;
      }
      if (has("nameVariants")) {
        input.nameVariants = (formData.get("nameVariants") as string) || "[]";
      }

      // Parse coordinates. A present-but-unparseable value is a
      // FIELD ERROR, never a silent null — dropping a mistyped
      // coordinate would masquerade as a deliberate removal. Range
      // bounds (lat -90..90, lng -180..180) are enforced by the Zod
      // schema below.
      const coordErrors: Record<string, string[]> = {};
      for (const [name, message] of [
        ["latitude", "Latitude must be a number"],
        ["longitude", "Longitude must be a number"],
        // Shown through `proposals:radiusInvalid`, whatever the text here.
        ["uncertaintyM", "radius_invalid"],
      ] as const) {
        if (!has(name)) continue;
        const str = trimmed(name);
        // A plain decimal only: `12abc` is an error, never 12 (`lib/radius.ts`).
        const radius = name === "uncertaintyM" && str ? parseRadiusMetres(str) : null;
        const value = !str ? null : radius ? (radius.kind === "ok" ? radius.metres : null) : parseDecimal(str);
        if (str && value === null) coordErrors[name] = [message];
        input[name] = value;
      }
      if (Object.keys(coordErrors).length > 0) {
        return { ok: false as const, errors: coordErrors };
      }

      const parsed = updatePlaceSchema.safeParse(input);

      if (!parsed.success) {
        return {
          ok: false as const,
          errors: parsed.error.flatten().fieldErrors,
        };
      }

      // Fetch original for changelog diff
      const original = await db
        .select()
        .from(places)
        .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
        .get();

      // Optimistic lock check
      const formUpdatedAt = formData.get("_updatedAt") as string;
      const forceOverwrite = formData.get("_force") === "true";
      // Whether the request carries any field the editor submits. An
      // overwrite after a conflict resubmits the editor's fields; a
      // forced update without any would write nothing and report
      // success while the user's edits stay unsaved, so it is refused.
      const carriesFields = Object.keys(input).some((key) => key !== "id");
      if (forceOverwrite && !carriesFields) {
        return { ok: false as const, error: "generic" };
      }
      if (
        !forceOverwrite &&
        formUpdatedAt &&
        original &&
        String(original.updatedAt) !== formUpdatedAt
      ) {
        return {
          ok: false as const,
          error: "conflict" as const,
          modifiedAt: original.updatedAt,
        };
      }

      // The values to write: every parsed field the request carried,
      // except a blank one whose stored value is already blank.
      const { id: _id, ...updates } = parsed.data;
      const updatedFields = fieldsToWrite(
        updates,
        original as Record<string, unknown> | undefined,
      );

      if (!original) throw new Response("Not found", { status: 404 });

      // The write runs only while the place holds the version read
      // above (the one the form's version was checked against, or that a
      // forced overwrite applies to): a save that another lands before
      // changes nothing, and its changes count says so.
      // The journal row of the fields that changed goes in the same
      // batch, just before the write and under the write's own
      // condition, so a refused save leaves no row.
      const { nextVersion } = await import("~/lib/record-version.server");
      const { composeAuthorityUpdate } = await import("~/lib/authority-update.server");
      const savedVersion = nextVersion(original.updatedAt);
      try {
        const { composeDraftDelete, formOpenedAtOf } = await import("~/lib/drafts.server");
        // The update's own condition, the workspace's scope included.
        const saveApplies = sql`EXISTS (SELECT 1 FROM ${places} WHERE ${and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id), eq(places.updatedAt, original.updatedAt))})`;
        const results = await db.batch([
          // The saved fields supersede the person's own autosaved draft. A
          // request that carried none of them saved nothing, and it is kept.
          composeDraftDelete(db, { tenantId: tenant.id, recordId: id, recordType: "place", userId: user.id, upTo: receivedAt, formOpenedAt: formOpenedAtOf(formData), when: carriesFields ? saveApplies : sql`0` }),
          ...composeAuthorityUpdate(db, {
            recordType: "place",
            federationId: tenant.federationId,
            tenantId: tenant.id,
            id,
            readUpdatedAt: original.updatedAt,
            before: original as unknown as Record<string, unknown>,
            fields: updatedFields as Record<string, unknown>,
            journal: { userId: user.id, note: (formData.get("commitNote") as string)?.trim() || null, now: savedVersion },
          }),
        ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
        const result = results.at(-1) as { meta?: { changes?: number } };
        if ((result.meta?.changes ?? 0) === 0) {
          const current = await db
            .select({ updatedAt: places.updatedAt })
            .from(places)
            .where(eq(places.id, id))
            .get();
          return {
            ok: false as const,
            error: "conflict" as const,
            modifiedAt: current?.updatedAt ?? original.updatedAt,
          };
        }
      } catch (e) {
        if (String(e).includes("UNIQUE constraint failed")) {
          return { ok: false as const, error: "duplicate_code" };
        }
        return { ok: false as const, error: "generic" };
      }

      // The new version, which the form submits with its next save.
      return { ok: true as const, message: "updated", updatedAt: savedVersion };
    }

    case "delete": {
      // Deleting a record is administration, which a staff grant does not have.
      requireArea(user, "authorities");
      await requireAuthorityMutation(db, user, tenant, "place", [id]);
      // Server-side cascade check
      const [{ count }] = await db
        .select({ count: sql<number>`count(*)` })
        .from(descriptionPlaces)
        .where(eq(descriptionPlaces.placeId, id))
        .all();

      if (count > 0) {
        return { ok: false as const, error: "has_descriptions" };
      }
      // An entry in the project description editor that names the record keeps it too.
      const { countRecordEntryLinks } = await import("~/lib/entry-links.server");
      if ((await countRecordEntryLinks(db, "place", id)) > 0) {
        return { ok: false as const, error: "has_entries" };
      }
      // An open comment thread of any workspace keeps it, and the batch
      // asks again; its other threads are deleted with it.
      const { hasOpenThread, openThreadSql } = await import("~/lib/record-threads.server");
      if (await hasOpenThread(db, "place", id)) {
        return { ok: false as const, error: "has_open_thread" };
      }

      // Snapshot the full row before deletion so the ledger row makes the
      // hard delete reconstructible (delete is unrecorded and
      // unrecoverable today). Delete + ledger insert share one batch.
      const original = await db
        .select()
        .from(places)
        .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
        .get();
      if (!original) {
        return redirect("/admin/places");
      }

      // A record others were merged into is their pointer's target;
      // deleting it would leave the pointers dangling. The batch opens
      // with a guard that the record still holds the version read and is
      // no merge's survivor (`json()` of text that is not JSON raises),
      // so a merge or save between these reads and the batch fails it
      // whole.
      const isMergeSurvivor = async () =>
        (await db
          .select({ id: places.id })
          .from(places)
          .where(eq(places.mergedInto, id))
          .limit(1)
          .get()) !== undefined;
      if (await isMergeSurvivor()) {
        return { ok: false as const, error: "merge_survivor" };
      }
      const asRead = db
        .select({
          asRead: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM ${places} WHERE ${places.id} = ${id} AND ${places.updatedAt} = ${original.updatedAt}) AND NOT EXISTS (SELECT 1 FROM ${places} WHERE ${places.mergedInto} = ${id}) THEN 1 ELSE json('the place changed since it was read') END`,
        })
        .from(sql`(SELECT 1)`);
      // The `delete` row of the journal, every field read, goes just
      // before the DELETE and under its condition.
      const { composeGuardedJournalEntry, deleteSnapshotDiff } = await import("~/lib/stewardship.server");
      const { composeWithdrawForRecords } = await import("~/lib/tasks/program-withdraw");
      const deleteWhere = and(
        authorityScope(places, tenant.federationId, tenant.id),
        eq(places.id, id),
        eq(places.updatedAt, original.updatedAt)
      )!;
      const { composeBatchGuard, isBatchGuardError } = await import("~/lib/batch-guard.server");
      try {
        await db.batch([
          asRead,
          composeBatchGuard(db, sql`NOT ${openThreadSql("place", id)}`, "open_thread"),
          composeGuardedJournalEntry(
            db,
            { recordId: id, recordType: "place", userId: user.id, kind: "delete", diff: deleteSnapshotDiff(original), now: Date.now() },
            sql`EXISTS (SELECT 1 FROM ${places} WHERE ${deleteWhere})`
          ),
          db.delete(places).where(deleteWhere),
          // The record's open possible-duplicate, split and query tasks go with it.
          ...composeWithdrawForRecords(db, { recordType: "place", ids: [id], gone: "deleted", now: Date.now() }),
          logAuthorityOperation(db, {
            federationId: tenant.federationId,
            recordType: "place",
            operation: "delete",
            sourceId: id,
            targetId: null,
            userId: user.id,
            detail: { snapshot: original },
          }),
        ] as any);
      } catch (err) {
        if (isBatchGuardError(err, "open_thread")) {
          return { ok: false as const, error: "has_open_thread" };
        }
        if (await isMergeSurvivor()) {
          return { ok: false as const, error: "merge_survivor" };
        }
        const current = await db
          .select({ updatedAt: places.updatedAt })
          .from(places)
          .where(eq(places.id, id))
          .get();
        if (current && current.updatedAt === original.updatedAt) throw err;
        return {
          ok: false as const,
          error: "conflict" as const,
          modifiedAt: current?.updatedAt ?? original.updatedAt,
        };
      }
      return redirect("/admin/places");
    }

    case "search_descriptions": {
      const { descriptions } = await import("~/db/schema");
      const q = (formData.get("q") as string)?.trim();
      if (!q || q.length < 2) return Response.json({ results: [] });
      const results = await db
        .select({
          id: descriptions.id,
          title: descriptions.title,
          referenceCode: descriptions.referenceCode,
          descriptionLevel: descriptions.descriptionLevel,
        })
        .from(descriptions)
        .where(
          and(
            eq(descriptions.tenantId, tenant.id),
            sql`(${descriptions.title} LIKE ${"%" + q + "%"} OR ${descriptions.referenceCode} LIKE ${"%" + q + "%"})`
          )
        )
        .limit(20)
        .all();
      return Response.json({ results });
    }

    case "link_description": {
      const descriptionId = formData.get("descriptionId") as string;
      const { roleCode } = await import("~/lib/role-options");
      const role = roleCode(formData.get("role") as string | null);
      if (!descriptionId || !role) {
        return { ok: false as const, error: "generic" };
      }
      const { attributionCertaintyFromForm } = await import("~/lib/validation/junctions");
      const certainty = attributionCertaintyFromForm(formData);
      if (!certainty.ok) return { ok: false as const, error: "generic" };
      const description = await db
        .select({ id: descriptions.id })
        .from(descriptions)
        .where(and(eq(descriptions.id, descriptionId), eq(descriptions.tenantId, tenant.id)))
        .get();
      if (!description) throw notFound();
      // The role is checked inside the INSERT: a code the federation's
      // list does not approve, at the moment of the write, writes nothing.
      const { insertPlaceLink } = await import("~/lib/link-roles.server");
      const linkedAt = Date.now();
      try {
        const written = await insertPlaceLink(db, tenant.federationId, {
          id: crypto.randomUUID(),
          descriptionId,
          placeId: id,
          role,
          attributionCertainty: certainty.value ?? null,
          createdAt: linkedAt,
        }, { userId: user.id, now: linkedAt });
        if (!written) return { ok: false as const, error: "generic" };
      } catch (e) {
        if (String(e).includes("UNIQUE constraint failed")) {
          return { ok: false as const, error: "duplicate_link" };
        }
        return { ok: false as const, error: "generic" };
      }
      return { ok: true as const };
    }

    case "edit_description_link": {
      const linkId = formData.get("linkId") as string;
      const { roleCode } = await import("~/lib/role-options");
      const role = roleCode(formData.get("role") as string | null);
      if (!linkId || !role) {
        return { ok: false as const, error: "generic" };
      }
      const roleNote = (formData.get("roleNote") as string)?.trim() || null;
      const { attributionCertaintyFromForm } = await import("~/lib/validation/junctions");
      const certainty = attributionCertaintyFromForm(formData);
      if (!certainty.ok) return { ok: false as const, error: "generic" };
      const link = await db
        .select({ id: descriptionPlaces.id })
        .from(descriptionPlaces)
        .where(linkHere(linkId))
        .get();
      if (!link) throw notFound();
      // The role is checked inside the UPDATE: the link's current code, or
      // one the federation's list approves at the moment of the write.
      const { roleKeptOrApprovedSql } = await import("~/lib/link-roles.server");
      const { updatePlaceLink } = await import("~/lib/link-writes.server");
      const placeUpdated = await updatePlaceLink(
        db,
        linkId,
        and(linkHere(linkId), roleKeptOrApprovedSql(descriptionPlaces.role, tenant.federationId, "place_role", role))!,
        {
          role: role as (typeof PLACE_ROLES)[number],
          roleNote,
          ...(certainty.value === undefined ? {} : { attributionCertainty: certainty.value }),
        },
        { userId: user.id, now: Date.now() },
      );
      if (!placeUpdated) return { ok: false as const, error: "generic" };
      return { ok: true as const };
    }

    case "unlink_description": {
      const linkId = formData.get("linkId") as string;
      if (!linkId) {
        return { ok: false as const, error: "generic" };
      }
      const link = await db
        .select({ id: descriptionPlaces.id })
        .from(descriptionPlaces)
        .where(linkHere(linkId))
        .get();
      if (!link) throw notFound();
      const { deletePlaceLink } = await import("~/lib/link-writes.server");
      if (!(await deletePlaceLink(db, linkId, linkHere(linkId)!, { userId: user.id, now: Date.now() }))) {
        return { ok: false as const, error: "generic" };
      }
      return { ok: true as const };
    }

    default:
      return { ok: false as const, error: "generic" };
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function PlaceDetailPage({
  loaderData,
}: Route.ComponentProps) {
  // The loader sends the band's raw timestamp so its day is formatted
  // in the same zone as every other date on the page.
  const { formatIsoDateTime } = useFormatters();
  const bandDay = (createdAt: number) => formatIsoDateTime(createdAt).slice(0, 10);
  const {
    place,
    holdingHandlists,
    descLinkCount,
    entryLinkCount,
    mergeTarget,
    mergeBand,
    splitIntoBand,
    splitFromBand,
    links,
    total,
    allCount,
    roleCounts,
    repoCounts,
    repoSpan,
    wl,
    roles,
    conflictDraft,
    maptilerKey,
    queriesEnabled,
    proposeChange,
    changeProposals,
    openThreads,
  } = loaderData;
  const [proposingChange, setProposingChange] = useState(false);
  // A correction stays open only while its proposal is sent back (correction-selection.ts).
  const [resendChange, setResendingChange] = useCorrectionSelection(changeProposals);
  const actionData = useActionData<typeof action>();
  const { t } = useTranslation("places");
  const { t: ta } = useTranslation("authorities");
  // The handlists namespace owns every string the picker says,
  // including the label on the control that opens it.
  const { t: th } = useTranslation("handlists");

  // Edit mode belongs to the record it was opened on: following a link
  // to another place leaves it, so the form's inputs and its version
  // always come from the same load.
  const [isEditing, setIsEditing] = useRecordEditMode(place.id);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showConflictDialog, setShowConflictDialog] = useState(false);

  const isMerged = !!place.mergedInto;
  const hasDescriptions = descLinkCount > 0;

  // Show conflict dialog when server returns optimistic lock error
  useEffect(() => {
    if (actionData && "error" in actionData && actionData.error === "conflict") {
      setShowConflictDialog(true);
    }
  }, [actionData]);

  // Autosave via shared debounced-draft hook
  const { formRef, handleFormChange, draftStatus } = useAutosaveDraft(isEditing);
  // The version the form's field values were loaded from, which it
  // submits; a loader revalidation does not move it.
  const formVersion = useFormVersion(`${place.id}:${isEditing}`, place.updatedAt, actionData);

  const globalError =
    actionData && "error" in actionData ? actionData.error : undefined;
  const errors =
    actionData && "errors" in actionData ? actionData.errors : undefined;
  const successMessage =
    actionData && "message" in actionData && actionData.ok
      ? actionData.message
      : undefined;

  // Parse name variants for display
  let nameVariantsList: string[] = [];
  try {
    nameVariantsList = JSON.parse(place.nameVariants || "[]");
  } catch {
    nameVariantsList = [];
  }

  return (
    <div className="mx-auto max-w-7xl px-8 py-12">
      {/* Breadcrumb */}
      <AdminBreadcrumb
        rootTo="/admin/places"
        rootLabel={t("title")}
        current={place.label}
      />

      {/* Title row: name + code + type, and the record actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <AuthorityDetailHeader
            title={place.label}
            isEditing={isEditing}
            isMerged={isMerged}
            hasDescriptions={hasDescriptions}
            descLinkCount={descLinkCount}
            mergeTo={`/admin/places/${place.id}/merge`}
            splitTo={`/admin/places/${place.id}/split`}
            commentsTo={`/admin/places/${place.id}/comments`}
            openThreads={openThreads}
            historyTo={`/admin/places/${place.id}/history`}
            onEdit={() => setIsEditing(true)}
            onDelete={() => setShowDeleteModal(true)}
            deleteBlockedReason={entryLinkCount > 0 ? t("deleteBlockedEntries", { count: entryLinkCount }) : undefined}
            extraActions={
              <>
                <MakeTaskMenu recordKind="places" recordId={place.id} enabled={queriesEnabled} />
            {proposeChange && (
              <button type="button" onClick={() => setProposingChange(true)} className="inline-flex h-9 items-center rounded-lg border border-stone-300 bg-white px-3 font-sans text-sm font-semibold text-indigo hover:bg-stone-50">
                {t("proposals:proposeChange")}
              </button>
            )}
            {changeProposals.length > 0 && (
              <div className="w-full">
                <PendingProposals
                  items={changeProposals.map((p) => ({ taskId: p.taskId, kind: p.kind, name: p.name, state: p.state, note: p.note, mine: p.mine }))}
                  onResend={(taskId) => setResendingChange(taskId)}
                />
              </div>
            )}
            {resendChange && resendChange.proposal.action === "change" && (
              <ProposeChangeWindow
                // A new task version (another correction cycle) opens a fresh draft with its token.
                key={`${resendChange.taskId}:${resendChange.writeId}`}
                recordType="place"
                record={place as unknown as Record<string, unknown> & { updatedAt: number }}
                onClose={() => setResendingChange(null)}
                resend={{ taskId: resendChange.taskId, writeId: resendChange.writeId, changes: resendChange.proposal.changes as Record<string, unknown> }}
                fixedCited={resendChange.cited ?? undefined}
              />
            )}
            {proposingChange && (
              <ProposeChangeWindow recordType="place" record={place as unknown as Record<string, unknown> & { updatedAt: number }} onClose={() => setProposingChange(false)} />
            )}
                <HandlistPicker
                  recordType="places"
                  memberIds={[place.id]}
                  triggerLabel={th("pickerAddTitle")}
                  holdingCount={holdingHandlists}
                />
              </>
            }
            t={t}
          />
          <p className="mt-0.5 font-mono text-12 text-stone-500">
            {[place.placeCode, place.placeType ? t(place.placeType) : null]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      </div>

      {/* Draft conflict banner */}
      {conflictDraft && (
        <div className="mt-4">
          <DraftsBanner
            userName={conflictDraft.userName}
            updatedAt={conflictDraft.updatedAt}
            namespace="places"
          />
        </div>
      )}

      {/* Autosave status */}
      {isEditing && draftStatus && (
        <p className="mt-2 text-xs text-stone-400">
          {draftStatus === "saving"
            ? t("autosave_saving")
            : t("autosave_saved")}
        </p>
      )}

      {/* Superseded status band (ledger-derived) */}
      {place.mergedInto && mergeTarget && (
        <div className="mt-4 overflow-hidden rounded-md">
          <StatusBand
            variant="merged"
            date={mergeBand ? bandDay(mergeBand.createdAt) : ""}
            user={mergeBand?.user || ta("bandUnknownUser")}
            survivor={{
              id: mergeTarget.id,
              name: mergeTarget.label,
              href: `/admin/places/${mergeTarget.id}`,
            }}
            ledgerHref={`/admin/places/${place.id}/history`}
            t={ta}
          />
        </div>
      )}

      {/* Informational split bands — the record stays live and editable */}
      {splitIntoBand && (
        <div className="mt-4 overflow-hidden rounded-md">
          <StatusBand
            variant="split"
            date={bandDay(splitIntoBand.createdAt)}
            user={splitIntoBand.user || ta("bandUnknownUser")}
            records={splitIntoBand.targets.map((r) => ({
              id: r.id,
              name: r.label,
              href: `/admin/places/${r.id}`,
            }))}
            ledgerHref={`/admin/places/${place.id}/history`}
            t={ta}
          />
        </div>
      )}
      {splitFromBand && (
        <div className="mt-4 overflow-hidden rounded-md">
          <StatusBand
            variant="splitFrom"
            date={bandDay(splitFromBand.createdAt)}
            user={splitFromBand.user || ta("bandUnknownUser")}
            parent={{
              id: splitFromBand.parent.id,
              name: splitFromBand.parent.label,
              href: `/admin/places/${splitFromBand.parent.id}`,
            }}
            ledgerHref={`/admin/places/${place.id}/history`}
            t={ta}
          />
        </div>
      )}

      {/* Success banner */}
      {successMessage === "updated" && (
        <div className="mt-4 rounded-md border border-verdigris bg-verdigris-tint px-4 py-3 text-sm text-stone-700">
          {t("successUpdated")}
        </div>
      )}

      {/* Error banner */}
      {globalError && globalError !== "conflict" && (
        <div className="mt-4 rounded-md border border-indigo bg-indigo-tint px-4 py-3 text-sm text-stone-700">
          {globalError === "duplicate_code"
            ? t("errorDuplicateCode")
            : globalError === "has_descriptions"
              ? t("deleteBlocked", { count: descLinkCount })
              : globalError === "has_entries"
                ? t("deleteBlockedEntries", { count: entryLinkCount })
              : globalError === "has_open_thread"
                ? t("deleteBlockedOpenThread")
                : t("errorGeneric")}
        </div>
      )}

      {/* Two columns: the record on the left (always visible), the
          linked-descriptions worklist on the right. Toggling edit swaps
          only the left column's content — the worklist keeps its
          position in the tree and never remounts. */}
      <TwoColumnDetail
        left={
          isEditing ? (
            <div className="rounded-lg border border-stone-200 bg-white p-4">
              <EditMode
                place={place}
                nameVariantsList={nameVariantsList}
                errors={errors}
                maptilerKey={maptilerKey}
                t={t}
                onDiscard={() => setIsEditing(false)}
                formRef={formRef}
                onFormChange={handleFormChange}
                formVersion={formVersion}
              />
            </div>
          ) : (
            <RaiseQueryArea record={{ type: "place", id: place.id }} enabled={queriesEnabled}>
            <ViewCards
              place={place}
              nameVariantsList={nameVariantsList}
              maptilerKey={maptilerKey}
              isMerged={isMerged}
              onSetCoords={() => setIsEditing(true)}
              t={t}
            />
            </RaiseQueryArea>
          )
        }
        right={
          <LinkedDescriptionsWorklist
            links={links}
            total={total}
            allCount={allCount}
            recordTotal={descLinkCount}
            roleCounts={roleCounts}
            repoCounts={repoCounts}
            repoSpan={repoSpan}
            dq={wl.dq}
            role={wl.role}
            repo={wl.repo}
            sort={wl.sort}
            size={wl.size}
            page={wl.page}
            isMerged={isMerged}
            roleOptions={roles.placeOptions}
            recordId={place.id}
            recordType="place"
            showEntityFields={false}
            roleLabel={(r) => placeRoleLabel(roles.labels, r)}
            placeRoleLabel={(r) => placeRoleLabel(roles.labels, r)}
            t={t}
            ta={ta}
          />
        }
      />

      {/* Delete confirmation modal */}
      {showDeleteModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setShowDeleteModal(false)}
        >
          <div
            role="alertdialog"
            aria-labelledby="delete-modal-title"
            aria-describedby="delete-modal-body"
            className="max-w-md rounded-lg bg-white p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h2
              id="delete-modal-title"
              className="font-serif text-lg font-semibold text-stone-700"
            >
              {t("deleteTitle")}
            </h2>
            <p
              id="delete-modal-body"
              className="mt-2 font-serif text-15 text-stone-500 max-w-measure mx-auto"
            >
              {t("deleteBody", { name: place.label })}
            </p>
            <div className="mt-4 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowDeleteModal(false)}
                className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
              >
                {t("mergeCancel")}
              </button>
              <Form method="post">
                <input type="hidden" name="_action" value="delete" />
                <button
                  type="submit"
                  className="rounded-md bg-madder px-4 py-2 text-sm font-semibold text-parchment hover:bg-madder-deep"
                >
                  {t("deleteButton")}
                </button>
              </Form>
            </div>
          </div>
        </div>
      )}

      {/* Optimistic lock conflict dialog */}
      {showConflictDialog &&
        actionData &&
        "error" in actionData &&
        actionData.error === "conflict" && (
          <ConflictDialog
            modifiedByName=""
            modifiedAt={
              "modifiedAt" in actionData
                ? (actionData.modifiedAt as number)
                : null
            }
            formRef={formRef}
            onCancel={() => setShowConflictDialog(false)}
            t={t}
          />
        )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// View mode — three always-visible cards with real values
// ---------------------------------------------------------------------------

function ViewCards({
  place,
  nameVariantsList,
  maptilerKey,
  isMerged,
  onSetCoords,
  t,
}: {
  place: PlaceLoaderData["place"];
  nameVariantsList: string[];
  maptilerKey: string;
  isMerged: boolean;
  onSetCoords: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const lodLinks: Array<{
    label: string;
    value: string | null;
    href: ((id: string) => string) | null;
  }> = [
    { label: t("field.tgnId"), value: place.tgnId, href: SERVICE_URLS.tgn },
    { label: t("field.hgisId"), value: place.hgisId, href: SERVICE_URLS.hgis },
    { label: t("field.whgId"), value: place.whgId, href: SERVICE_URLS.whg },
  ];
  return (
    <div>
      {/* Identity */}
      <DetailCard title={t("sectionIdentity")} dimmed={isMerged}>
        <div className="space-y-2.5">
          <FieldDisplay label={t("field.label")} value={place.label} queryField="label" />
          <FieldDisplay
            label={t("field.displayName")}
            value={place.displayName} queryField="display_name"
          />
          <FieldDisplay
            label={t("field.placeType")}
            value={place.placeType ? t(place.placeType) : null}
          />
          <FieldDisplay label={t("field.parentId")} value={place.parentId} />
          <div>
            <p className="text-xs text-stone-500">{t("field.nameVariants")}</p>
            <VariantChips variants={nameVariantsList} />
          </div>
        </div>
      </DetailCard>

      {/* Geography — the map is ALWAYS on screen (spec §5 redesign) */}
      <DetailCard title={t("sectionGeography")} dimmed={isMerged}>
        {place.latitude != null && place.longitude != null ? (
          <>
            <PlaceMapPreview
              lat={place.latitude}
              lng={place.longitude}
              maptilerKey={maptilerKey}
            />
            <div className="mt-3 space-y-2">
              <div>
                <p className="text-xs text-stone-500">
                  {t("field.coordinates")}
                </p>
                <p className="font-mono text-13 nums text-stone-700">
                  {place.latitude}, {place.longitude}
                </p>
              </div>
              <FieldDisplay
                label={t("coordPrecisionLabel")}
                value={precisionDisplayLabel(place.coordinatePrecision, t)}
              />
            </div>
          </>
        ) : (
          <>
            <NoCoordinatesWell title={t("previewNoCoords")} />
            <div className="mt-3">
              <button
                type="button"
                onClick={onSetCoords}
                className="inline-flex items-center gap-2 rounded-md border border-stone-300 bg-white px-3 py-1.5 text-13 font-semibold text-stone-700 hover:bg-stone-50"
              >
                <MapPin className="h-4 w-4" strokeWidth={1.5} />
                {t("previewSetCoords")}
              </button>
            </div>
          </>
        )}
      </DetailCard>

      {/* Linked open data */}
      <DetailCard title={t("sectionLod")} dimmed={isMerged}>
        <div className="space-y-2.5">
          {lodLinks.map(({ label, value, href }) => (
            <div key={label}>
              <p className="text-xs text-stone-500">{label}</p>
              {value ? (
                href ? (
                  <a
                    href={href(value)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-13 font-semibold text-verdigris-deep hover:underline"
                  >
                    {value}
                  </a>
                ) : (
                  <p className="font-mono text-13 text-stone-700">{value}</p>
                )
              ) : (
                <p className="text-sm text-stone-700">{"—"}</p>
              )}
            </div>
          ))}
        </div>
      </DetailCard>

      {/* Notes — each card shows only when its value is non-empty. */}
      <NotesCards
        notes={place.notes}
        internalNotes={place.internalNotes}
        notesLabel={t("sectionNotes")}
        internalNotesLabel={t("sectionInternalNotes")}
        internalBadge={t("internalBadge")}
      />
    </div>
  );
}

/** Localise a known coordinate-precision value; unknown/legacy values
 * (rows predating the vocabulary) render verbatim. */
function precisionDisplayLabel(
  value: string | null,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string | null {
  if (!value) return null;
  const known: Record<string, string> = {
    exact: "precisionExact",
    approximate: "precisionApproximate",
    centroid: "precisionCentroid",
    uncertain: "precisionUncertain",
  };
  return known[value] ? t(known[value]) : value;
}

// ---------------------------------------------------------------------------
// Edit mode
// ---------------------------------------------------------------------------

function EditMode({
  place,
  nameVariantsList,
  errors,
  maptilerKey,
  t,
  onDiscard,
  formRef,
  onFormChange,
  formVersion,
}: {
  place: PlaceLoaderData["place"];
  nameVariantsList: string[];
  errors?: Record<string, string[]> | undefined;
  maptilerKey: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
  onDiscard: () => void;
  formRef?: React.Ref<HTMLFormElement>;
  onFormChange?: () => void;
  /** The version the form's field values were loaded from, submitted as `_updatedAt`. */
  formVersion: number;
}) {
  const [nameVariants, setNameVariants] = useState<string[]>(nameVariantsList);
  const [latitude, setLatitude] = useState<number | null>(place.latitude);
  const [longitude, setLongitude] = useState<number | null>(place.longitude);
  const [precision, setPrecision] = useState(place.coordinatePrecision || "");
  const [radius, setRadius] = useState<number | null>(place.uncertaintyM ?? null);
  const [tgnId, setTgnId] = useState(place.tgnId || "");
  const [hgisId, setHgisId] = useState(place.hgisId || "");
  const [whgId, setWhgId] = useState(place.whgId || "");
  // A geocode pick flies the editor map (token-keyed so ordinary
  // coordinate syncs — typed inputs, pin drags — never move the camera).
  const [flyTo, setFlyTo] = useState<{
    lat: number;
    lng: number;
    token: number;
  } | null>(null);
  // wikidataId dropped on places in 0036 (0% populated).

  // Any user gesture that sets coordinates (geocode pick, pin drag, map
  // click, manual entry) defaults an UNSET precision to 'approximate' —
  // a located place should not stay precision-less — but never overrides
  // a value the user already chose. Only "" (unset) is bumped.
  const defaultPrecisionOnCoordSet = () =>
    setPrecision((prev) => (prev === "" ? "approximate" : prev));

  return (
    <Form method="post" ref={formRef} onChange={onFormChange}>
      <input type="hidden" name="_action" value="update" />
      <input
        type="hidden"
        name="_updatedAt"
        value={String(formVersion)}
      />
      <input
        type="hidden"
        name="nameVariants"
        value={JSON.stringify(nameVariants)}
      />
      {/* The coordinates and the radius post from their inputs: plain decimals, or `invalid` for what does not read (`CoordinateInput`, `RadiusKmInput`). */}
      <input
        type="hidden"
        name="coordinatePrecision"
        value={precision}
      />
      <input type="hidden" name="tgnId" value={tgnId} />
      <input type="hidden" name="hgisId" value={hgisId} />
      <input type="hidden" name="whgId" value={whgId} />

      {/* Identity */}
      <h3 className="mb-2.5 text-11 font-bold uppercase tracking-[0.12em] text-stone-500">
        {t("sectionIdentity")}
      </h3>
      <div className="space-y-4">
        <EditField
          name="label"
          label={t("field.label")}
          defaultValue={place.label}
          required
          error={errors?.label?.[0]}
        />
        <EditField
          name="displayName"
          label={t("field.displayName")}
          defaultValue={place.displayName}
          required
          error={errors?.displayName?.[0]}
        />
        <div>
          <label className="mb-1 block text-xs font-medium text-indigo">
            {t("field.placeCode")}
          </label>
          <input
            type="text"
            disabled
            value={place.placeCode || ""}
            className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-400 disabled:cursor-not-allowed disabled:bg-stone-50"
          />
        </div>
        <div>
          <label
            htmlFor="placeType"
            className="mb-1 block text-xs font-medium text-indigo"
          >
            {t("field.placeType")}
            <span className="text-madder"> *</span>
          </label>
          <select
            id="placeType"
            name="placeType"
            defaultValue={place.placeType || ""}
            className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
          >
            <option value="">--</option>
            {PLACE_TYPES.map((type) => (
              <option key={type} value={type}>
                {t(type)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-indigo">
            {t("field.nameVariants")}
          </label>
          <NameVariantInput
            value={nameVariants}
            onChange={setNameVariants}
            addLabel={t("addVariant")}
          />
        </div>
        <EditField
          name="parentId"
          label={t("field.parentId")}
          defaultValue={place.parentId || ""}
          error={errors?.parentId?.[0]}
        />
      </div>

      {/* Geography — geocoding search + the shipped coordinate editor */}
      <h3 className="mb-2.5 mt-6 text-11 font-bold uppercase tracking-[0.12em] text-stone-500">
        {t("sectionGeography")}
      </h3>
      <div className="space-y-4">
        {/* Geocoding search: pick a modern place name to
            fly the map and set the pin — still draggable, still synced
            with the inputs below, never auto-saved. */}
        <GeocodeSearch
          maptilerKey={maptilerKey}
          onPick={(r) => {
            const lat = Math.round(r.lat * 1e6) / 1e6;
            const lng = Math.round(r.lng * 1e6) / 1e6;
            setLatitude(lat);
            setLongitude(lng);
            defaultPrecisionOnCoordSet();
            setFlyTo((prev) => ({
              lat,
              lng,
              token: (prev?.token ?? 0) + 1,
            }));
            onFormChange?.();
          }}
          t={t}
        />
        {/* Coordinate editor (design surface 10): click-to-set /
            drag-to-adjust map, mono inputs two-way synced with the
            pin, free-text precision with suggested values. */}
        <CoordinateMapEditor
          lat={latitude}
          lng={longitude}
          onChange={(newLat, newLng) => {
            setLatitude(newLat);
            setLongitude(newLng);
            defaultPrecisionOnCoordSet();
            onFormChange?.();
          }}
          maptilerKey={maptilerKey}
          flyTo={flyTo}
          t={t}
          mode="centre"
          radiusM={radius}
        />
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="coord-lat"
              className="mb-1 block text-11 font-semibold uppercase tracking-wide text-indigo"
            >
              {t("field.latitude")}
            </label>
            <CoordinateInput
              id="coord-lat"
              name="latitude"
              value={latitude}
              invalidMessage={t("coordinateInvalid")}
              onChange={(next) => {
                setLatitude(next);
                if (next !== null) defaultPrecisionOnCoordSet();
              }}
              className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono text-13 nums text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
            {errors?.latitude?.[0] && (
              <p className="mt-1 text-11 text-madder-deep">
                {errors.latitude[0]}
              </p>
            )}
          </div>
          <div>
            <label
              htmlFor="coord-lng"
              className="mb-1 block text-11 font-semibold uppercase tracking-wide text-indigo"
            >
              {t("field.longitude")}
            </label>
            <CoordinateInput
              id="coord-lng"
              name="longitude"
              value={longitude}
              invalidMessage={t("coordinateInvalid")}
              onChange={(next) => {
                setLongitude(next);
                if (next !== null) defaultPrecisionOnCoordSet();
              }}
              className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono text-13 nums text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
            {errors?.longitude?.[0] && (
              <p className="mt-1 text-11 text-madder-deep">
                {errors.longitude[0]}
              </p>
            )}
          </div>
        </div>
        <div>
          <label
            htmlFor="coord-precision"
            className="mb-1 block text-11 font-semibold uppercase tracking-wide text-indigo"
          >
            {t("coordPrecisionLabel")}
          </label>
          <select
            id="coord-precision"
            value={precision}
            onChange={(e) => {
              setPrecision(e.target.value);
              setRadius((r) => radiusAfterPrecision(e.target.value || null, r));
            }}
            className="w-full rounded-lg border border-stone-200 px-3 py-2 font-sans text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
          >
            <option value="">{t("coordPrecisionUnset")}</option>
            {COORDINATE_PRECISIONS.map((v) => (
              <option key={v} value={v}>
                {precisionDisplayLabel(v, t)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="coord-radius" className="mb-1 block text-11 font-semibold uppercase tracking-wide text-indigo">
            {t("proposals:radius")}
          </label>
          <RadiusKmInput
            id="coord-radius"
            name="uncertaintyM"
            metres={radius}
            disabled={precision === "exact"}
            onChange={(next) => {
              setRadius(next);
              setPrecision((p) => precisionAfterRadius(next, p || null) ?? "");
            }}
            className="w-full rounded-lg border border-stone-200 px-3 py-2 font-mono text-13 nums text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo disabled:bg-stone-50"
          />
          {errors?.uncertaintyM?.[0] && <p className="mt-1 text-11 text-madder-deep">{t("proposals:radiusInvalid")}</p>}
        </div>
        <div>
          <label htmlFor="location-text" className="mb-1 block text-11 font-semibold uppercase tracking-wide text-indigo">
            {t("proposals:locationText")}
          </label>
          <textarea
            id="location-text"
            name="locationText"
            rows={2}
            defaultValue={place.locationText ?? ""}
            className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
          />
        </div>
      </div>

      {/* Linked open data */}
      <h3 className="mb-2.5 mt-6 text-11 font-bold uppercase tracking-[0.12em] text-stone-500">
        {t("sectionLod")}
      </h3>
      <div className="space-y-4">
        <LodLinkField
          label={t("field.tgnId")}
          value={tgnId}
          onChange={setTgnId}
          service="tgn"
        />
        <LodLinkField
          label={t("field.hgisId")}
          value={hgisId}
          onChange={setHgisId}
          service="hgis"
        />
        <LodLinkField
          label={t("field.whgId")}
          value={whgId}
          onChange={setWhgId}
          service="whg"
        />
        {/* wikidataId dropped on places in 0036 (0% populated). */}
      </div>

      {/* Notes */}
      <h3 className="mb-2.5 mt-6 text-11 font-bold uppercase tracking-[0.12em] text-stone-500">
        {t("sectionNotes")}
      </h3>
      <NotesEditFields
        notes={place.notes}
        internalNotes={place.internalNotes}
        notesLabel={t("field.notes")}
        internalNotesLabel={t("field.internalNotes")}
        internalBadge={t("internalBadge")}
      />

      {/* Actions — Save/Discard + commit note at the column's end */}
      <div className="mt-6 space-y-3 border-t border-stone-200 pt-4">
        <input
          type="text"
          name="commitNote"
          placeholder={t("commit_note_placeholder")}
          className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
        />
        <div className="flex gap-3">
          <button
            type="submit"
            className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep"
          >
            {t("editSave")}
          </button>
          <button
            type="button"
            onClick={onDiscard}
            className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
          >
            {t("discardButton")}
          </button>
        </div>
      </div>
    </Form>
  );
}

/* @version v0.12.0 */
