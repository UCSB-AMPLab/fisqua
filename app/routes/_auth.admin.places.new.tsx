/**
 * Places Admin — Create
 *
 * This page is the create form for a new place authority record. It captures the
 * essential identity fields -- label, display name, place type,
 * country -- plus optional coordinates and a parent-place pointer for
 * hierarchical places (town within province within gobernación). The
 * server action mints a place code under the maintaining agency's own
 * prefix (migration 0068: `nl-xxxxxx` for Neogranadina's shared
 * authority space, `<agency>-p-xxxxxx` for a tenant that maintains its
 * own records) and inserts the row.
 * Historical administrative divisions and external authority links
 * are editable on the edit page.
 *
 * Authority scope is the federation (migrations 0045-0048): the new place row
 * is attributed to the session tenant's federation (`tenant.federationId`).
 * Migration 0067 adds the owner: `tenant_id` = the session tenant when
 * its federation keeps authorities private, NULL when it shares them,
 * with the same setting deciding whether a steward is required.
 *
 * The place is written through `composePlaceCreateWithLink`, in one
 * batch with its `create` row of the journal, stamped with the person
 * saving, and its link to the cited description. Every new place meets
 * the minimum (`authority-minimum.ts`): a type, a cited description
 * chosen by its reference code with the name as written and the role,
 * and coordinates with a precision picked on the map (a pin fixed at
 * the centre, a search bar, a radius of uncertainty) or typed; or, by
 * exception, coordinates marked unknown and where the place is in
 * words.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import type { BatchItem } from "drizzle-orm/batch";
import { Form, useActionData, useLoaderData, redirect, Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { CollapsibleSection } from "~/components/admin/collapsible-section";
import { NameVariantInput } from "~/components/forms/name-variant-input";
import { LodLinkField } from "~/components/forms/lod-link-field";
import { PlaceLocationPicker } from "~/components/authorities/place-location-picker";
import { CitedDescriptionFields } from "~/components/authorities/cited-description-fields";
import { PLACE_TYPES } from "~/lib/validation/enums";
import type { Route } from "./+types/_auth.admin.places.new";
import { pageMeta, heading } from "../lib/page-title";

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("places:createTitle"),
    heading("places:title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");
  const { drizzle } = await import("drizzle-orm/d1");
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const pickers = await readRolePickers(drizzle(context.cloudflare.env.DB), tenant.federationId, context);
  return { roleOptions: pickers.placeOptions, maptilerKey: context.cloudflare.env.MAPTILER_KEY ?? null };
}

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

export async function action({ request, context }: Route.ActionArgs) {
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { places } = await import("~/db/schema");
  const { createPlaceSchema } = await import("~/lib/validation/place");
  const { generateUniqueCode } = await import("~/lib/codes.server");

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // Authority mint gate (migration 0067, extending the 2026-07-08 rule).
  // Where the federation SHARES its authority space, creating a place
  // adds to that shared space and still needs a federation steward; where
  // it does not, the tenant is minting its own record and its admins may
  // do so freely. The same call returns the owner to stamp on the row, so
  // the gate and the stamp cannot drift apart.
  const { requireAuthorityMint } = await import(
    "~/lib/authority-ownership.server"
  );
  const ownerTenantId = await requireAuthorityMint(db, user, tenant);

  const formData = await request.formData();

  // Parse form values
  const label = (formData.get("label") as string)?.trim() || undefined;
  const displayName =
    (formData.get("displayName") as string)?.trim() || undefined;
  const placeType =
    (formData.get("placeType") as string)?.trim() || undefined;
  const nameVariantsRaw = formData.get("nameVariants") as string;
  const parentId =
    (formData.get("parentId") as string)?.trim() || undefined;
  // historical_gobernacion, historical_partido, historical_region,
  // country_code, admin_level_1, admin_level_2, wikidata_id all dropped
  // on places in 0036 (0% populated in production audit).
  const coordinatePrecision =
    (formData.get("coordinatePrecision") as string)?.trim() || undefined;

  // Parse coordinates, the radius of uncertainty and the written location
  const latStr = (formData.get("latitude") as string)?.trim();
  const lngStr = (formData.get("longitude") as string)?.trim();
  const latitude = latStr ? parseFloat(latStr) : null;
  const longitude = lngStr ? parseFloat(lngStr) : null;
  const radiusStr = (formData.get("uncertaintyM") as string)?.trim();
  const uncertaintyM = radiusStr && !isNaN(parseFloat(radiusStr)) ? parseFloat(radiusStr) : null;
  const coordinatesUnknown = formData.get("coordinatesUnknown") === "1";
  const locationText = (formData.get("locationText") as string)?.trim() || null;

  // LOD identifiers
  const tgnId =
    (formData.get("tgnId") as string)?.trim() || undefined;
  const hgisId =
    (formData.get("hgisId") as string)?.trim() || undefined;
  const whgId =
    (formData.get("whgId") as string)?.trim() || undefined;
  // wikidataId dropped on places in 0036.

  // Auto-generate place code. The prefix names the agency that
  // MAINTAINS the record and comes from the owner the mint gate just
  // resolved: the federation's prefix for a shared mint, the minting
  // tenant's for an owned one. It is never re-derived later — ownership
  // is transferable, a published code is not.
  const { noPrefixAsNull, resolveAuthorityCodePrefix } = await import("~/lib/codes.server");
  const prefix = await resolveAuthorityCodePrefix(
    db,
    "place",
    tenant.federationId,
    ownerTenantId
  ).catch(noPrefixAsNull);
  if (prefix === null) return { ok: false as const, error: "no_code_prefix" };
  const placeCode = await generateUniqueCode(
    db,
    prefix,
    places,
    places.placeCode
  );

  const parsed = createPlaceSchema.safeParse({
    placeCode,
    label,
    displayName,
    placeType: placeType || null,
    nameVariants: nameVariantsRaw || "[]",
    parentId: parentId || null,
    latitude: latitude != null && !isNaN(latitude) ? latitude : null,
    longitude: longitude != null && !isNaN(longitude) ? longitude : null,
    coordinatePrecision,
    tgnId: tgnId || null,
    hgisId: hgisId || null,
    whgId: whgId || null,
    uncertaintyM,
    locationText: coordinatesUnknown ? locationText : null,
  });

  // The minimum for a new record (authority-minimum.ts): a type, a cited
  // description with the name as written and the role, and coordinates
  // with a precision, or, marked unknown, where the place is in words.
  const { placeMinimum, minimumErrors } = await import("~/lib/authority-minimum");
  const { citedFromForm } = await import("~/lib/authority-create-form.server");
  const { cited } = await citedFromForm(db, tenant.id, formData);
  let variants: string[] = [];
  try {
    variants = JSON.parse(nameVariantsRaw || "[]");
  } catch {
    variants = [];
  }
  const minimum = placeMinimum.safeParse({
    type: "place",
    name: label ?? "",
    placeType,
    variants,
    coordinatesUnknown,
    latitude: latitude != null && !isNaN(latitude) ? latitude : null,
    longitude: longitude != null && !isNaN(longitude) ? longitude : null,
    precision: coordinatePrecision ?? null,
    uncertaintyM,
    locationText,
    cited,
  });
  const minimumFieldErrors: Record<string, string[]> = {};
  if (!minimum.success) {
    const formName: Record<string, string> = { name: "label", precision: "coordinatePrecision" };
    for (const [key, messages] of Object.entries(minimumErrors(minimum.error))) {
      minimumFieldErrors[formName[key] ?? key] = messages;
    }
  }

  if (!parsed.success || !minimum.success) {
    return {
      ok: false as const,
      errors: { ...minimumFieldErrors, ...(parsed.success ? {} : parsed.error.flatten().fieldErrors) } as Record<string, string[] | undefined>,
    };
  }

  const id = crypto.randomUUID();
  const now = Date.now();

  try {
    const { composePlaceCreateWithLink } = await import("~/lib/authority-create.server");
    await db.batch(composePlaceCreateWithLink(db, { values: {
      federationId: tenant.federationId,
      tenantId: ownerTenantId,
      id,
      ...parsed.data,
      nameVariants: parsed.data.nameVariants ?? "[]",
      parentId: parsed.data.parentId ?? null,
      latitude: parsed.data.latitude ?? null,
      longitude: parsed.data.longitude ?? null,
      tgnId: parsed.data.tgnId ?? null,
      hgisId: parsed.data.hgisId ?? null,
      whgId: parsed.data.whgId ?? null,
      uncertaintyM: parsed.data.uncertaintyM ?? null,
      locationText: parsed.data.locationText ?? null,
      mergedInto: null,
      createdAt: now,
      updatedAt: now,
    },
      federationId: tenant.federationId,
      cited: minimum.data.cited,
      citedDates: null,
      journal: { userId: user.id, now },
    }) as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (e) {
    if (String(e).includes("UNIQUE constraint failed")) {
      return { ok: false as const, error: "duplicate_code" };
    }
    return { ok: false as const, error: "generic" };
  }

  return redirect(`/admin/places/${id}`);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function NewPlacePage() {
  const { roleOptions, maptilerKey } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const { t } = useTranslation(["places", "authorities"]);

  const errors =
    actionData && "errors" in actionData ? actionData.errors : undefined;
  const globalError =
    actionData && "error" in actionData ? actionData.error : undefined;

  // Controlled state for complex fields
  const [nameVariants, setNameVariants] = useState<string[]>([]);
  const [tgnId, setTgnId] = useState("");
  const [hgisId, setHgisId] = useState("");
  const [whgId, setWhgId] = useState("");
  // wikidataId dropped on places in 0036.

  return (
    <div className="mx-auto max-w-3xl px-8 py-12">
      {/* Breadcrumb */}
      <nav aria-label={t("common:aria.breadcrumb")} className="mb-4 text-sm">
        <ol className="flex items-center gap-1">
          <li>
            <Link
              to="/admin/places"
              className="text-stone-500 hover:text-stone-700"
            >
              {t("title")}
            </Link>
          </li>
          <li>
            <ChevronRight className="h-4 w-4 text-stone-400" />
          </li>
          <li className="text-stone-700">{t("breadcrumbNew")}</li>
        </ol>
      </nav>

      {/* Title */}
      <h1 className="font-serif text-2xl font-semibold text-stone-700">
        {t("createTitle")}
      </h1>

      {/* Error banner */}
      {globalError && (
        <div className="mt-4 rounded-md border border-indigo bg-indigo-tint px-4 py-3 text-sm text-stone-700">
          {globalError === "duplicate_code"
            ? t("errorDuplicateCode")
            : globalError === "no_code_prefix"
              ? t("authorities:noCodePrefix")
              : t("errorGeneric")}
        </div>
      )}

      {/* Form card */}
      <div className="mt-6 rounded-lg border border-stone-200 bg-white p-6">
        <Form method="post">
          {/* Hidden fields for complex inputs */}
          <input
            type="hidden"
            name="nameVariants"
            value={JSON.stringify(nameVariants)}
          />
          <input type="hidden" name="tgnId" value={tgnId} />
          <input type="hidden" name="hgisId" value={hgisId} />
          <input type="hidden" name="whgId" value={whgId} />

          {/* Identity */}
          <CollapsibleSection title={t("sectionIdentity")}>
            <div className="space-y-4">
              <FieldInput
                name="label"
                label={t("field.label")}
                required
                error={errors?.label?.[0]}
              />
              <FieldInput
                name="displayName"
                label={t("field.displayName")}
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
                  placeholder={t("autoGenerated")}
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-400 disabled:cursor-not-allowed disabled:bg-stone-50"
                />
                <p className="mt-1 text-xs text-stone-500">
                  {t("autoGenerated")}
                </p>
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
                  aria-required="true"
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                >
                  <option value="">--</option>
                  {PLACE_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {t(type)}
                    </option>
                  ))}
                </select>
                {errors?.placeType?.[0] && (
                  <p className="mt-1 text-xs text-madder">
                    {errors.placeType[0]}
                  </p>
                )}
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
              <FieldInput
                name="parentId"
                label={t("field.parentId")}
                error={errors?.parentId?.[0]}
              />
            </div>
          </CollapsibleSection>

          {/* The cited description every new record carries */}
          <CollapsibleSection title={t("proposals:cited")}>
            <CitedDescriptionFields roleOptions={roleOptions} errors={errors} />
          </CollapsibleSection>

          {/* Historical Context section removed alongside the column
              drops in drizzle/0036_union_schema.sql —
              historicalGobernacion, historicalPartido,
              historicalRegion all dropped (0% populated). */}

          {/* Modern Geography & LOD */}
          <CollapsibleSection title={t("sectionGeography")}>
            <div className="space-y-4">
              {/* countryCode, adminLevel1, adminLevel2 dropped on
                  places in 0036 (0% populated). */}
              <PlaceLocationPicker maptilerKey={maptilerKey} errors={errors} />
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
          </CollapsibleSection>

          {/* Actions */}
          <div className="mt-6 flex gap-3">
            <button
              type="submit"
              className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep"
            >
              {t("createSubmit")}
            </button>
            <Link
              to="/admin/places"
              className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
            >
              {t("backButton")}
            </Link>
          </div>
        </Form>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Form field components
// ---------------------------------------------------------------------------

function FieldInput({
  name,
  label,
  required,
  defaultValue,
  error,
}: {
  name: string;
  label: string;
  required?: boolean;
  defaultValue?: string;
  error?: string;
}) {
  const errorId = error ? `${name}-error` : undefined;
  return (
    <div>
      <label htmlFor={name} className="mb-1 block text-xs font-medium text-indigo">
        {label}
        {required && <span className="text-madder"> *</span>}
      </label>
      <input
        type="text"
        id={name}
        name={name}
        defaultValue={defaultValue}
        aria-required={required ? "true" : undefined}
        aria-describedby={errorId}
        className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
      />
      {error && (
        <p id={errorId} className="mt-1 text-xs text-madder">
          {error}
        </p>
      )}
    </div>
  );
}

// @version v0.12.0
