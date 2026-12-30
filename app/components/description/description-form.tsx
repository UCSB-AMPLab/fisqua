/**
 * Description Form (cataloguing / segmentation)
 *
 * This form is the per-entry cataloguing surface rendered inside the
 * segmentation viewer for tenants with `crowdsourcing_enabled`. Each
 * entry is one segmented documentary unit a cataloguer carved out of a
 * volume; this form lets the cataloguer fill in the basic descriptive
 * fields the crowdsourcing workflow captures (title, dates, extent, scope,
 * language, notes). The form is standard-aware:
 * `tenant.descriptiveStandard` flows from the route loader as the
 * `standard` prop, and required-field marks plus label resolution route
 * through `getStandardConfig(standard)` and `tStd(t, key, standard)`.
 *
 * Section IDs and field keys are the English column-name keys
 * (`identity`, `physical_description`, `content`, `conditions_access`,
 * `notes`, `entities_places`; field keys match column names on
 * `entries` — `title`, `translatedTitle`, `resourceType`, `extent`,
 * `scopeContent`, `language`, `descriptionNotes`, `internalNotes`).
 * The Spanish keys this file used through v0.3 (`identificacion`,
 * `titulo`, etc.) are gone; the locale and the entry route consumer
 * (`app/routes/_auth.description.$projectId.$entryId.tsx`) were
 * updated together.
 *
 * Domain note: the cataloguing form operates on `entries` (segmented
 * documentary units), NOT on `descriptions`. Most columns the
 * standard configs declare (`referenceCode`, `repositoryId`,
 * `creatorDisplay`, `accessConditions`, etc.) live on `descriptions`
 * and are populated post-promotion. The cataloguing form
 * intentionally renders a narrow crowdsourcing-friendly subset; it
 * does NOT iterate `config.sections` directly because doing so would
 * render mostly-empty admin-style sections (the entry shape can't
 * populate them). The form IS still config-aware: required-field
 * marks come from `config.requiredFieldsForLevel(level)` and from the
 * fields a submission requires (`SUBMIT_REQUIRED_FIELDS`), and labels
 * resolve via `tStd` so per-standard label overrides apply.
 *
 * Namespace contract: the cataloguing namespace alias is `description`
 * (singular), not `descriptions_admin`.
 * `useTranslation("description")` is the call-site contract.
 *
 * Cataloguing form + impersonation: when an operator impersonates a
 * tenant via the login-as flow, the impersonated tenant's
 * `descriptive_standard` applies. `tenantContext` resolves to the
 * impersonated tenant; this form reads `descriptiveStandard` from the
 * loader transparently — impersonation requires no change here.
 *
 * People and places: when the workspace uses shared records, the last
 * section lists the people and places linked to the entry (`links`),
 * with the description editor's linkers (`EntityLinker`, `PlaceLinker`)
 * scoped to the entry (`entryId`): whoever may edit the entry's links
 * adds, changes, reorders and removes them there, and proposes a new
 * record from the search when none matches (`onPropose`); everyone else
 * reads them. The proposals citing the entry that wait for review are
 * listed with «Por aprobar» (`pending`), and a sent-back one is reopened
 * by its proposer (`onResend`). On an approved entry, an admin or a
 * lead also gets the links to records no longer available in the workspace,
 * unnamed, with a removal (`hidden`, `HiddenEntryLinks`). Without shared
 * records the section is not shown.
 *
 * Standard literals: NO `'isadg'` / `'dacs'` / `'rad'` literal appears
 * in this file (a grep test enforces this invariant). Resolution
 * flows through the typed `Standard` prop into `getStandardConfig`
 * and `tStd`.
 *
 * @version v0.12.0
 */

import { useState, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { DescriptionSection } from "./description-section";
import { getStandardConfig } from "../../lib/standards/registry";
import { tStd } from "../../lib/i18n/standard-aware";
import { SUBMIT_REQUIRED_FIELDS } from "../../lib/description-workflow";
import type {
  DescriptionLevel,
  Standard,
} from "../../lib/standards/types";
import type {
  DescriptionEntry,
  SectionCompletion,
} from "../../lib/description-types";
import { EntityLinker, type DescriptionEntityLink } from "../descriptions/entity-linker";
import { PlaceLinker, type DescriptionPlaceLink } from "../descriptions/place-linker";
import { HiddenEntryLinks, type HiddenEntryLinkRow } from "../descriptions/hidden-entry-links";
import type { RolePickers } from "../../lib/role-options";
import type { PendingItem } from "../authorities/pending-proposals";

/** An entry's people and places, as the project description editor's loader reads them. */
export interface EntryLinksSection {
  entryId: string;
  entities: Array<Omit<DescriptionEntityLink, "descriptionId"> & { entryId: string }>;
  places: Array<Omit<DescriptionPlaceLink, "descriptionId" | "placeLabel"> & { entryId: string; placeLabel: string | null; placeDisplayName: string }>;
  roles: RolePickers;
  canEdit: boolean;
  /** On an approved entry, the links an admin or a lead may give an approved role (`EntityLinker`). */
  roleFixIds?: readonly string[];
  /** On an approved entry, for an admin or a lead: the links to records no longer available in the workspace, which they may remove. */
  hidden?: { entities: HiddenEntryLinkRow[]; places: HiddenEntryLinkRow[] };
  /** The proposals citing the entry that wait on someone, by record type. */
  pending?: { entity: PendingItem[]; place: PendingItem[] };
  /** Offered in the search when no record matches: opens the proposal window citing the entry. */
  onPropose?: (recordType: "entity" | "place", name: string) => void;
  /** Reopens a sent-back proposal for its proposer. */
  onResend?: (taskId: string) => void;
}

type DescriptionFormProps = {
  entry: DescriptionEntry;
  onFieldChange: (fieldName: string, value: string) => void;
  sectionCompletion: SectionCompletion;
  isReadOnly?: boolean;
  isPaused?: boolean;
  onSubmitForReview?: () => void;
  validationErrors?: Record<string, string>;
  /**
   * Active descriptive standard — sourced from
   * `tenant.descriptiveStandard` in the parent route loader. Drives
   * required-field marks (via `getStandardConfig`) and per-standard
   * label overrides (via `tStd`).
   */
  standard: Standard;
  /** The people and places linked to the entry; absent when the workspace does not use shared records. */
  links?: EntryLinksSection;
};

/**
 * Cataloguing-form section IDs (English column-name keys). These are
 * CATALOGUING-domain section IDs — they happen to overlap by name
 * with some admin section IDs (`identity`, `content`, `notes`) and
 * with some DACS section IDs (`physical_description`,
 * `conditions_access`) but they live in the `description` namespace
 * and are independent of the standard configs' section list.
 */
const SECTION_IDS = [
  "identity",
  "physical_description",
  "content",
  "notes",
  "entities_places",
] as const;

type SectionId = (typeof SECTION_IDS)[number];

// Submit-for-review validator tokens (description.server.ts) →
// `description`-namespace keys, resolved in the CR-04 map below.
const SUBMIT_ERROR_KEYS: Record<string, string> = {
  required_title: "error_required_title",
  required_resource_type: "error_required_resource_type",
  required_date_expression: "error_required_date_expression",
  required_scope: "error_required_scope",
  required_language: "error_required_language",
  required_extent: "error_required_extent",
};

function FieldLabel({
  label,
  optional,
  required,
}: {
  label: string;
  optional?: boolean;
  required?: boolean;
}) {
  const { t } = useTranslation("description");
  return (
    <label className="mb-1 block font-sans text-sm font-medium text-indigo">
      {label}
      {required && <span className="ml-1 text-madder">*</span>}
      {optional && (
        <span className="ml-1.5 text-xs font-normal text-stone-400">
          {t("fields.optional")}
        </span>
      )}
    </label>
  );
}

function FieldError({ error }: { error?: string }) {
  if (!error) return null;
  return (
    <p className="mt-1 font-sans text-xs text-indigo">{error}</p>
  );
}

export function DescriptionForm({
  entry,
  onFieldChange,
  sectionCompletion,
  isReadOnly = false,
  isPaused = false,
  onSubmitForReview,
  validationErrors = {},
  standard,
  links,
}: DescriptionFormProps) {
  const { t } = useTranslation("description");

  // Config-aware required-field marks. The cataloguing form's section
  // structure is hardcoded (domain difference from admin form — see
  // file header) but required marks per field route through the active
  // standard's config so a DACS or RAD tenant sees the correct
  // mandatoriness for the level the entry was assigned. The fields a
  // submission requires are marked whatever the standard says.
  const config = getStandardConfig(standard);
  const level = (entry.descriptionLevel ?? "item") as DescriptionLevel;
  const requiredCols = useMemo(
    () => new Set<string>([...config.requiredFieldsForLevel(level), ...SUBMIT_REQUIRED_FIELDS]),
    [config, level],
  );
  const isRequired = useCallback(
    (col: string) => requiredCols.has(col),
    [requiredCols],
  );

  // CR-04: validator-emitted errors arrive as stable i18n tokens
  // (`field_required`, the submit-schema `required_*` family, etc.).
  // Resolve to localised strings at the component boundary so the
  // leaf `<FieldError>` renders never surface raw tokens in the user
  // UI. Anything not a known token is passed through (covers future
  // Zod base-schema messages until they migrate to the same
  // convention).
  const resolvedErrors = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [col, raw] of Object.entries(validationErrors)) {
      if (raw === "field_required") {
        out[col] = t("error_required");
      } else if (raw === "invalid_level") {
        out[col] = t("error_invalid_level");
      } else if (raw != null && SUBMIT_ERROR_KEYS[raw]) {
        out[col] = t(SUBMIT_ERROR_KEYS[raw]);
      } else if (raw != null) {
        out[col] = raw;
      }
    }
    return out;
  }, [validationErrors, t]);

  const [expandedSections, setExpandedSections] = useState<Set<SectionId>>(
    () => new Set(["identity"]),
  );

  const toggleSection = useCallback((sectionId: SectionId) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  }, []);

  const handleChange = useCallback(
    (fieldName: string) =>
      (
        e: React.ChangeEvent<
          HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
        >,
      ) => {
        if (!isReadOnly) {
          onFieldChange(fieldName, e.target.value);
        }
      },
    [onFieldChange, isReadOnly],
  );

  const inputClass =
    "w-full rounded border border-stone-200 bg-white px-3 py-2 font-serif text-base text-stone-700 placeholder:text-stone-400 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo disabled:bg-stone-100 disabled:cursor-not-allowed";

  const textareaClass =
    "w-full rounded border border-stone-200 bg-white px-3 py-2 font-sans text-15 leading-[1.6] text-stone-700 placeholder:text-stone-400 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo disabled:bg-stone-100 disabled:cursor-not-allowed";

  const selectClass =
    "w-full rounded border border-stone-200 bg-white px-3 py-2 font-sans text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo disabled:bg-stone-100 disabled:cursor-not-allowed";

  // Show the submit button while the entry is being described.
  const showSubmit = !isReadOnly && entry.descriptionStatus === "in_progress";

  return (
    <div className="space-y-3">
      {/* Pause warning banner */}
      {isPaused && (
        <div className="rounded-lg border border-saffron bg-saffron-tint p-3 font-sans text-sm text-saffron-deep">
          {t("editor.descripcion_pausada")}
        </div>
      )}

      {/* 1. Identity */}
      <DescriptionSection
        title={tStd(t, "sections.identity", standard)}
        isExpanded={expandedSections.has("identity")}
        isComplete={sectionCompletion.identity}
        onToggle={() => toggleSection("identity")}
      >
        <div className="space-y-4" id="section-identity">
          {/* Title */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.title", standard)}
              required={isRequired("title")}
            />
            <input
              type="text"
              className={`${inputClass} font-serif font-semibold`}
              value={entry.title ?? ""}
              onChange={handleChange("title")}
              disabled={isReadOnly}
            />
            <FieldError error={resolvedErrors.title} />
          </div>

          {/* Translated title */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.translatedTitle", standard)}
              optional
            />
            <input
              type="text"
              className={inputClass}
              value={entry.translatedTitle ?? ""}
              onChange={handleChange("translatedTitle")}
              disabled={isReadOnly}
              placeholder={t("fields.translatedTitle_hint")}
            />
          </div>

          {/* Resource type */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.resourceType", standard)}
              required={isRequired("resourceType")}
            />
            <select
              className={selectClass}
              value={entry.resourceType ?? ""}
              onChange={handleChange("resourceType")}
              disabled={isReadOnly}
            >
              <option value="">--</option>
              <option value="texto">{t("resource_types.texto")}</option>
              <option value="imagen">{t("resource_types.imagen")}</option>
              <option value="cartografico">
                {t("resource_types.cartografico")}
              </option>
              <option value="mixto">{t("resource_types.mixto")}</option>
            </select>
            <FieldError error={resolvedErrors.resourceType} />
          </div>

          {/* Date */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.dateExpression", standard)}
              required={isRequired("dateExpression")}
            />
            <input
              type="text"
              className={inputClass}
              value={entry.dateExpression ?? ""}
              onChange={handleChange("dateExpression")}
              disabled={isReadOnly}
              placeholder={t("fields.dateExpression_placeholder")}
            />
            <FieldError error={resolvedErrors.dateExpression} />
          </div>

          {/* Date start / end */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <FieldLabel
                label={tStd(t, "fields.dateStart", standard)}
                optional
              />
              <input
                type="date"
                className={inputClass}
                value={entry.dateStart ?? ""}
                onChange={handleChange("dateStart")}
                disabled={isReadOnly}
              />
            </div>
            <div>
              <FieldLabel
                label={tStd(t, "fields.dateEnd", standard)}
                optional
              />
              <input
                type="date"
                className={inputClass}
                value={entry.dateEnd ?? ""}
                onChange={handleChange("dateEnd")}
                disabled={isReadOnly}
              />
            </div>
          </div>
        </div>
      </DescriptionSection>

      {/* 2. Physical description */}
      <DescriptionSection
        title={tStd(t, "sections.physical_description", standard)}
        isExpanded={expandedSections.has("physical_description")}
        isComplete={sectionCompletion.physical_description}
        onToggle={() => toggleSection("physical_description")}
      >
        <div className="space-y-4" id="section-physical_description">
          <div>
            <FieldLabel
              label={tStd(t, "fields.extent", standard)}
              required={isRequired("extent")}
            />
            <input
              type="text"
              className={inputClass}
              value={entry.extent ?? ""}
              onChange={handleChange("extent")}
              disabled={isReadOnly}
              placeholder={t("fields.extent_placeholder")}
            />
            <FieldError error={resolvedErrors.extent} />
          </div>
        </div>
      </DescriptionSection>

      {/* 3. Content */}
      <DescriptionSection
        title={tStd(t, "sections.content", standard)}
        isExpanded={expandedSections.has("content")}
        isComplete={sectionCompletion.content}
        onToggle={() => toggleSection("content")}
      >
        <div className="space-y-4" id="section-content">
          {/* Scope and content */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.scopeContent", standard)}
              required={isRequired("scopeContent")}
            />
            <textarea
              className={`${textareaClass} min-h-[100px]`}
              value={entry.scopeContent ?? ""}
              onChange={handleChange("scopeContent")}
              disabled={isReadOnly}
            />
            <FieldError error={resolvedErrors.scopeContent} />
          </div>

          {/* Language */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.language", standard)}
              required={isRequired("language")}
            />
            <input
              type="text"
              className={inputClass}
              value={entry.language ?? ""}
              onChange={handleChange("language")}
              disabled={isReadOnly}
              placeholder={t("fields.language_placeholder")}
            />
            <FieldError error={resolvedErrors.language} />
          </div>

          {/* Original reference (entries-table extension; not on standard
              config — kept as cataloguing-side hint via the existing
              `(entry as any).originalReference` access pattern). */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.originalReference", standard)}
              optional
            />
            <textarea
              className={`${textareaClass} min-h-[60px]`}
              value={(entry as { originalReference?: string }).originalReference ?? ""}
              onChange={handleChange("originalReference")}
              disabled={isReadOnly}
            />
          </div>
        </div>
      </DescriptionSection>

      {/* 4. Notes */}
      <DescriptionSection
        title={tStd(t, "sections.notes", standard)}
        isExpanded={expandedSections.has("notes")}
        isComplete={sectionCompletion.notes}
        onToggle={() => toggleSection("notes")}
      >
        <div className="space-y-4" id="section-notes">
          {/* General notes (entries.description_notes) */}
          <div>
            <FieldLabel label={tStd(t, "fields.notes", standard)} optional />
            <textarea
              className={`${textareaClass} min-h-[80px]`}
              value={entry.descriptionNotes ?? ""}
              onChange={handleChange("descriptionNotes")}
              disabled={isReadOnly}
            />
          </div>

          {/* Archivist notes */}
          <div>
            <FieldLabel
              label={tStd(t, "fields.internalNotes", standard)}
              optional
            />
            <textarea
              className={`${textareaClass} min-h-[80px]`}
              value={entry.internalNotes ?? ""}
              onChange={handleChange("internalNotes")}
              disabled={isReadOnly}
            />
          </div>
        </div>
      </DescriptionSection>

      {/* 5. People and places named in the entry */}
      {links && (
        <DescriptionSection
          title={tStd(t, "sections.entities_places", standard)}
          isExpanded={expandedSections.has("entities_places")}
          isComplete={links.entities.length + links.places.length > 0}
          onToggle={() => toggleSection("entities_places")}
        >
          <div className="space-y-6">
            <div>
              <h4 className="mb-2 font-sans text-sm font-medium text-indigo">{t("links.people")}</h4>
              {!links.canEdit && links.entities.length === 0 && !links.hidden?.entities.length && (
                <p className="font-sans text-sm text-stone-500">{t("links.no_people")}</p>
              )}
              <EntityLinker
                descriptionId={links.entryId}
                entryId={links.entryId}
                links={links.entities.map((l) => ({ ...l, descriptionId: l.entryId }))}
                roles={links.roles}
                isEditing={links.canEdit}
                roleFixIds={links.roleFixIds}
                pending={links.pending?.entity}
                onPropose={links.onPropose ? (name) => links.onPropose!("entity", name) : undefined}
                onResend={links.onResend}
              />
              {links.hidden && <HiddenEntryLinks kind="entity" links={links.hidden.entities} />}
            </div>
            <div>
              <h4 className="mb-2 font-sans text-sm font-medium text-indigo">{t("links.places")}</h4>
              {!links.canEdit && links.places.length === 0 && !links.hidden?.places.length && (
                <p className="font-sans text-sm text-stone-500">{t("links.no_places")}</p>
              )}
              <PlaceLinker
                descriptionId={links.entryId}
                entryId={links.entryId}
                links={links.places.map((l) => ({ ...l, descriptionId: l.entryId, placeLabel: l.placeLabel ?? l.placeDisplayName }))}
                roles={links.roles}
                isEditing={links.canEdit}
                roleFixIds={links.roleFixIds}
                pending={links.pending?.place}
                onPropose={links.onPropose ? (name) => links.onPropose!("place", name) : undefined}
                onResend={links.onResend}
              />
              {links.hidden && <HiddenEntryLinks kind="place" links={links.hidden.places} />}
            </div>
          </div>
        </DescriptionSection>
      )}

      {/* Submit for review button */}
      {showSubmit && (
        <div className="border-t border-stone-200 pt-4">
          <button
            type="button"
            onClick={onSubmitForReview}
            className="h-11 w-full rounded-md bg-indigo font-sans text-15 font-semibold text-parchment hover:bg-indigo-deep active:bg-indigo-deep"
          >
            {t("actions.enviar_para_revision")}
          </button>
        </div>
      )}
    </div>
  );
}

/* @version v0.12.0 */
