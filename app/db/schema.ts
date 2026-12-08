/**
 * D1 Schema — Drizzle Definitions
 *
 * This module deals with the TypeScript mirror of every table the app
 * reads or writes. Drizzle
 * uses these declarations for two jobs: to produce type-safe query
 * builders so loaders and actions can `select({ title: entries.title })`
 * with full autocomplete, and to generate the SQL migration files under
 * `drizzle/`. The file is the single source of truth for shape; if a
 * column is not here, no query can reference it by name.
 *
 * The tables cluster into four rough groups. First, the template
 * baseline -- `users`, `magicLinks`, `projects`, `projectMembers`,
 * `projectInvites` -- carries authentication and collaborative
 * cataloguing membership. The `users` table includes five role flags
 * (superadmin, collab admin, archive user, user manager, cataloguer)
 * that gate access across the admin back-office.
 *
 * Second, the segmentation and description model: `volumes` and
 * `volumePages` represent bound IIIF volumes at the image level,
 * `entries` represents the tree of documentary units cataloguers
 * segment out of each volume, and `resegmentationFlags` + `qcFlags`
 * capture quality-control signals at the entry and page scope. The
 * `comments` table is the platform's one comment store -- comments are
 * one archival record class. A row targets exactly one of an entry, a
 * page, a QC flag, or a pending decision (four-way DB CHECK), and its
 * author is exactly one of a user or an agency label (CHECK). Page-
 * targeted comments can carry optional image-region coordinates so
 * that a single click becomes a pin and a drag becomes a bounding box.
 * The "region requires a page target" invariant lives in application
 * code because SQLite CHECK cannot express it cleanly alongside the
 * four-way XOR. `activityLog` records every workflow event for the
 * per-user activity page and the project messages feed.
 *
 * Third, the archival data layer: `repositories`, `descriptions`,
 * `entities`, `places`, and the join tables `descriptionEntities` and
 * `descriptionPlaces` -- the source of truth for the published archive.
 * Descriptions form an adjacency-list tree with denormalised depth,
 * child count, and path cache; entity and place records follow
 * ISAAR(CPF) and Linked Places conventions and carry merge pointers
 * for authority consolidation. `drafts` and `changelog` support the
 * autosave and audit loop on the description editor.
 *
 * Fourth, platform bookkeeping: `siteSettings` for superadmin-editable
 * flags, `exportRuns` for the publish pipeline with Cloudflare Workflows
 * tracking columns, and `vocabularyTerms` for the controlled vocabulary
 * hub that governs entity primary-function labels.
 *
 * Fifth, the tenant layer (v0.4): `tenants` carries tenant identity,
 * the four-boolean capability matrix, the descriptive_standard enum,
 * quota fields, and a nullable `disabled_at` column carrying the
 * soft-disable timestamp. `federations` sits one level above tenants
 * (platform > federation > tenant): every tenant carries a
 * `federation_id` and belongs to exactly one federation, standalone
 * tenants being a federation of one. `auditLog` records every operator action
 * that touches tenant data — append-only by trigger (BEFORE UPDATE /
 * BEFORE DELETE both RAISE ABORT), bounded by a CHECK enum on the
 * `action` column. `impersonationHandoffs` is the single-use D1
 * rendezvous between the operator's login-as action on the platform
 * host and the target tenant subdomain's /handoff/impersonation route —
 * mirrors `oauthHandoffs`'s single-use shape but is a separate table
 * to keep the OAuth narrative pure and the role-based impersonation
 * columns clean.
 *
 * Sixth, the preservation registry (migrations 0130 and 0141), federation-scoped
 * and shaped by OCFL: `preservationObjects` (one OCFL object per
 * catalogue unit), `preservationVersions` (one row per version of an
 * object, one per capture round), `preservationCopies` (one row per copy
 * of an object at a location) and `preservationEvents`, the append-only
 * ledger of what happened to them, fixity checks among them.
 * The capability, destination and policy are columns on `federations`.
 * Intake (migration 0142) adds `preservationIntakeRuns`, one row per
 * preservation run of a capture volume, `preservationVolumeHolders`, the
 * run that holds each volume, and `preservationCopyRetryRequests`, the
 * operator's requests to retry the second copy of an object's version.
 *
 * Seventh, `changelog.decisionId` (migration 0131), for the ruling a
 * change file carries out. 0131 also stored cataloguing queries in
 * `pendingDecisions`, with `decisionAssignments` for handing one to
 * someone to answer; 0135 removed both, and the queries' kinds and
 * rulings are kept for the task system that replaces them.
 *
 * Eighth, authorship on authority records (migration 0137):
 * `entities.createdBy`/`updatedBy` and `places.createdBy`/`updatedBy`,
 * as `descriptions` has them.
 *
 * Ninth, the task envelope (migration 0140): `tasks` (one row per piece
 * of work in any module, its state the same for every kind),
 * `taskRecords` (the records a task covers and the access it gives) and
 * `taskEvents` (the append-only log of its transitions), with
 * `changelog.taskId` and `changelog.reviewedBy` for the task a journal
 * row records and the person who approved it, and
 * `tenants.volunteersEnabled`.
 *
 * Per-standard mandatoriness on `descriptions` runs in app-layer Zod
 * validators (`app/lib/validation/descriptions/`) and is invoked at
 * every write boundary: form submit handlers, `/api/description.save`
 * action, and the bulk import path. SQLite CHECK cannot reference
 * another table to test `tenants.descriptive_standard`, so the
 * union-schema descriptions table holds every per-standard field as
 * nullable, and the validator at the write boundary refuses payloads
 * that omit a field mandatory for the tenant's active standard. Bulk
 * import in particular MUST run the validator before INSERT to defend
 * against malformed external data.
 *
 * A handful of columns use deliberate anti-patterns that future
 * contributors should know about. Self-referencing tree columns
 * (`descriptions.parentId`, `entities.mergedInto`, `places.mergedInto`,
 * `places.parentId`) omit `.references()` to avoid Drizzle's recursive
 * FK declaration order trap; the FK still lives in the SQL migration.
 * The `qcFlags.regionCommentId` column exists in D1 from an earlier
 * iteration but is deprecated -- QC flags are image-level by design
 * and no application code reads or writes it any more; the column is
 * left in the database for migration purity and should be treated as
 * legacy for any future schema work.
 *
 * @version v0.11.1
 */

import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  unique,
  primaryKey,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";
import {
  DESCRIPTION_LEVELS,
  RESOURCE_TYPES,
  ENTITY_TYPES,
  CERTAINTY_LEVELS,
  RELATION_CERTAINTIES,
  ATTRIBUTION_CERTAINTIES,
  PLACE_TYPES,
  ENTITY_ROLES,
  PLACE_ROLES,
  VOCABULARY_STATUSES,
  VOCABULARY_LISTS,
  FEDERATION_CREDIT_ROLES,
  VOLUME_STATUSES,
  ENTRY_TYPES,
  RESOURCE_TYPES_ES,
  PROJECT_ROLES,
  COMMENT_AUTHOR_ROLES,
  DESCRIPTIVE_STANDARDS,
  QC_PROBLEM_TYPES,
  QC_RESOLUTION_ACTIONS,
  GEONAMES_FCLASSES,
  PIPELINE_RUN_KINDS,
  PIPELINE_LEDGER_RUN_KINDS,
  CAPTURE_REVIEW_RUN_STATUSES,
  CAPTURE_REVIEW_PURGE_STATUSES,
  PIPELINE_VOLUME_STATES,
  PIPELINE_PLATENS,
  PIPELINE_BACKGROUNDS,
  PIPELINE_OUTPUT_CLASSES,
  PIPELINE_RUN_PURPOSES,
  PIPELINE_RUN_STATUSES,
  PIPELINE_RUN_CHUNK_STATUSES,
  PIPELINE_RUN_VOLUME_STATUSES,
  PIPELINE_STAGES,
  PIPELINE_VERDICTS,
  PIPELINE_PUBLICATION_STATUSES,
  PIPELINE_RETIREMENT_STATUSES,
  CAPTURE_DELIVERY_ROUTES,
  CAPTURE_DELIVERY_STATES,
  CAPTURE_IMAGE_ROLES,
  CAPTURE_QC_DECISIONS,
  CAPTURE_QC_REASONS,
  CAPTURE_QC_SET_STATES,
  CAPTURE_QC_SIDES,
  CAPTURE_QUEUE_ACTIONS,
  CAPTURE_QUEUE_ORIGINS,
  CAPTURE_OPERATOR_ROLES,
  CAPTURE_SCANNER_MODES,
  CAPTURE_PAIRING_STATES,
} from "../lib/validation/enums";
// AUDIT_LOG_ACTIONS lives in a tiny constants module so
// `app/lib/audit.server.ts` (which imports the auditLog table from
// here) can reuse the same source-of-truth array without creating a
// circular dependency. The DB-level CHECK on `audit_log.action`
// (migration 0037) remains the structural source of truth; this
// runtime hint just gives Drizzle TypeScript narrowing.
import { AUDIT_LOG_ACTIONS } from "../lib/audit-actions";
import {
  TASK_EVENTS,
  TASK_ORIGIN_KINDS,
  TASK_RECORD_ACCESS,
  TASK_REVIEW_OUTCOMES,
  TASK_REVIEWER_POOLS,
  TASK_STATES,
} from "../lib/tasks/types";

// The nine crowdsourcing-subtree tables declare `tenant_id` NOT NULL
// with NO Drizzle `.default(...)`: `tenantId` is therefore REQUIRED in
// each table's `$inferInsert` type, so TypeScript forces every writer to
// supply it explicitly (resolved from the row's natural parent -- project
// -> volume -> entry/page inheritance -- or the session tenant at the
// roots). The DB-level `DEFAULT '<neogranadina-uuid>'` that migration
// 0042 stamped on these columns remains in the SQLite schema as inert
// metadata: SQLite cannot drop a column default without the table rebuild
// prohibited for these populated cascade-parent tables (0042 header), and
// because no writer omits the column, that default is never consulted.
// The authority tables (entities/places/vocabulary_terms) carry
// `federation_id` as their required scope; drafts sit at a root (session
// tenant), keyed by (record_id, record_type) rather than under a volume.
// entities and places additionally carry an OPTIONAL `tenant_id`
// (migration 0067) whose NULL means "federation-shared" — it is an
// ownership marker inside the federation, not a second required scope,
// and it is the one `tenant_id` in the schema that a writer may leave
// unset.

export const tenants = sqliteTable(
  "tenants",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["tenant", "platform"] }).notNull().default("tenant"),
    descriptiveStandard: text("descriptive_standard", { enum: [...DESCRIPTIVE_STANDARDS] }),
    status: text("status", { enum: ["active", "suspended"] }).notNull().default("active"),
    workSystemEnabled: integer("crowdsourcing_enabled", { mode: "boolean" }).notNull().default(false),
    vocabularyHubEnabled: integer("vocabulary_hub_enabled", { mode: "boolean" }).notNull().default(true),
    publishPipelineEnabled: integer("publish_pipeline_enabled", { mode: "boolean" }).notNull().default(true),
    multiRepositoryEnabled: integer("multi_repository_enabled", { mode: "boolean" }).notNull().default(false),
    // Gates the entity/place authority surface (migration 0058). DEFAULT
    // true keeps the rollout behaviour-neutral; the greenfield member
    // tenants (komuni, sbmal) launch strings-only with it off.
    authoritiesEnabled: integer("authorities_enabled", { mode: "boolean" }).notNull().default(true),
    // Gates the bulk-import surface (migration 0061). DEFAULT false —
    // bulk upsert is operator-granted per tenant when an import is
    // actually planned.
    importsEnabled: integer("imports_enabled", { mode: "boolean" }).notNull().default(false),
    // Gates the media pipeline surface (migration 0081). DEFAULT false —
    // image operations are operator-granted per tenant.
    mediaPipelineEnabled: integer("media_pipeline_enabled", { mode: "boolean" }).notNull().default(false),
    // Gates the Digitization section and its screens (migration 0098).
    // DEFAULT false — operator-granted per tenant that works with a
    // Captua scanner.
    digitizationEnabled: integer("digitization_enabled", { mode: "boolean" }).notNull().default(false),
    quotaStorageBytes: integer("quota_storage_bytes"),
    // Soft-disable timestamp (migration 0039). Nullable — NULL means
    // active. When set, getTenantFromRequest 404s the tenant subdomain
    // unless the request pathname starts with /operator/ (the operator
    // carve-out exists so a disabled tenant remains recoverable from
    // the operator surface).
    disabledAt: integer("disabled_at"),
    // The federation this tenant belongs to (federation spec §2 — every
    // tenant is in exactly one federation; a standalone tenant is a
    // federation of one). Declared `.notNull()` so reads type it as
    // `string` and every insert must supply it (there is no safe default
    // federation — see migration 0044's header), but the underlying D1
    // column is nullable-with-FK: migration 0044 adds it via
    // `ADD COLUMN federation_id TEXT REFERENCES federations(id)` (SQLite
    // forbids NOT NULL + REFERENCES on ADD COLUMN, and the table-rebuild
    // alternative is prohibited) and back-fills every current tenant, so
    // no NULL survives. Provisioning a new tenant must create its
    // federation-of-one and set this column in the same batch.
    //
    // `.references()` is deliberately OMITTED: tenants <-> federations is
    // a circular FK pair (federations.leadTenantId already points back
    // here), and declaring both directions in Drizzle triggers the
    // recursive-declaration trap (TS7022) — the same reason the
    // self-referencing tree columns above omit it. The real FK lives in
    // the SQL migration (0044) and the test harness; this is the one
    // side dropped to break the type cycle.
    federationId: text("federation_id").notNull(),
    // Authority code prefixes for records this tenant MAINTAINS
    // (migration 0068). Set only on a tenant that mints its OWN
    // authority records — i.e. one whose federation keeps sharing off,
    // so `requireAuthorityMint` resolves the tenant as the owner. SBMAL
    // carries 'sbmal-e' / 'sbmal-p'; every other tenant is NULL because
    // its mints resolve to the federation row instead.
    //
    // The prefix names the maintaining agency, and is stored rather than
    // derived from anything: it must NOT follow `entities.tenantId`,
    // which is mutable, because a later ownership transfer would then
    // falsify codes already published as citable identifiers. NULL means
    // "no prefix configured", and the mint path throws on it rather than
    // fall back to another institution's mark.
    entityCodePrefix: text("entity_code_prefix"),
    placeCodePrefix: text("place_code_prefix"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // Manifest settings (migration 0090). The public site that shows the
    // tenant's descriptions, the provider a manifest names, and where
    // each description's METS file is published. Null means the
    // manifest leaves that part out.
    publicSiteUrl: text("public_site_url"),
    publicSiteName: text("public_site_name"),
    providerName: text("provider_name"),
    providerUrl: text("provider_url"),
    metsBaseUrl: text("mets_base_url"),
    // The language the workspace's pages are shown in to a visitor who
    // has not chosen one (migration 0113). It ranks below `?lang=` and
    // the `lang` cookie and above Accept-Language
    // (`app/middleware/i18next.ts`). NULL means no default: the
    // browser's language decides.
    defaultLocale: text("default_locale", { enum: ["en", "es"] }),
    // Volunteers capability (migration 0140): people who reach only the
    // records their tasks cover. On only with the work system, which the
    // migration's CHECK holds against `crowdsourcing_enabled`.
    volunteersEnabled: integer("volunteers_enabled", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    uniqueIndex("tenants_slug_idx").on(table.slug),
    index("tenants_kind_idx").on(table.kind),
    index("tenants_federation_idx").on(table.federationId),
  ],
);

// federations sit one scoping level above tenants (platform >
// federation > tenant). Every tenant references exactly one federation
// via tenants.federationId; a standalone tenant is a federation of one
// whose lead is itself. Authorities (entities, places, vocabulary terms)
// become federation-scoped in a later migration, shared across all
// member tenants of a federation. `leadTenantId` is a real FK back to
// tenants, making tenants <-> federations a circular FK pair — see
// migration 0044 for how creation/seeding/teardown sequence around it
// (D1 has no DEFERRED FK support).
export const federations = sqliteTable(
  "federations",
  {
    id: text("id").primaryKey(),
    // Not routable; admin/display only (federations have no host — the
    // lead tenant's host renders federation-level surfaces).
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    leadTenantId: text("lead_tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    status: text("status", { enum: ["active", "suspended"] }).notNull().default("active"),
    // Operator-set gate on whether this federation can have members at
    // all (federation spec §5). Default off: every federation starts as
    // a federation-of-one. Neogranadina and AMPL are enabled at
    // provisioning; the platform federation-of-one stays off.
    multiMemberEnabled: integer("multi_member_enabled", { mode: "boolean" })
      .notNull()
      .default(false),
    // Operator-set gate on whether this federation's authority space is
    // SHARED by default (migration 0067). Sibling of
    // `multiMemberEnabled` in every respect: boolean, NOT NULL, default
    // off. It governs what new authority minting DEFAULTS to, not what
    // is permitted — off mints tenant-owned entities/places (the minting
    // tenant's id lands in `entities.tenantId` / `places.tenantId`), on
    // mints federation-shared ones (NULL owner, steward-gated as
    // before). A federation whose members genuinely share people and
    // places turns it on; one whose members are unrelated archives
    // co-located for operational reasons leaves it off.
    sharedAuthoritiesEnabled: integer("shared_authorities_enabled", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    // Authority code prefixes for records this federation MAINTAINS
    // (migration 0068) — the shared-space counterpart of the identical
    // pair on `tenants`. A record minted into a shared authority space
    // (`entities.tenantId` NULL) takes its prefix from here; a
    // tenant-owned one takes it from the tenant row. The Neogranadina
    // federation carries 'ne' / 'nl', the series its ~78K existing codes
    // already use; every other federation is NULL until provisioned.
    //
    // Stored as the FINISHED prefix string, not a slug plus a derived
    // type letter, because Neogranadina's form fuses the type letter
    // into a two-letter mnemonic ('ne' = entidad, 'nl' = lugar) while
    // the general form separates it ('sbmal-e', 'sbmal-p'). The
    // generator's `${prefix}-${chars}` covers both with no branching.
    entityCodePrefix: text("entity_code_prefix"),
    placeCodePrefix: text("place_code_prefix"),
    createdAt: integer("created_at").notNull(),
    // Storage destination (migration 0091): the buckets the media
    // pipeline writes the federation's tiles, page text and manifests
    // to, each tenant's under its slug, the masters bucket the runner
    // reads, and the prefix of the Worker secrets holding Fisqua's keys.
    // Names and addresses only, never keys. Written by the operator's
    // federation storage command; null means the pipeline refuses every
    // tenant of the federation.
    pipelineDeliveryEndpoint: text("pipeline_delivery_endpoint"),
    pipelineTilesBucket: text("pipeline_tiles_bucket"),
    pipelineMastersBucket: text("pipeline_masters_bucket"),
    pipelineImageBaseUrl: text("pipeline_image_base_url"),
    manifestEndpoint: text("manifest_endpoint"),
    manifestBucket: text("manifest_bucket"),
    manifestBaseUrl: text("manifest_base_url"),
    storageSecretPrefix: text("storage_secret_prefix"),
    // The private bucket the review run writes review tiles to, each
    // tenant's under its slug (migration 0097). Optional: a federation
    // without it is still a complete destination, and its volumes skip
    // the review run.
    pipelineReviewTilesBucket: text("pipeline_review_tiles_bucket"),
    // Who publishes the federation's records, as its METS creator agent
    // names it (migration 0118): the organisation, its tax or
    // registration number as printed, where it is, and its web address.
    // A null name falls back to the lead tenant's provider name, then
    // the federation name.
    publisherName: text("publisher_name"),
    publisherTaxId: text("publisher_tax_id"),
    publisherLocation: text("publisher_location"),
    publisherUrl: text("publisher_url"),
    // The rest of the publisher record (migrations 0119 and 0120). `name`
    // above is the display name. The email is the publisher's contact
    // address; the logo key is an object key in the federation's manifests
    // bucket, under `institutions/`. Prose is an es/en pair, either of
    // which may be null. The site citation template is used for the
    // colophon, the record template on description pages. The catalogue
    // licence is held per repository. All nullable.
    publisherEmail: text("publisher_email"),
    publisherLogoKey: text("publisher_logo_key"),
    descriptionEs: text("description_es"),
    descriptionEn: text("description_en"),
    termsOfUseEs: text("terms_of_use_es"),
    termsOfUseEn: text("terms_of_use_en"),
    privacyEs: text("privacy_es"),
    privacyEn: text("privacy_en"),
    takedownEs: text("takedown_es"),
    takedownEn: text("takedown_en"),
    citationTemplateSiteEs: text("citation_template_site_es"),
    citationTemplateSiteEn: text("citation_template_site_en"),
    citationTemplateRecordEs: text("citation_template_record_es"),
    citationTemplateRecordEn: text("citation_template_record_en"),
    // Where the federation's materials are hosted (migration 0122), free
    // text in each language, used as written in every member repository's
    // attribution line after its credit statement. Nullable: a federation
    // without one gets a line without it.
    hostingStatementEs: text("hosting_statement_es"),
    hostingStatementEn: text("hosting_statement_en"),
    // Preservation (migration 0130). The capability is federation-scoped
    // and operator-set, off by default; `hasCapability(tenant,
    // "preservation")` reads it through `withFederationCapabilities` in
    // `app/lib/tenant.ts`. The destination is names and addresses only,
    // never keys: the canonical bucket and its S3 endpoint, the
    // second-copy location type and its root folder, and the prefix of
    // the runner secrets holding the keys for both. Written by the
    // operator's `set-federation-preservation` command. The policy is a
    // JSON object read by `app/lib/preservation/policy.ts`; NULL means
    // the defaults.
    preservationEnabled: integer("preservation_enabled", { mode: "boolean" })
      .notNull()
      .default(false),
    preservationBucket: text("preservation_bucket"),
    preservationEndpoint: text("preservation_endpoint"),
    preservationSecondCopyType: text("preservation_second_copy_type", {
      enum: ["dropbox", "b2", "nas", "other"],
    }),
    preservationSecondCopyRoot: text("preservation_second_copy_root"),
    // The Dropbox namespace the second copy's root lies in (migration
    // 0144): the id of a team's root namespace, digits only, for a root
    // inside a team folder; NULL for the personal space.
    preservationSecondCopyRootNamespace: text("preservation_second_copy_root_namespace"),
    preservationSecretPrefix: text("preservation_secret_prefix"),
    preservationPolicy: text("preservation_policy"),
  },
  (table) => [
    uniqueIndex("federations_slug_idx").on(table.slug),
    index("federations_lead_tenant_idx").on(table.leadTenantId),
  ],
);

// The partners, funders, developers and hosts a federation credits
// (migration 0119), shown in `position` order. Part of the federation's
// record: deleted with it (ON DELETE CASCADE). The logo key is an object
// key in the federation's manifests bucket.
export const federationCredits = sqliteTable(
  "federation_credits",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    role: text("role", { enum: [...FEDERATION_CREDIT_ROLES] }).notNull(),
    url: text("url"),
    logoKey: text("logo_key"),
    position: integer("position").notNull().default(0),
  },
  (table) => [
    index("federation_credits_federation_idx").on(table.federationId, table.position),
  ],
);

// How often the notification sweep may email a user (0074). `15min` is
// the floor because it is the cron tick; `off` writes no outbox rows at
// all — the preference is prospective, so switching back on does not
// replay events accrued while off.
export const DIGEST_FREQUENCIES = [
  "15min",
  "hourly",
  "daily",
  "weekly",
  "off",
] as const;

/**
 * What a new account gets until someone chooses otherwise.
 *
 * Hourly until 2026-08-20, changed to daily the day the sweep first ran
 * against real users: an hourly digest on a cataloguing workspace is
 * more mail than the work generates, and a partner meeting their first
 * digest should not meet twenty-four of them.
 *
 * Every `insert(users)` site passes this explicitly rather than relying
 * on the column DEFAULT. The deployed DDL still says 'hourly' — SQLite
 * cannot alter a default in place, and rebuilding a table this
 * referenced was not worth it for a value no insert ever omits. If
 * `users` is ever rebuilt for another reason, fold the new default in
 * and this note can go.
 */
export const DEFAULT_DIGEST_FREQUENCY = "daily" satisfies
  (typeof DIGEST_FREQUENCIES)[number];

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "restrict" }),
  email: text("email").notNull().unique(),
  name: text("name"),
  isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
  isSuperAdmin: integer("is_super_admin", { mode: "boolean" }).notNull().default(false),
  isCollabAdmin: integer("is_collab_admin", { mode: "boolean" }).notNull().default(false),
  isArchiveUser: integer("is_archive_user", { mode: "boolean" }).notNull().default(false),
  isUserManager: integer("is_user_manager", { mode: "boolean" }).notNull().default(false),
  isCataloguer: integer("is_cataloguer", { mode: "boolean" }).notNull().default(false),
  // Area-admin flags (0107). Each passes one area of the workspace's
  // administration; `isAdmin` (workspace admin) passes all four. The
  // checks live in app/lib/user-access.server.ts.
  isRecordsAdmin: integer("is_records_admin", { mode: "boolean" }).notNull().default(false),
  isAuthoritiesAdmin: integer("is_authorities_admin", { mode: "boolean" }).notNull().default(false),
  isImportsAdmin: integer("is_imports_admin", { mode: "boolean" }).notNull().default(false),
  isDigitizationAdmin: integer("is_digitization_admin", { mode: "boolean" }).notNull().default(false),
  // Platform admin (0114): at home in every live workspace (kind
  // `tenant`, not disabled) with every role flag on, whatever
  // `tenantId` holds (app/lib/platform-admin.server.ts). Not a role
  // flag: the users screens never write it; only the operator command
  // scripts/commands/set-platform-admin.ts does.
  isPlatformAdmin: integer("is_platform_admin", { mode: "boolean" }).notNull().default(false),
  // Notification and language preferences (0074). `lastDigestAt` is the
  // sweep's per-user clock: due when now - lastDigestAt >= interval,
  // drift-based rather than wall-clock-anchored. `locale` is persisted
  // from the /configuracion language toggle and read by the digest
  // renderer; NULL falls back to the app's fallback language (es).
  digestFrequency: text("digest_frequency", { enum: [...DIGEST_FREQUENCIES] })
    .notNull()
    .default("daily"),
  lastDigestAt: integer("last_digest_at"),
  locale: text("locale", { enum: ["en", "es"] }),
  lastActiveAt: integer("last_active_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  githubId: text("github_id").unique(),
});

// federation_memberships (migration 0049) is the grant join table:
// a row `(userId, federationId, role)` lets a user whose HOME tenant is
// elsewhere act in every tenant of `federationId` at the effective role
// its `role` maps to -- generalising the platform -> tenant impersonation
// mechanism one scoping level down (federation spec §3/§4). `role` is a
// bounded enum: `steward` (admin-equivalent in member tenants; full
// member-tenant setup/management) or `staff` (cataloguer/editor-equivalent;
// never member-tenant administration -- invariant I6). Both FKs are
// ON DELETE CASCADE (a membership is meaningless once its user or
// federation is gone). `UNIQUE (userId, federationId)` makes a user's
// role in a federation single-valued -- a role change is an UPDATE, not a
// second row. Grant resolution and effective-role mapping live in
// app/lib/federation.server.ts; this table only stores the grant.
export const federationMemberships = sqliteTable(
  "federation_memberships",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["steward", "staff"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("fed_memberships_user_federation_idx").on(
      table.userId,
      table.federationId,
    ),
    index("fed_memberships_federation_idx").on(table.federationId),
  ],
);

// oauth_handoffs (migration 0038) is the ephemeral, single-use rendezvous
// table that lets the apex GitHub OAuth callback hand a freshly
// authenticated user off to a tenant subdomain. An earlier design tried
// to register one callback URL per tenant in the GitHub OAuth App; that
// model is structurally infeasible because GitHub OAuth Apps allow exactly
// one Authorization callback URL (GitHub Apps — a different product —
// allow multiple). The current design: apex completes OAuth at a single
// registered callback URL, inserts a row here keyed by an opaque 256-bit
// id, and 302s the browser to the tenant subdomain's /handoff?t= route,
// which atomically consumes the row and finalises the session.
//
// Single-use semantics: the consume helper in app/lib/oauth-handoff.server.ts
// issues a single UPDATE … RETURNING that flips consumed=0 to consumed=1
// only when expires_at > now AND consumed = 0. Replay attempts fail at the
// rowcount-zero branch and the route returns 410.
//
// TTL: rows expire 30s after creation. The browser hop is sub-second on
// the happy path; 30s is generous slack for slow mobile networks while
// keeping the replay window narrow if the token leaks via referer or
// browser history.
//
// No foreign keys: the row is ephemeral and the email + return_to_slug
// stored here are re-validated on consume against a fresh user lookup
// and a fresh tenant resolution from the request host. FKs would only
// add a delete-cascade hazard during tenant suspension or user deletion
// without buying any safety the runtime checks don't already give us.
export const oauthHandoffs = sqliteTable("oauth_handoffs", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  githubId: text("github_id").notNull(),
  githubLogin: text("github_login").notNull(),
  returnToSlug: text("return_to_slug").notNull(),
  expiresAt: integer("expires_at").notNull(),
  consumed: integer("consumed", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at").notNull(),
});

// audit_log (migration 0037) records every operator action that touches
// tenant data. Append-only by trigger (BEFORE UPDATE / BEFORE DELETE
// both RAISE ABORT) and bounded by a CHECK enum on the `action`
// column. Drizzle does not model SQL CHECK constraints or triggers —
// the bounded action enum is enforced via the `enum:` runtime hint
// (TypeScript-level), and the actual CHECK + immutability triggers
// live only in 0037.
//
// Mixed FK delete behaviours: actor_user_id ON DELETE SET NULL paired
// with denormalised actor_user_id_text NOT NULL for forensic
// continuity. actor_tenant_id and target_tenant_id ON DELETE RESTRICT
// — no tenant deletion in v0.4.
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    createdAt: integer("created_at").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorUserIdText: text("actor_user_id_text").notNull(),
    actorTenantId: text("actor_tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    action: text("action", {
      enum: AUDIT_LOG_ACTIONS,
    }).notNull(),
    targetTenantId: text("target_tenant_id").references(() => tenants.id, { onDelete: "restrict" }),
    targetObjectKind: text("target_object_kind"),
    targetObjectId: text("target_object_id"),
    impersonationSessionId: text("impersonation_session_id"),
    details: text("details"),
  },
  (table) => [
    index("audit_log_target_tenant_idx").on(table.targetTenantId, table.createdAt),
    index("audit_log_actor_user_idx").on(table.actorUserId, table.createdAt),
    index("audit_log_created_idx").on(table.createdAt),
  ],
);

// impersonation_handoffs (migration 0039) is the single-use D1 row the
// operator login-as flow inserts on platform.fisqua.org and the tenant
// subdomain's /handoff/impersonation route consumes. Mirrors
// oauth_handoffs's single-use shape but is a separate table: keeps the
// OAuth narrative pure, gives audit_log.impersonation_session_id a
// clean FK-conceptual target, and lets the role-based impersonation
// columns (target_tenant_id, target_role) shed the OAuth-shape pollution.
//
// Single-use semantics: consumeImpersonationHandoff in
// app/lib/impersonation-handoff.server.ts issues a single
// UPDATE … RETURNING that flips consumed=0 → consumed=1 only when
// expires_at > now AND consumed = 0. Replay attempts fail at the
// rowcount-zero branch and the handoff route returns 410.
//
// TTL: 30s (IMPERSONATION_HANDOFF_TTL_MS). Browser hop is sub-second on the
// happy path; 30s slack for slow networks; narrow replay window if the
// token leaks via referer or browser history.
export const impersonationHandoffs = sqliteTable(
  "impersonation_handoffs",
  {
    id: text("id").primaryKey(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    targetTenantId: text("target_tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    targetRole: text("target_role", {
      enum: [
        "isAdmin",
        "isSuperAdmin",
        "isCollabAdmin",
        "isArchiveUser",
        "isUserManager",
        "isCataloguer",
      ],
    }).notNull(),
    reason: text("reason"),
    expiresAt: integer("expires_at").notNull(),
    consumed: integer("consumed", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("impersonation_handoffs_expires_idx").on(table.expiresAt),
    index("impersonation_handoffs_actor_idx").on(table.actorUserId, table.createdAt),
  ],
);

export const magicLinks = sqliteTable(
  "magic_links",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    userId: text("user_id").notNull().references(() => users.id),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("magic_links_token_idx").on(table.token),
    index("magic_links_expires_idx").on(table.expiresAt),
  ]
);

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  conventions: text("conventions"),       // markdown guidelines
  settings: text("settings"),             // JSON blob for app-specific config
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  archivedAt: integer("archived_at"),
});

export const projectMembers = sqliteTable(
  "project_members",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull().references(() => projects.id),
    userId: text("user_id").notNull().references(() => users.id),
    role: text("role", { enum: [...PROJECT_ROLES] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("pm_project_idx").on(table.projectId),
    index("pm_user_idx").on(table.userId),
    index("pm_project_user_idx").on(table.projectId, table.userId),
  ]
);

export const projectInvites = sqliteTable("project_invites", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id),
  email: text("email").notNull(),
  roles: text("roles").notNull(),
  invitedBy: text("invited_by").notNull().references(() => users.id),
  token: text("token").notNull().unique(),
  expiresAt: integer("expires_at").notNull(),
  acceptedAt: integer("accepted_at"),
  createdAt: integer("created_at").notNull(),
});

// --- EXTENSION POINT --- add your domain-specific tables below

export const volumes = sqliteTable(
  "volumes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    projectId: text("project_id").notNull().references(() => projects.id),
    name: text("name").notNull(),
    referenceCode: text("reference_code").notNull(),
    manifestUrl: text("manifest_url").notNull(),
    pageCount: integer("page_count").notNull(),
    status: text("status", {
      enum: [...VOLUME_STATUSES],
    })
      .notNull()
      .default("unstarted"),
    assignedTo: text("assigned_to").references(() => users.id),
    assignedReviewer: text("assigned_reviewer").references(() => users.id),
    reviewComment: text("review_comment"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // The description this volume catalogues (migration 0139). A volume's
    // identity is its description, as for `pipelineVolumes` and
    // `preservationUnits`; RESTRICT keeps the description while the
    // volume exists. NULL for a volume whose code matched no description,
    // or a second volume with one code, when 0139 ran.
    descriptionId: text("description_id").references(() => descriptions.id, { onDelete: "restrict" }),
  },
  (table) => [
    index("vol_project_idx").on(table.projectId),
    index("vol_status_idx").on(table.projectId, table.status),
    uniqueIndex("volumes_description_idx")
      .on(table.tenantId, table.descriptionId)
      .where(sql`description_id IS NOT NULL`),
  ]
);

// Which projects hold which volume (migration 0139). A volume description
// is stored once, with its pages, and can be in several projects of its
// workspace. `volumes.projectId` remains the first holding project until
// a later release drops it.
export const projectVolumes = sqliteTable(
  "project_volumes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    volumeId: text("volume_id")
      .notNull()
      .references(() => volumes.id, { onDelete: "cascade" }),
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    addedAt: integer("added_at").notNull(),
  },
  (table) => [
    uniqueIndex("project_volumes_project_volume_idx").on(table.projectId, table.volumeId),
    index("project_volumes_volume_idx").on(table.volumeId),
    index("project_volumes_tenant_project_idx").on(table.tenantId, table.projectId),
  ]
);

export const volumePages = sqliteTable(
  "volume_pages",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    volumeId: text("volume_id")
      .notNull()
      .references(() => volumes.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    imageUrl: text("image_url").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    label: text("label"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("vp_volume_idx").on(table.volumeId),
    index("vp_volume_pos_idx").on(table.volumeId, table.position),
  ]
);

// Entries carry their own copy of the descriptive fields
// (`translatedTitle` through `descriptionLevel` below) even though the
// same concepts exist as columns on `descriptions`. The split is
// deliberate: an entry's fields are the crowdsourcing WORKING copy --
// draft data with its own review lifecycle (`descriptionStatus`),
// edited through the project workflow -- while a `descriptions` row is
// the canonical archival record read by the catalogue and the export
// pipeline. Promotion (`app/lib/promote/promote.server.ts`) is the one
// bridge between them: it validates an approved entry and copies the
// mapped fields onto a fresh `descriptions` row, recording the link in
// `promotedDescriptionId`. After promotion the description is the
// authoritative copy; the entry keeps its fields as the record of what
// was promoted.
export const entries = sqliteTable(
  "entries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    volumeId: text("volume_id")
      .notNull()
      .references(() => volumes.id),
    parentId: text("parent_id"), // null = top-level entry
    position: integer("position").notNull(), // 0-based sibling order
    startPage: integer("start_page").notNull(), // 1-based page number
    startY: real("start_y").notNull().default(0), // 0.0 = top of page
    endPage: integer("end_page"), // explicit for children, null for top-level
    endY: real("end_y"), // fraction 0-1, null for top-level
    type: text("type", {
      enum: [...ENTRY_TYPES],
    }), // nullable: unset by default
    // Per-project document subtype label (e.g. "Escritura", "Poder", or a
    // free-typed "OTRO" value). Only meaningful when `type = 'item'`; null
    // for every other entry type. Free-form TEXT -- the authoritative list
    // lives in each project's `settings.documentSubtypes` JSON, seeded from
    // `app/_data/document-subtypes.ts :: DEFAULT_DOCUMENT_SUBTYPES`.
    subtype: text("subtype"),
    title: text("title"),
    modifiedBy: text("modified_by").references(() => users.id),
    // Description status and assignment
    descriptionStatus: text("description_status", {
      enum: ["unassigned", "assigned", "in_progress", "described", "reviewed", "approved", "sent_back", "promoted"],
    }).default("unassigned"),
    assignedDescriber: text("assigned_describer").references(() => users.id),
    assignedDescriptionReviewer: text("assigned_description_reviewer").references(() => users.id),
    // Description metadata fields
    translatedTitle: text("translated_title"),
    resourceType: text("resource_type", {
      enum: [...RESOURCE_TYPES_ES],
    }),
    dateExpression: text("date_expression"),
    dateStart: text("date_start"),
    dateEnd: text("date_end"),
    extent: text("extent"),
    scopeContent: text("scope_content"),
    language: text("language"),
    descriptionNotes: text("description_notes"),
    internalNotes: text("internal_notes"),
    descriptionLevel: text("description_level").default("item"),
    promotedDescriptionId: text("promoted_description_id").references(() => descriptions.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("entry_volume_idx").on(table.volumeId),
    index("entry_parent_idx").on(table.parentId),
    index("entry_volume_pos_idx").on(table.volumeId, table.position),
    index("entry_promoted_idx").on(table.promotedDescriptionId),
  ]
);

export const resegmentationFlags = sqliteTable(
  "resegmentation_flags",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    volumeId: text("volume_id").notNull().references(() => volumes.id),
    reportedBy: text("reported_by").notNull().references(() => users.id),
    entryId: text("entry_id").notNull().references(() => entries.id),
    problemType: text("problem_type", {
      enum: ["incorrect_boundaries", "merged_documents", "split_document", "missing_pages", "other"],
    }).notNull(),
    affectedEntryIds: text("affected_entry_ids").notNull(), // JSON array of entry IDs
    description: text("description").notNull(),
    status: text("status", { enum: ["open", "resolved"] }).notNull().default("open"),
    resolvedBy: text("resolved_by").references(() => users.id),
    resolvedAt: integer("resolved_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("reseg_volume_idx").on(table.volumeId)]
);

// Page-scoped digitisation quality-control flags. Keyed to a volume_page
// so that flags survive entry resegmentation -- an entry's page range may
// change, but the page image does not. Only project leads can transition
// a flag out of 'open'; the app-layer guard lives in `requireProjectRole`
// and the DB CHECK constraints keep the resolution metadata consistent.
//
// `qcFlags` is declared before `comments` because `comments.qcFlagId`
// references it and Drizzle resolves `() => qcFlags.id` at module load.
//
// Legacy column: `region_comment_id` exists in D1 (migration 0031) from an
// earlier iteration that tried to pin a flag to a region-anchored comment.
// Post-ship feedback reverted that direction -- QC flags are image-level
// by design -- but the column is not dropped: per the project's cleanup
// policy we leave unused columns in place and stop reading/writing them.
// The Drizzle schema omits the field; no application code references it.
export const qcFlags = sqliteTable(
  "qc_flags",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    volumeId: text("volume_id")
      .notNull()
      .references(() => volumes.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => volumePages.id, { onDelete: "cascade" }),
    reportedBy: text("reported_by").notNull().references(() => users.id),
    problemType: text("problem_type", {
      enum: [...QC_PROBLEM_TYPES],
    }).notNull(),
    description: text("description").notNull(),
    status: text("status", { enum: ["open", "resolved", "wontfix"] })
      .notNull()
      .default("open"),
    resolutionAction: text("resolution_action", {
      enum: [...QC_RESOLUTION_ACTIONS],
    }),
    resolverNote: text("resolver_note"),
    resolvedBy: text("resolved_by").references(() => users.id),
    resolvedAt: integer("resolved_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("qc_flags_volume_status_idx").on(table.volumeId, table.status),
    index("qc_flags_page_idx").on(table.pageId),
    index("qc_flags_reporter_idx").on(table.reportedBy),
  ]
);

// A comment targets exactly one of: an entry, a page, a QC flag, or a
// pending decision -- enforced by a four-way DB CHECK constraint
// (migration 0071 folded the short-lived decision_comments table in;
// comments are one archival record class). Its author is exactly one
// of a user or an agency label ("Fisqua" for the system's own
// comments) -- CHECK-enforced either/or. tenant_id and volume_id stay
// required for the three volume-anchored targets (DB CHECKs); only
// decision-targeted rows may omit them. Page-targeted comments may
// carry image-region coordinates (region_x/y/w/h as REALs in 0-1
// normalised page space); the "region requires page_id" invariant
// lives in `app/lib/comments.server.ts` rather than a CHECK because
// expressing it alongside the four-way XOR would read awkwardly.
export const comments = sqliteTable(
  "comments",
  {
    id: text("id").primaryKey(),
    // Required unless decision-targeted (DB CHECK); a decision comment
    // copies its decision's tenant (null for federation-level rows).
    tenantId: text("tenant_id"),
    // Denormalised for cheap volume-scoped queries. Required unless
    // decision-targeted (DB CHECK).
    volumeId: text("volume_id").references(() => volumes.id, {
      onDelete: "cascade",
    }),
    // Nullable target columns -- exactly one must be set (DB CHECK).
    entryId: text("entry_id").references(() => entries.id, { onDelete: "cascade" }),
    pageId: text("page_id").references(() => volumePages.id, { onDelete: "cascade" }),
    qcFlagId: text("qc_flag_id").references(() => qcFlags.id, { onDelete: "cascade" }),
    // RESTRICT: a decision carrying its case file is never hard-deleted.
    decisionId: text("decision_id").references(() => pendingDecisions.id, {
      onDelete: "restrict",
    }),
    // Image-region coordinates for page-targeted pins. All four nullable;
    // a single click stores a pin (w=h=0 or NULL), a drag stores a box.
    regionX: real("region_x"),
    regionY: real("region_y"),
    regionW: real("region_w"),
    regionH: real("region_h"),
    parentId: text("parent_id"), // null = top-level, references comments.id for nesting
    // Exactly one of authorId/authorLabel is set (DB CHECK): a person,
    // or an agency ("Fisqua", an import pipeline).
    authorId: text("author_id").references(() => users.id),
    authorLabel: text("author_label"),
    // Role snapshot at post time -- project roles on volume surfaces,
    // tenant roles (admin) on decision threads; null for label authors.
    authorRole: text("author_role", { enum: [...COMMENT_AUTHOR_ROLES] }),
    text: text("text").notNull(),
    // One quoted passage per comment, with its reference ("CMD 134")
    // and an optional epistemic qualifier. The "quoted from this
    // workspace's own catalogue" line is render-time i18n, never stored.
    quote: text("quote"),
    quoteRef: text("quote_ref"),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // Soft-delete, resolve, and last-edit markers. All nullable; a fresh
    // comment has NULL in all five. `deletedAt` is set by
    // `softDeleteComment` and cascades to replies when the deleted row is
    // a root. `resolvedAt`/`resolvedBy` are set only on roots. `editedAt`
    // tracks the last body edit -- coordinate moves bump `updatedAt` but
    // leave `editedAt` alone so the card's "Editado" chip reflects body
    // edits only.
    deletedAt: integer("deleted_at"),
    deletedBy: text("deleted_by").references(() => users.id),
    resolvedAt: integer("resolved_at"),
    resolvedBy: text("resolved_by").references(() => users.id),
    editedAt: integer("edited_at"),
  },
  (table) => [
    index("comment_volume_idx").on(table.volumeId),
    index("comment_entry_idx").on(table.entryId),
    index("comment_page_idx").on(table.pageId),
    index("comment_qc_flag_idx").on(table.qcFlagId),
    index("comment_parent_idx").on(table.parentId),
    index("comment_decision_idx").on(table.decisionId, table.createdAt),
  ]
);

export const activityLog = sqliteTable(
  "activity_log",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    projectId: text("project_id").references(() => projects.id),
    volumeId: text("volume_id").references(() => volumes.id),
    event: text("event", {
      enum: [
        "login",
        "volume_opened",
        "status_changed",
        "review_submitted",
        "assignment_changed",
        "description_status_changed",
        "description_assignment_changed",
        "resegmentation_flagged",
        "comment_added",
        "comment_region_moved",
        "comment_edited",
        "comment_deleted",
        "comment_resolved",
        "comment_unresolved",
        "qc_flag_raised",
        "qc_flag_resolved",
      ],
    }).notNull(),
    detail: text("detail"), // JSON blob for event-specific data
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("al_user_idx").on(table.userId),
    index("al_project_idx").on(table.projectId),
    index("al_created_idx").on(table.createdAt),
  ]
);

// ============================================================================
// Archival management platform tables
// ============================================================================

export const repositories = sqliteTable(
  "repositories",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    code: text("code").notNull(),
    name: text("name").notNull(),
    shortName: text("short_name"),
    countryCode: text("country_code").default("COL"),
    country: text("country"),
    city: text("city"),
    address: text("address"),
    website: text("website"),
    notes: text("notes"),
    rightsText: text("rights_text"),
    displayTitle: text("display_title"),
    subtitle: text("subtitle"),
    heroImageUrl: text("hero_image_url"),
    enabled: integer("enabled", { mode: "boolean" }).default(true),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // Manifest settings (migration 0090): the rights URI and the two
    // languages of the attribution a pipeline manifest carries. Set by
    // the repository; null until it is.
    manifestRights: text("manifest_rights"),
    attributionEn: text("attribution_en"),
    attributionEs: text("attribution_es"),
    // The English subtitle (migration 0119); `subtitle` holds the Spanish.
    subtitleEn: text("subtitle_en"),
    // The ISDIAH record (migration 0119). Other names are a JSON list of
    // strings (a CHECK refuses anything else); the logo key is an object
    // key in the federation's manifests bucket. Contact fields sit beside
    // `address`, `city`, `country` and `website` above. Prose is an es/en
    // pair, either of which may be null. `descriptionLanguage` is the
    // language the record is written in. All nullable.
    otherNames: text("other_names"),
    institutionType: text("institution_type"),
    logoKey: text("logo_key"),
    region: text("region"),
    postalCode: text("postal_code"),
    telephone: text("telephone"),
    email: text("email"),
    holdingsEs: text("holdings_es"),
    holdingsEn: text("holdings_en"),
    historyEs: text("history_es"),
    historyEn: text("history_en"),
    openingTimesEs: text("opening_times_es"),
    openingTimesEn: text("opening_times_en"),
    accessConditionsEs: text("access_conditions_es"),
    accessConditionsEn: text("access_conditions_en"),
    accessibilityEs: text("accessibility_es"),
    accessibilityEn: text("accessibility_en"),
    reproductionServicesEs: text("reproduction_services_es"),
    reproductionServicesEn: text("reproduction_services_en"),
    descriptionLanguage: text("description_language"),
    // The licence on the metadata of this repository's holdings (migration
    // 0120): a URI only, its label derived from it. Nullable.
    catalogueLicenceUri: text("catalogue_licence_uri"),
    // The position of this repository's card on a site's home page,
    // ascending. Nullable: a repository without one sorts after the rest,
    // by name.
    homeOrder: integer("home_order"),
    // The credit statement (migration 0121): who digitized the
    // repository's materials, with whom and with whose support, as free
    // text written per repository. The attribution line uses it as
    // written, between the place and the licence. Nullable.
    creditStatementEs: text("credit_statement_es"),
    creditStatementEn: text("credit_statement_en"),
    // Who made the repository and who last changed it (migration 0138),
    // as on descriptions, entities and places. NULL on every repository
    // made before 0138, and set to NULL when the user is deleted.
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  },
  (table) => [
    // Per-tenant unique (migration 0043): repository codes are unique
    // within a tenant, not globally.
    uniqueIndex("repo_code_idx").on(table.tenantId, table.code),
  ]
);

// The funders and projects behind a repository's holdings (migration
// 0119), shown in `position` order: the funder, its programme, the
// project's identifier (for example 'EAP 1477') and a link. Part of the
// repository's record: deleted with it (ON DELETE CASCADE).
export const repositoryFunders = sqliteTable(
  "repository_funders",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    programme: text("programme"),
    projectId: text("project_id"),
    url: text("url"),
    position: integer("position").notNull().default(0),
  },
  (table) => [
    index("repository_funders_repository_idx").on(table.repositoryId, table.position),
  ],
);

// The canonical archival record. Crowdsourced description work does
// not happen on this table: it accumulates on `entries` (the working
// copy -- see that table's note) and arrives here via promotion, which
// copies an approved entry's mapped fields onto a fresh row. Rows are
// also created directly by the admin description editor and the bulk
// import scripts.
export const descriptions = sqliteTable(
  "descriptions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "restrict" }),
    // Hierarchy (adjacency list with denormalised cache)
    parentId: text("parent_id"), // self-ref; no .references() (see file-level notes)
    position: integer("position").notNull().default(0),
    rootDescriptionId: text("root_description_id"), // self-ref; no .references()
    // Denormalised cache
    depth: integer("depth").notNull().default(0),
    childCount: integer("child_count").notNull().default(0),
    pathCache: text("path_cache").default(""),
    // Classification
    descriptionLevel: text("description_level", { enum: [...DESCRIPTION_LEVELS] }).notNull(),
    resourceType: text("resource_type", { enum: [...RESOURCE_TYPES] }),
    genre: text("genre").default("[]"), // JSON array
    // Identity (ISAD 3.1)
    referenceCode: text("reference_code").notNull(),
    // local_identifier RELAXED to nullable in 0036 (was NOT NULL in v0.3).
    // DACS and RAD do not mandate it; ISAD(G) does not mandate it. The
    // Django export is 99.9% populated so back-filled rows all carry it;
    // this is a forward-looking relaxation for future DACS/RAD tenants.
    localIdentifier: text("local_identifier"),
    title: text("title").notNull(),
    translatedTitle: text("translated_title"),
    uniformTitle: text("uniform_title"),
    // Dates
    dateExpression: text("date_expression"),
    dateStart: text("date_start"), // ISO date string
    dateEnd: text("date_end"), // ISO date string
    dateCertainty: text("date_certainty"),
    // Physical description
    extent: text("extent"),
    dimensions: text("dimensions"),
    medium: text("medium"),
    // Bibliographic
    imprint: text("imprint"),
    editionStatement: text("edition_statement"),
    seriesStatement: text("series_statement"),
    volumeNumber: text("volume_number"),
    issueNumber: text("issue_number"),
    pages: text("pages"),
    // Bibliographic-block "Title of the larger publication" (journal,
    // series, source-edition); 13.6% populated in the legacy data.
    publicationTitle: text("publication_title"),
    // Context (ISAD 3.2)
    provenance: text("provenance"),
    // Content (ISAD 3.3)
    scopeContent: text("scope_content"),
    arrangement: text("arrangement"),
    // Access (ISAD 3.4)
    accessConditions: text("access_conditions"),
    reproductionConditions: text("reproduction_conditions"),
    language: text("language"),
    // Allied materials (ISAD 3.5)
    locationOfOriginals: text("location_of_originals"),
    locationOfCopies: text("location_of_copies"),
    // Dropped in 0036 as empty and restored in 0136: related archival
    // units described in text (ISAD 3.5.3, DACS 6.3).
    relatedMaterials: text("related_materials"),
    // Citations of published works about or based on the material
    // (ISAD 3.5.4, DACS 6.4).
    publicationNote: text("publication_note"),
    findingAids: text("finding_aids"),
    // Bibliographic continued
    sectionTitle: text("section_title"),
    // Notes (ISAD 3.6)
    notes: text("notes"),
    internalNotes: text("internal_notes"),
    // Processing information (ISAD 3.7.1 Archivist's note, DACS 7.1.8):
    // who arranged and described the material, when, and what they did
    // to it. Published, unlike internal notes.
    processingInfo: text("processing_info"),
    // Denormalised for display/search
    creatorDisplay: text("creator_display"),
    placeDisplay: text("place_display"),
    // Digital
    iiifManifestUrl: text("iiif_manifest_url"),
    hasDigital: integer("has_digital", { mode: "boolean" }).default(false),
    // Workflow
    isPublished: integer("is_published", { mode: "boolean" }).default(false),
    // When a publish last wrote the description into its fonds' file
    // (unix ms): the fonds descriptions step sets it, with the time it
    // read the fonds, on every published description it exported, and
    // clears it on the unpublished ones it left out. The publish badge
    // compares it with `updated_at`.
    lastExportedAt: integer("last_exported_at"),
    // Union-schema additions: DACS-only and RAD-only fields landed as
    // nullable text columns. Per-standard mandatoriness is enforced at
    // the app-layer Zod boundary, not at the DB layer (see file-level
    // narrative).
    adminBiogHistory: text("admin_biog_history"),         // DACS 5.1
    preferredCitation: text("preferred_citation"),        // DACS 7.1.5
    acquisitionInfo: text("acquisition_info"),            // DACS 5.2 (custodial history)
    systemOfArrangement: text("system_of_arrangement"),   // RAD 1.7B
    physicalCharacteristics: text("physical_characteristics"), // RAD 1.5B
    // Legacy ids JSON column. Zod-validated at the loader/action layer
    // via `app/lib/validation/legacy-ids.ts`.
    legacyIds: text("legacy_ids").notNull().default("[]"),
    // Audit
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("desc_parent_pos_idx").on(table.parentId, table.position),
    index("desc_root_idx").on(table.rootDescriptionId),
    // Per-tenant unique (migration 0043): reference codes are unique
    // within a tenant, not globally.
    uniqueIndex("desc_ref_code_idx").on(table.tenantId, table.referenceCode),
    index("desc_repo_idx").on(table.repositoryId),
    index("desc_local_id_idx").on(table.localIdentifier),
    // 0112: the digitization queue's revision reads the latest edit.
    index("descriptions_tenant_updated_idx").on(table.tenantId, table.updatedAt),
    // 0116: the publish step reads a fonds' descriptions in id order.
    index("descriptions_tenant_root_id_idx").on(table.tenantId, table.rootDescriptionId, table.id),
  ]
);

export const entities = sqliteTable(
  "entities",
  {
    id: text("id").primaryKey(),
    // Authority scope is the FEDERATION, not the tenant (federation spec
    // §9 step 3, migrations 0045-0048): entities are managed by the federation
    // and shared by all its members. Declared `.notNull()` so reads type
    // it as `string` and every insert must supply it (no safe default
    // federation — see 0044/0045 headers); the underlying D1 column is
    // nullable-with-FK (0045 adds it via ADD COLUMN, 0046 backfills;
    // the table-rebuild alternative is prohibited), but the backfill
    // leaves no NULL. tenant_id was dropped by 0048.
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    // OPTIONAL owner one level below the federation (migration 0067).
    // Deliberately NULLABLE at both the DB and the type layer, because
    // NULL is a meaningful value here rather than a gap:
    //
    //   set  -> tenant-owned. Visible to that tenant only; mutated by
    //           that tenant's own admins with no steward gate.
    //   NULL -> federation-shared. Visible to every member tenant;
    //           mutated only by a federation steward (the 2026-07-08
    //           rule, unchanged).
    //
    // INVARIANT: when `tenantId` is set, this row's `federationId` MUST
    // equal that tenant's federation. Ownership NARROWS scope; it never
    // moves a record between federations. Upheld by construction — the
    // owner is only ever the REQUEST tenant, whose federation is the one
    // the query already filters on — not by a DB constraint (SQLite has
    // no cross-table CHECK).
    //
    // The unique code index below stays (federationId, entityCode):
    // codes are unique federation-wide whether or not a record is owned,
    // so an owned record can later be shared without a collision.
    // Reads must never filter on `federationId` alone — go through
    // `authorityScope()` in `app/lib/authority-ownership.server.ts`.
    tenantId: text("tenant_id").references(() => tenants.id, {
      onDelete: "restrict",
    }),
    // `<agency prefix>-xxxxxx`: `ne-abc234` for a record Neogranadina
    // maintains, `sbmal-e-abc234` for one SBMAL maintains (migration
    // 0068). The prefix names the MAINTAINING agency and is issued once
    // — it is not derived from `tenantId`, which is transferable.
    entityCode: text("entity_code"),
    displayName: text("display_name").notNull(),
    sortName: text("sort_name").notNull(),
    surname: text("surname"),
    givenName: text("given_name"),
    entityType: text("entity_type", { enum: [...ENTITY_TYPES] }).notNull(),
    honorific: text("honorific"),
    primaryFunction: text("primary_function"),
    primaryFunctionId: text("primary_function_id").references(() => vocabularyTerms.id, { onDelete: "set null" }),
    nameVariants: text("name_variants").default("[]"), // JSON array
    datesOfExistence: text("dates_of_existence"),
    dateStart: text("date_start"), // ISO date string
    dateEnd: text("date_end"), // ISO date string
    history: text("history"),
    // legal_status DROPPED in migration 0036 — 0% populated in audit.
    functions: text("functions"),
    sources: text("sources"),
    mergedInto: text("merged_into"), // self-ref; no .references()
    wikidataId: text("wikidata_id"),
    viafId: text("viaf_id"),
    // dbe_id (Diccionario Biográfico Electrónico authority ref) +
    // legacy_ids JSON column.
    dbeId: text("dbe_id"),
    legacyIds: text("legacy_ids").notNull().default("[]"),
    // Notes pair mirroring descriptions' ISAD 3.6 columns (migration
    // 0059): `notes` may eventually publish; `internal_notes` never
    // leaves the admin surface.
    notes: text("notes"),
    internalNotes: text("internal_notes"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // Relations (migration 0125). `gender` is a code of the federation's
    // `gender` vocabulary list, or null when not recorded; Fisqua names
    // no values. `knownOnlyFromRelation` marks a person recorded only
    // because a relation names them. `qualifiedName` tells apart a
    // person known by a given name alone ("María, hija de Pedro Díaz").
    gender: text("gender"),
    knownOnlyFromRelation: integer("known_only_from_relation", { mode: "boolean" }).notNull().default(false),
    qualifiedName: text("qualified_name"),
    // The normalised name the duplicate-candidate job groups records by
    // (migration 0129). Empty until the job fills it.
    nameKey: text("name_key"),
    // Who made the record and who last changed it (migration 0137), as on
    // descriptions. Every write made for a person stamps them; a machine
    // write, or a version move caused by a write to another record,
    // leaves `updatedBy` as it is. Neither is published.
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  },
  (table) => [
    // Codes are unique per FEDERATION (invariant I5), not global —
    // migration 0048 swapped this from UNIQUE(entity_code).
    uniqueIndex("entity_code_idx").on(table.federationId, table.entityCode),
    index("entities_name_key_idx").on(table.federationId, table.nameKey),
    index("entity_sort_name_idx").on(table.sortName),
    index("entity_wikidata_idx").on(table.wikidataId),
    index("entity_pf_id_idx").on(table.primaryFunctionId),
  ]
);

export const places = sqliteTable(
  "places",
  {
    id: text("id").primaryKey(),
    // Federation-scoped authority (see entities.federationId; 0045 adds
    // the column, 0047 backfills). tenant_id was dropped by 0048.
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    // OPTIONAL owner, identical in meaning and invariant to
    // `entities.tenantId` (migration 0067): set = tenant-owned (that
    // tenant's admins mutate it freely), NULL = federation-shared
    // (steward-gated). When set, `federationId` MUST equal that tenant's
    // federation — ownership narrows scope, never moves a record between
    // federations. Reads go through `authorityScope()` in
    // `app/lib/authority-ownership.server.ts`, never through a bare
    // `federationId` filter.
    tenantId: text("tenant_id").references(() => tenants.id, {
      onDelete: "restrict",
    }),
    // `<agency prefix>-xxxxxx`, same rule as `entities.entityCode`:
    // `nl-abc234` for Neogranadina, `sbmal-p-abc234` for SBMAL
    // (migration 0068).
    placeCode: text("place_code"),
    label: text("label").notNull(),
    displayName: text("display_name").notNull(),
    placeType: text("place_type", { enum: [...PLACE_TYPES] }),
    nameVariants: text("name_variants").default("[]"), // JSON array
    parentId: text("parent_id"), // self-ref; no .references()
    latitude: real("latitude"),
    longitude: real("longitude"),
    // Four-value vocabulary (exact/approximate/centroid/uncertain,
    // NULL = not recorded) enforced at the app-layer Zod boundary, not
    // by a DB CHECK; migration 0060 mapped the legacy v2_* pipeline
    // codes into it and archived the originals in legacy_ids. Rows
    // predating the vocabulary may hold values outside the enum -- the
    // Drizzle `enum:` hint is deliberately absent.
    coordinatePrecision: text("coordinate_precision"),
    // historical_gobernacion, historical_partido, historical_region,
    // country_code, admin_level_1, admin_level_2, wikidata_id all
    // DROPPED in migration 0036 — 0% populated in audit.
    // needs_geocoding DROPPED in migration 0060: coordinate status is
    // derived from (latitude, coordinate_precision) instead of stored.
    mergedInto: text("merged_into"), // self-ref; no .references()
    tgnId: text("tgn_id"),
    hgisId: text("hgis_id"),
    whgId: text("whg_id"),
    // fclass (5-value GeoNames feature class) + legacy_ids JSON
    // column. The DB-level CHECK on fclass
    // (`IS NULL OR IN ('P','H','A','T','S')`) lives in the migration;
    // Drizzle's `enum:` hint here is the TypeScript-side mirror.
    fclass: text("fclass", { enum: [...GEONAMES_FCLASSES] }),
    legacyIds: text("legacy_ids").notNull().default("[]"),
    // Notes pair mirroring descriptions' ISAD 3.6 columns (migration
    // 0059): `notes` may eventually publish; `internal_notes` never
    // leaves the admin surface.
    notes: text("notes"),
    internalNotes: text("internal_notes"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // Who made the place and who last changed it (migration 0137), on
    // the rule of `entities.createdBy` and `entities.updatedBy`.
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  },
  (table) => [
    // Codes are unique per FEDERATION (invariant I5) — migration 0048
    // swapped this from UNIQUE(place_code).
    uniqueIndex("place_code_idx").on(table.federationId, table.placeCode),
    index("place_label_idx").on(table.label),
    index("place_tgn_idx").on(table.tgnId),
  ]
);

export const entityFunctions = sqliteTable(
  "entity_functions",
  {
    id: text("id").primaryKey(),
    entityId: text("entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    honorific: text("honorific"),
    function: text("function").notNull(),
    dateStart: text("date_start"), // ISO date string
    dateEnd: text("date_end"), // ISO date string
    dateNote: text("date_note"),
    certainty: text("certainty", { enum: [...CERTAINTY_LEVELS] }).default("probable"),
    source: text("source"),
    notes: text("notes"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("ef_entity_idx").on(table.entityId),
  ]
);

export const descriptionEntities = sqliteTable(
  "description_entities",
  {
    id: text("id").primaryKey(),
    descriptionId: text("description_id")
      .notNull()
      .references(() => descriptions.id, { onDelete: "cascade" }),
    entityId: text("entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "restrict" }),
    role: text("role", { enum: [...ENTITY_ROLES] }).notNull(),
    roleNote: text("role_note"),
    // Dual-track: verbatim Spanish (or original source string) preserved
    // next to the canonical English `role`. Nullable, no CHECK — the
    // migration is `0040_role_raw.sql`.
    roleRaw: text("role_raw"),
    sequence: integer("sequence").notNull().default(0),
    honorific: text("honorific"), // documentary styling
    nameAsRecorded: text("name_as_recorded"), // documentary styling
    createdAt: integer("created_at").notNull(),
    // Relations (migration 0125). On a relation side, `relatedTo` is the
    // id of the other person's link in the same description (a foreign
    // key to this table, ON DELETE NO ACTION: D1 refuses a write that
    // would leave a link naming a link that is gone), and
    // `relationCertainty` is null when the document states the relation.
    // `attributes` is a JSON object from a `link_attribute` key to the
    // value as written; the former `function` column is its `office`
    // (see `app/lib/link-attributes.server.ts`).
    relatedTo: text("related_to").references((): AnySQLiteColumn => descriptionEntities.id, { onDelete: "no action" }),
    relationCertainty: text("relation_certainty", { enum: [...RELATION_CERTAINTIES] }),
    attributes: text("attributes").notNull().default("{}"),
    // How certain it is that the record belongs to this person
    // (migration 0143): null when the source states the link, otherwise
    // `probable` or `possible`. Not `relationCertainty`, which is how a
    // relation between two people is known.
    attributionCertainty: text("attribution_certainty", { enum: [...ATTRIBUTION_CERTAINTIES] }),
  },
  (table) => [
    index("de_desc_idx").on(table.descriptionId),
    index("de_entity_role_idx").on(table.entityId, table.role),
    // A document-role link and a relation side may share a role on one
    // description; two links alike in all four may not (migration 0125).
    uniqueIndex("de_unique_idx").on(
      table.descriptionId,
      table.entityId,
      table.role,
      sql`COALESCE(${table.relatedTo}, '')`,
    ),
    index("de_related_to_idx").on(table.relatedTo).where(sql`${table.relatedTo} IS NOT NULL`),
  ]
);

export const drafts = sqliteTable(
  "drafts",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    recordId: text("record_id").notNull(),
    recordType: text("record_type").notNull(), // 'description' | 'repository' | 'entity' | 'place'
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    snapshot: text("snapshot").notNull(), // JSON blob of form state
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    // Per-tenant uniqueness (migration 0050): entities/places are
    // federation-SHARED records, so two tenants may each hold a draft on
    // the same (recordId, recordType) -- the uniqueness domain is the
    // tenant, not the platform.
    uniqueIndex("drafts_record_idx").on(
      table.tenantId,
      table.recordId,
      table.recordType,
    ),
    index("drafts_user_idx").on(table.userId),
  ]
);

/** The values of `changelog.acted_as` (migration 0127); NULL is a member or the app. */
export const CHANGELOG_ACTED_AS = ["platform-admin", "lead-admin"] as const;
export type ChangelogActedAs = (typeof CHANGELOG_ACTED_AS)[number];

export const changelog = sqliteTable(
  "changelog",
  {
    id: text("id").primaryKey(),
    recordId: text("record_id").notNull(),
    recordType: text("record_type").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    note: text("note"),
    diff: text("diff").notNull(), // JSON: { fieldName: { old, new } }
    // Stewardship journal columns (migration 0063). runId: which
    // stewardship run caused this row; NULL = ordinary hand edit. No
    // FK — journal rows must stay readable regardless of runs. kind:
    // the effect discriminator; per-kind diff contract in the
    // stewardship record spec §3. Rows are append-only at the DB level
    // (0063 triggers) — never UPDATE or DELETE through this table.
    runId: text("run_id"),
    kind: text("kind", { enum: ["create", "update", "delete", "link", "unlink"] })
      .notNull()
      .default("update"),
    createdAt: integer("created_at").notNull(),
    // How the actor acted (migration 0127): `platform-admin` or
    // `lead-admin` for a command line run on a workspace they are not a
    // user of; NULL for a user of the workspace and every app write.
    actedAs: text("acted_as", { enum: CHANGELOG_ACTED_AS }),
    // The ruling a change file cited (migration 0131); no FK, as run_id.
    // No ruling can be cited since 0135, so every row reads NULL.
    decisionId: text("decision_id"),
    // The task whose work the row records (migration 0140); no FK, as
    // run_id. On such a row `userId` is the doer and `reviewedBy` the
    // person who approved the work, NULL when review was waived. Both are
    // NULL on every write that is not a task's. `reviewedBy` has a FK
    // with no ON DELETE action, as `userId` has: a SET NULL would UPDATE
    // this append-only table.
    taskId: text("task_id"),
    reviewedBy: text("reviewed_by").references(() => users.id),
  },
  (table) => [
    index("changelog_record_idx").on(table.recordId, table.recordType, table.createdAt),
    index("changelog_run_idx").on(table.runId),
    index("changelog_decision_idx").on(table.decisionId),
    index("changelog_task_idx").on(table.taskId),
  ]
);

export const descriptionPlaces = sqliteTable(
  "description_places",
  {
    id: text("id").primaryKey(),
    descriptionId: text("description_id")
      .notNull()
      .references(() => descriptions.id, { onDelete: "cascade" }),
    placeId: text("place_id")
      .notNull()
      .references(() => places.id, { onDelete: "restrict" }),
    role: text("role", { enum: [...PLACE_ROLES] }).notNull(),
    roleNote: text("role_note"),
    // Dual-track: verbatim Spanish preserved next to canonical English
    // `role`. Nullable, no CHECK — see `drizzle/0040_role_raw.sql`.
    roleRaw: text("role_raw"),
    createdAt: integer("created_at").notNull(),
    // How certain it is that the record belongs to this place
    // (migration 0143): null when the source states the link, otherwise
    // `probable` or `possible`.
    attributionCertainty: text("attribution_certainty", { enum: [...ATTRIBUTION_CERTAINTIES] }),
  },
  (table) => [
    index("dp_desc_idx").on(table.descriptionId),
    index("dp_place_role_idx").on(table.placeId, table.role),
    uniqueIndex("dp_unique_idx").on(table.descriptionId, table.placeId, table.role),
  ]
);

export const siteSettings = sqliteTable("site_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").references(() => users.id),
});

export const exportRuns = sqliteTable(
  "export_runs",
  {
    id: text("id").primaryKey(),
    triggeredBy: text("triggered_by")
      .notNull()
      .references(() => users.id),
    // The workspace the run was started in (migration 0115), the
    // request tenant at insert. Every reader scopes on it, never on the
    // triggering user's stored workspace: a platform admin's row is
    // stored in one workspace and publishes from others. Nullable at
    // the DB layer; the migration filled existing rows from the
    // triggering user, and api.publish always sets it.
    tenantId: text("tenant_id").references(() => tenants.id),
    status: text("status", {
      enum: ["pending", "running", "complete", "error"],
    }).notNull().default("pending"),
    // Selective export config
    selectedFonds: text("selected_fonds").notNull(), // JSON array of fonds ref codes
    selectedTypes: text("selected_types").notNull(), // JSON array: ["descriptions","repositories","entities","places"]
    // The federation this aggregated publish run published (migration
    // 0055; federation spec §3/§9 step 8). Publishing is a
    // federation-level operation -- the lead publishes all member
    // tenants -- so the run's attribution is the federation, not one
    // tenant. Nullable at BOTH the DB and Drizzle layers: historical
    // rows predate federation-aware publishing and have no correct
    // federation to backfill, and (unlike tenants.federationId) this
    // column is not a scoping root, so a NULL on a legacy run is
    // harmless. New runs set it explicitly at insert. `.references()` is
    // safe here (no circular-FK cycle -- export_runs is only ever
    // referenced, never referenced-by, in the federation graph).
    federationId: text("federation_id").references(() => federations.id),
    // Progress tracking
    currentStep: text("current_step"),   // e.g. "descriptions:co-ahr-gob"
    stepsCompleted: integer("steps_completed").notNull().default(0),
    totalSteps: integer("total_steps").notNull().default(0),
    // Results
    recordCounts: text("record_counts"), // JSON: { "descriptions:co-ahr-gob": 45000, ... }
    // When each plan step started and completed (migration 0117): JSON
    // { "<plan step id>": { startedAt, completedAt } }, unix ms; a link
    // file's steps share its name. Null on runs before 0117.
    stepLog: text("step_log"),
    // Workflows tracking — per-step heartbeats and the Cloudflare Workflow instance id
    workflowInstanceId: text("workflow_instance_id"),
    currentStepStartedAt: integer("current_step_started_at"),
    currentStepCompletedAt: integer("current_step_completed_at"),
    lastHeartbeatAt: integer("last_heartbeat_at"),
    errorMessage: text("error_message"),
    startedAt: integer("started_at"),
    completedAt: integer("completed_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("export_runs_status_idx").on(table.status),
    index("export_runs_created_idx").on(table.createdAt),
  ]
);

// The commit envelope for bulk operations (migration 0062; stewardship
// record spec §2): one row per import or revert run, carrying the
// REQUIRED operator message, attribution, revert linkage, artifact
// pointers, and the export_runs-shaped Workflow lifecycle columns.
// Mutability contract (spec §6): only the lifecycle/linkage columns
// (status, step tracking, heartbeats, errorMessage, started/completedAt,
// revertedByRunId) are ever updated — by the Workflow and the revert
// stamp. Rows are never deleted. revertsRunId/revertedByRunId/profileId
// carry NO FK: ledger rows must stay referenceable forever (the
// authority_operations.source_id rule), and a run must outlive its
// profile.
export const stewardshipRuns = sqliteTable(
  "stewardship_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    federationId: text("federation_id").references(() => federations.id),
    kind: text("kind", { enum: ["import", "revert"] }).notNull(),
    message: text("message").notNull(),
    justification: text("justification"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    status: text("status", {
      enum: ["pending", "running", "complete", "error"],
    }).notNull().default("pending"),
    revertsRunId: text("reverts_run_id"),
    revertedByRunId: text("reverted_by_run_id"),
    profileId: text("profile_id"),
    profileVersion: integer("profile_version"),
    sourceArtifact: text("source_artifact"),
    reportArtifact: text("report_artifact"),
    recordCounts: text("record_counts"), // JSON: { created, updated, linked, rejected, ... }
    // Audit snapshot of the readiness-check acceptances (0066), copied
    // from the upload row when the run is minted — never from client
    // input — so the run shows which incompleteness the operator
    // knowingly accepted.
    acceptedFindings: text("accepted_findings"), // JSON: [{ classKeys, counts, acceptedBy, acceptedAt }]
    workflowInstanceId: text("workflow_instance_id"),
    currentStep: text("current_step"),
    stepsCompleted: integer("steps_completed").notNull().default(0),
    totalSteps: integer("total_steps").notNull().default(0),
    currentStepStartedAt: integer("current_step_started_at"),
    currentStepCompletedAt: integer("current_step_completed_at"),
    lastHeartbeatAt: integer("last_heartbeat_at"),
    errorMessage: text("error_message"),
    startedAt: integer("started_at"),
    completedAt: integer("completed_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("stewardship_runs_tenant_idx").on(table.tenantId, table.createdAt),
    index("stewardship_runs_status_idx").on(table.status),
    index("stewardship_runs_reverts_idx").on(table.revertsRunId),
  ]
);

// Named, per-tenant, versioned mapping profiles (migration 0064;
// imports spec §2): `bindings` is the Zod-validated JSON mapping of
// CSV HEADER NAMES to description fields, each with an optional
// transform spec. A profile is a single mutable row whose `version`
// increments on every bindings edit; runs pin (profileId,
// profileVersion) on stewardship_runs, so drift is detectable and
// revert never replays a mapping (the journal's before-images carry
// the effects). sharedWithFederation (spec §7.3) marks lead-tenant
// profiles readable by federation members — app-layer enforced.
// starterKey marks seeded starter profiles; NULL =
// operator-authored. Nothing references this table by FK: runs and
// uploads keep FK-free profileId pointers so they outlive deletion.
export const importProfiles = sqliteTable(
  "import_profiles",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    name: text("name").notNull(),
    version: integer("version").notNull().default(1),
    bindings: text("bindings").notNull(), // JSON: ProfileBindings (Zod-validated)
    starterKey: text("starter_key"),
    sharedWithFederation: integer("shared_with_federation", { mode: "boolean" })
      .notNull()
      .default(false),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    updatedBy: text("updated_by").references(() => users.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("import_profiles_tenant_name_unq").on(table.tenantId, table.name),
    index("import_profiles_tenant_idx").on(table.tenantId, table.updatedAt),
  ]
);

// The metadata row behind every staged CSV upload (migration 0065;
// imports spec §§1, 4). The staged FILE lives in the staging store
// (B2 in production, the local R2 binding in dev/tests — spec §7.4);
// artifactKey points at it. Carries what the upload → profile →
// dry-run → commit flow needs without re-fetching the object; the
// dry-run report artifact is written before and independently of any
// commit. Lifecycle: staged → committed (runId stamped) | discarded —
// discard is a status flip, never a DELETE. runId carries a real FK
// (stewardship_runs rows are never deleted); profileId is FK-free,
// mirroring stewardshipRuns.profileId.
export const importUploads = sqliteTable(
  "import_uploads",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    filename: text("filename").notNull(),
    artifactKey: text("artifact_key").notNull(),
    byteSize: integer("byte_size").notNull(),
    rowCount: integer("row_count"),
    headers: text("headers"), // JSON: string[] of parsed header names
    profileId: text("profile_id"),
    profileVersion: integer("profile_version"),
    reportArtifact: text("report_artifact"),
    // Readiness check (0066; readiness-check design §3.5). Findings are
    // pinned to (profileId, profileVersion) and recomputed on drift;
    // decisions record accepted class keys and never carry to a
    // re-upload.
    checkFindings: text("check_findings"), // JSON: { profileId, profileVersion, computedAt, findings }
    checkDecisions: text("check_decisions"), // JSON: [{ classKeys, acceptedBy, acceptedAt }]
    status: text("status", {
      enum: ["staged", "committed", "discarded"],
    }).notNull().default("staged"),
    runId: text("run_id").references(() => stewardshipRuns.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("import_uploads_tenant_idx").on(table.tenantId, table.createdAt),
    index("import_uploads_status_idx").on(table.status),
  ]
);

// ============================================================================
// Controlled vocabulary
// ============================================================================

export const vocabularyTerms = sqliteTable(
  "vocabulary_terms",
  {
    id: text("id").primaryKey(),
    // Federation-scoped authority (federation spec §9 step 3, migration
    // 0045). vocabulary_terms was a tenant-blind global table before the
    // lift; the review-queue proposer-tenant visibility logic is
    // superseded by this column. Same nullable-with-FK-at-DB /
    // notNull-at-type pattern as entities.federationId (0045 backfills
    // every existing term to the Neogranadina federation).
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    canonical: text("canonical").notNull(),
    category: text("category"),
    status: text("status", { enum: [...VOCABULARY_STATUSES] }).notNull().default("approved"),
    mergedInto: text("merged_into"),
    entityCount: integer("entity_count").notNull().default(0),
    proposedBy: text("proposed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedBy: text("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: integer("reviewed_at"),
    notes: text("notes"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("vt_canonical_idx").on(table.canonical),
    index("vt_category_idx").on(table.category),
    index("vt_status_idx").on(table.status),
    // Federation lookup index (migration 0045) — vocab reads/mutations
    // scope by federation_id.
    index("vt_federation_idx").on(table.federationId),
  ]
);

// A federation's own controlled lists (migration 0119): entity types,
// place types, entity roles, place roles and role groups, one set per
// federation. A code is unique within its federation and list. A role
// names its group in `groupCode`, a code of the same federation's
// `role_group` list (not a foreign key), and `position` orders roles
// within a group and the groups themselves. A place type may carry an
// external term: the scheme, the concept URI (for the AAT,
// `http://vocab.getty.edu/aat/<id>`) and its label. Labels are an es/en
// pair, either of which may be null. Values keep their federation from
// being deleted (ON DELETE RESTRICT).
export const vocabularyValues = sqliteTable(
  "vocabulary_values",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    list: text("list", { enum: [...VOCABULARY_LISTS] }).notNull(),
    code: text("code").notNull(),
    labelEs: text("label_es"),
    labelEn: text("label_en"),
    groupCode: text("group_code"),
    position: integer("position").notNull().default(0),
    externalScheme: text("external_scheme"),
    externalUri: text("external_uri"),
    externalLabel: text("external_label"),
    status: text("status", { enum: [...VOCABULARY_STATUSES] }).notNull().default("approved"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    // Used by the `relation_role` and `link_attribute` lists only
    // (migration 0125). `connectorEs`/`connectorEn`: the word between a
    // relation's label and the other person's name (null: "de" / "of").
    // `inverseCode`: the code on the other side (the same code for a
    // symmetric relation). `hideWhenGroup`: on a link attribute, the
    // relation group that hides it on Zasqua. The label forms, per
    // language: female, male, unrecorded (gender not recorded) and alone
    // (no name after it; null where it equals the unrecorded form).
    connectorEs: text("connector_es"),
    connectorEn: text("connector_en"),
    inverseCode: text("inverse_code"),
    hideWhenGroup: text("hide_when_group"),
    labelEsFemale: text("label_es_female"),
    labelEsMale: text("label_es_male"),
    labelEsUnrecorded: text("label_es_unrecorded"),
    labelEsAlone: text("label_es_alone"),
    labelEnFemale: text("label_en_female"),
    labelEnMale: text("label_en_male"),
    labelEnUnrecorded: text("label_en_unrecorded"),
    labelEnAlone: text("label_en_alone"),
  },
  (table) => [
    uniqueIndex("vocabulary_values_federation_list_code_idx").on(
      table.federationId,
      table.list,
      table.code,
    ),
    index("vocabulary_values_position_idx").on(table.federationId, table.list, table.position),
  ],
);

// The external authority files a federation links its records to
// (migration 0119): a key unique within the federation, es/en labels, a
// URL template (for example `https://viaf.org/viaf/{id}`), the kinds of
// record it applies to as a JSON list (a CHECK refuses anything else),
// and a status. Sources keep their federation from being deleted (ON
// DELETE RESTRICT).
export const authoritySources = sqliteTable(
  "authority_sources",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    key: text("key").notNull(),
    labelEs: text("label_es"),
    labelEn: text("label_en"),
    urlTemplate: text("url_template"),
    appliesTo: text("applies_to"),
    position: integer("position").notNull().default(0),
    status: text("status", { enum: [...VOCABULARY_STATUSES] }).notNull().default("approved"),
  },
  (table) => [
    uniqueIndex("authority_sources_federation_key_idx").on(table.federationId, table.key),
    index("authority_sources_position_idx").on(table.federationId, table.position),
  ],
);

// authority_operations (migration 0057) is the append-only ledger of
// irreversible authority mutations: entity/place/vocabulary_term merge,
// split, and delete. It is the durable system of record — the free-text
// `entities.sources` merge/split notes stay human-readable in place and
// `merged_into` stays the live pointer the app filters on, but neither
// survives a later edit. Written in the same D1 batch as the mutation it
// records (app/lib/authority-operations.server.ts) so the ledger row and
// the mutation commit atomically. Append-only by trigger (BEFORE UPDATE /
// BEFORE DELETE both RAISE ABORT, bare form) and bounded by CHECK enums on
// record_type + operation — as with audit_log, Drizzle models neither, so
// the `enum:` hints below are the TypeScript-side mirror of the SQL CHECKs
// in 0057. source_id / target_id carry NO foreign key: a deleted record
// must stay referenceable (delete: source_id = the gone record) and a
// merge loser / split parent may be deleted later.
export const authorityOperations = sqliteTable(
  "authority_operations",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    recordType: text("record_type", {
      enum: ["entity", "place", "vocabulary_term"],
    }).notNull(),
    // resolve (per-entity creation provenance, written only by the
    // pipeline provenance backfill — spec §10) and separate (a refuted
    // merge: the do-not-relink record automated extraction consults)
    // are reserved for the backfill; the admin routes write only the
    // first three.
    operation: text("operation", {
      enum: ["merge", "split", "delete", "resolve", "separate"],
    }).notNull(),
    // merge: the loser · split: the parent · delete: the deleted record.
    sourceId: text("source_id").notNull(),
    // merge: the winner · split: the new record · delete: NULL.
    targetId: text("target_id"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    detail: text("detail"), // JSON, nullable
    createdAt: integer("created_at").notNull(), // epoch ms
  },
  (table) => [
    index("authority_operations_federation_idx").on(table.federationId),
    index("authority_operations_source_idx").on(table.sourceId),
    index("authority_operations_target_idx").on(table.targetId),
  ]
);

// ---------------------------------------------------------------------------
// Cataloguing queries: three kinds of doubt about the catalogue's text,
// each filed with its evidence: 'reading' (one passage or field still
// uncertain on the image), 'name-form' (one name written different ways
// across records) and 'authority-structure' (one person's record to
// split, or two to join). Their payloads and rulings are validated by
// the Zod schemas in app/lib/decisions/queries/, which the task system
// is to reuse. Migration 0131 stored them in the decisions queue and
// 0135 took that storage out again: no table holds a query now, and
// `pendingDecisions` keeps its own kinds, rulings and statuses only.
// ---------------------------------------------------------------------------

export const QUERY_KINDS = ["reading", "name-form", "authority-structure"] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];

// keep-uncertain / omit / read-as / not-settled rule readings;
// name-form rules a name form; split / join / keep rule an authority's
// structure.
export const QUERY_RULINGS = [
  "keep-uncertain",
  "omit",
  "read-as",
  "not-settled",
  "name-form",
  "split",
  "join",
  "keep",
] as const;
export type QueryRuling = (typeof QUERY_RULINGS)[number];

/** The label a query or comment filed by an assistant carries; the plain "Fisqua" is the pipeline's. */
export const BOT_LABEL = "Fisqua (bot)";

// ---------------------------------------------------------------------------
// Pending decisions (migration 0069; pairs reshaped by 0072): the
// queue where a workspace's open questions wait for a ruling, kept
// afterwards as the audit trail of who ruled what, on which evidence,
// and what it produced. Two kinds: 'authority-proposal' (created open;
// accept mints or links and stamps result_id) and 'duplicate-pair' (a
// pair the scan flagged, made durable — the scan itself stays live and
// unpersisted, so a row exists only once something durable happens: a
// comment lands on the pair, or it is ruled. Ruled 'merged' stamps the
// survivor in result_id; ruled 'kept_both' is the persisted "not a
// duplicate" the scan subtracts. source_ref carries the sorted pairKey
// so the lazy get-or-create can find an existing row. 0072 absorbed
// the earlier 'duplicate-dismissal' kind into this shape).
// Vocabulary proposals do NOT get rows here: vocabulary_terms keeps its
// own status machine and the surface reads it directly.
//
// tenant_id follows the 0067 ownership shape: set = the tenant's own
// question (its admins rule); NULL = shared-space question (steward
// rules). payload is JSON because the kinds carry different shapes and
// no query filters on its parts; everything the queue filters on is a
// real column.
// ---------------------------------------------------------------------------

export const PENDING_DECISION_KINDS = [
  "authority-proposal",
  "duplicate-pair",
] as const;

// accepted / amended / rejected rule proposals; merged / kept_both rule
// duplicate pairs. Rulings are final: a ruled row 409s any re-rule.
export const PENDING_DECISION_RULINGS = [
  "accepted",
  "amended",
  "rejected",
  "merged",
  "kept_both",
] as const;

export const pendingDecisions = sqliteTable(
  "pending_decisions",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    tenantId: text("tenant_id").references(() => tenants.id, {
      onDelete: "restrict",
    }),
    kind: text("kind", { enum: [...PENDING_DECISION_KINDS] }).notNull(),
    payload: text("payload").notNull().default("{}"), // JSON
    sourceModule: text("source_module").notNull(),
    sourceRef: text("source_ref"),
    status: text("status", { enum: ["open", "ruled"] })
      .notNull()
      .default("open"),
    ruling: text("ruling", { enum: [...PENDING_DECISION_RULINGS] }),
    rulingNote: text("ruling_note"),
    resultId: text("result_id"),
    ruledBy: text("ruled_by").references(() => users.id, {
      onDelete: "restrict",
    }),
    ruledAt: integer("ruled_at"),
    // Proposer identity (0071): null for pipeline filings, which speak
    // through a label-authored comment; set for human-filed proposals.
    filedByUserId: text("filed_by_user_id").references(() => users.id),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_pending_decisions_queue").on(
      table.federationId,
      table.status,
      table.kind,
    ),
    // One decision row per duplicate pair (0073). Partial: proposals
    // reuse source_ref for non-unique provenance strings.
    uniqueIndex("idx_pending_decisions_pair_key")
      .on(table.federationId, table.sourceRef)
      .where(sql`kind = 'duplicate-pair' AND source_ref IS NOT NULL`),
  ]
);

// Decision threads live in `comments` (decision_id target) since
// migration 0071 folded the short-lived decision_comments table in --
// comments are one archival record class.

// ---------------------------------------------------------------------------
// Notification outbox (0074). Tier-1 email notifications never send
// inline: each event fans out one row per recipient at action time
// (snapshotting the recipient set -- the actor never gets a row, and
// neither does a recipient whose digest_frequency is 'off'), and the
// 15-minute cron sweep coalesces every pending row for a due recipient
// into one digest email. sent_at NULL = pending; the sweep sends via
// Resend first and marks after, so a failure between the two retries
// next tick (a rare double email is accepted over a silently lost
// one). decision_id is RESTRICT for the same reason comments' is: a
// decision carrying its case file is never hard-deleted.
// ---------------------------------------------------------------------------

export const NOTIFICATION_KINDS = [
  "decision_ruled",
  "decision_comment",
  "proposal_filed",
] as const;

export const notificationOutbox = sqliteTable(
  "notification_outbox",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: [...NOTIFICATION_KINDS] }).notNull(),
    decisionId: text("decision_id")
      .notNull()
      .references(() => pendingDecisions.id, { onDelete: "restrict" }),
    // Who acted; null when the actor is an agency (a pipeline comment).
    actorUserId: text("actor_user_id").references(() => users.id),
    createdAt: integer("created_at").notNull(),
    sentAt: integer("sent_at"),
  },
  (table) => [
    // The sweep's read: pending rows (sent_at NULL) grouped by
    // recipient.
    index("idx_notification_outbox_pending").on(table.userId, table.sentAt),
  ]
);

// ---------------------------------------------------------------------------
// External authority links (0076). What an outside vocabulary calls a
// record we already hold: one row per (record, scheme, external id).
//
// The registry sits BESIDE the authority record rather than inside it,
// because the columns entities/places already carry for this
// (wikidata_id, viaf_id, tgn_id) are one-per-scheme and cannot say who
// matched, on what evidence, or whether the match still holds. A row
// here names the maintaining agency's federation, the record, the
// scheme, the identifier the scheme issued, the label it carried at
// match time, and how the match was made.
//
// `scheme` is deliberately open text, not an enum: the set of
// vocabularies a partner reconciles against is a deployment fact, not a
// platform one, and a new scheme must not need a migration. The
// enumerated column is `matched_by`, which is about US — hand-picked by
// a cataloguer, confirmed off a reconciliation candidate, or carried in
// by an import.
//
// `decision_id` is the audit trail when the match was confirmed while
// ruling a proposal: RESTRICT, for the same reason comments' decision
// FK is — a decision carrying its case file is never hard-deleted.
// `status` lets a link be retired without losing the record of it, and
// `label_checked_at` stamps the last time the remote label was
// re-read, so drift can be found later. UNIQUE(record_type, record_id,
// scheme, external_id) makes a repeat confirmation a no-op.
// ---------------------------------------------------------------------------

export const EXTERNAL_LINK_RECORD_TYPES = [
  "entity",
  "place",
  "vocabulary_term",
] as const;

export const EXTERNAL_LINK_MATCHED_BY = [
  "hand-picked",
  "reconciled-confirmed",
  "import",
] as const;

export const EXTERNAL_LINK_STATUSES = [
  "active",
  "deprecated",
  "redirected",
] as const;

export const externalAuthorityLinks = sqliteTable(
  "external_authority_links",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    recordType: text("record_type", {
      enum: [...EXTERNAL_LINK_RECORD_TYPES],
    }).notNull(),
    recordId: text("record_id").notNull(),
    // Open by design — see the note above.
    scheme: text("scheme").notNull(),
    externalId: text("external_id").notNull(),
    matchedLabel: text("matched_label").notNull(),
    matchedBy: text("matched_by", {
      enum: [...EXTERNAL_LINK_MATCHED_BY],
    }).notNull(),
    decisionId: text("decision_id").references(() => pendingDecisions.id, {
      onDelete: "restrict",
    }),
    status: text("status", { enum: [...EXTERNAL_LINK_STATUSES] })
      .notNull()
      .default("active"),
    labelCheckedAt: integer("label_checked_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("eal_record_scheme_idx").on(
      table.recordType,
      table.recordId,
      table.scheme,
      table.externalId,
    ),
    index("eal_federation_scheme_idx").on(table.federationId, table.scheme),
  ]
);

// ---------------------------------------------------------------------------
// Carried scopes (0077). A search selection handed forward to the
// export surface: the records a person ticked (or the whole matching
// set they took), materialised as a list of ids at carry time.
//
// The set is stored, not the query. A carry is a promise about a fixed
// set of records — the export must produce what was ticked, not what
// the same question would answer later — and storing the query would
// also hand the export code a second copy of the search's scope rules
// to get wrong. "All matching" is therefore resolved to ids under the
// SAME scoped statement the results page ran, at the moment of the
// carry, and every consumer downstream reads a list.
//
// `constraint_summary` is display-only: the pills as they read on
// screen plus the faceted total, so the export page can say what the
// set was chosen under without re-deriving it. Nothing reads it back as
// structure.
//
// `record_type` speaks the search tabs' vocabulary ('records' for
// descriptions), because that is what the export page says to a person.
// member_ids carries no FK: it spans three tables, and a JSON array
// could not carry one — the polymorphic precedent is 0076's record_id.
//
// tenant_id + user_id are the whole of the read gate: the consuming
// query keys on both, so another person's scope is indistinguishable
// from one that never existed. tenant_id RESTRICTs like every tenant
// FK; user_id CASCADEs because an unconsumed selection is scratch state
// that should leave with the person who made it.
// ---------------------------------------------------------------------------

export const CARRIED_SCOPE_RECORD_TYPES = [
  "records",
  "entities",
  "places",
] as const;

export const carriedScopes = sqliteTable(
  "carried_scopes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    recordType: text("record_type", {
      enum: [...CARRIED_SCOPE_RECORD_TYPES],
    }).notNull(),
    /** JSON, display-only: { pills: [{ label }], total }. */
    constraintSummary: text("constraint_summary").notNull().default("{}"),
    /** JSON array of the member ids, in the order the page showed them. */
    memberIds: text("member_ids").notNull().default("[]"),
    /** What the person was told they were taking (the faceted total). */
    total: integer("total").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Set by the export surface when the scope is spent; never here. */
    consumedAt: integer("consumed_at"),
  },
  (table) => [
    index("carried_scopes_owner_idx").on(
      table.tenantId,
      table.userId,
      table.createdAt,
    ),
  ]
);

// ---------------------------------------------------------------------------
// Handlists (0078). An ordered, named, persistent set of references a
// person keeps and works from — the archival term, and it carries the
// rule: a handlist is true of its material at the moment it was drawn
// up. It is a SNAPSHOT (it never grows on its own) and it REFERENCES
// rather than contains (removing a member touches no record).
//
// `record_type` speaks the search tabs' vocabulary ('records' for
// descriptions) and is what makes a handlist a coherent export scope. It
// is NULL until the first member arrives and immutable after — the app
// fixes it on that first add, so the column is nullable rather than
// carrying a placeholder.
//
// tenant_id RESTRICTs like every tenant FK. owner_id RESTRICTs too,
// deliberately: a person leaving must not take their colleagues' shared
// working sets with them, so the user delete is blocked until ownership
// is transferred. `workspace_visible` is the third visibility arm beside
// owner and share.
//
// handlist_members.member_id carries NO foreign key — it spans three
// tables (the 0076/0077 polymorphic precedent), and the absence is also
// semantic: a member deleted from the workspace stays as a tombstone,
// shown but uncounted for export, because a handlist may never lie about
// its count. `position` is explicit because the order is carried into
// the export; `created_at` is the arrival stamp the integrity read
// compares an authority split against. UNIQUE (handlist_id, member_id)
// is what makes a repeat add a no-op.
//
// handlist_shares: viewer reads, editor adds/removes/reorders; the owner
// alone renames, shares, deletes and transfers. Both FKs CASCADE — a
// share is meaningless once its handlist or its person is gone. Sharing
// conveys no module access and no export right.
// ---------------------------------------------------------------------------

export const HANDLIST_RECORD_TYPES = ["records", "entities", "places"] as const;

export const HANDLIST_SHARE_ROLES = ["viewer", "editor"] as const;

export const handlists = sqliteTable(
  "handlists",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    description: text("description"),
    /** NULL until the first member fixes it; immutable afterwards. */
    recordType: text("record_type", { enum: [...HANDLIST_RECORD_TYPES] }),
    workspaceVisible: integer("workspace_visible", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("handlists_owner_idx").on(table.tenantId, table.ownerId)]
);

export const handlistMembers = sqliteTable(
  "handlist_members",
  {
    id: text("id").primaryKey(),
    handlistId: text("handlist_id")
      .notNull()
      .references(() => handlists.id, { onDelete: "cascade" }),
    /** A description, entity or place id — no FK; see the note above. */
    memberId: text("member_id").notNull(),
    position: integer("position").notNull(),
    addedBy: text("added_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("handlist_members_member_idx").on(
      table.handlistId,
      table.memberId,
    ),
    index("handlist_members_position_idx").on(table.handlistId, table.position),
  ]
);

export const handlistShares = sqliteTable(
  "handlist_shares",
  {
    id: text("id").primaryKey(),
    handlistId: text("handlist_id")
      .notNull()
      .references(() => handlists.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: [...HANDLIST_SHARE_ROLES] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("handlist_shares_user_idx").on(table.handlistId, table.userId),
  ]
);

// ---------------------------------------------------------------------------
// Workspace export runs (0079). The ledger behind the self-service
// export surface: one row per export a workspace took of its own
// records, recorded so the workspace can always say what left, in what
// shape, and when.
//
// This is NOT `export_runs`, which belongs to the publish pipeline: that
// table is federation-attributed, has no tenant scoping root, and is
// driven by a Cloudflare Workflow. A self-service export belongs to one
// workspace and one person and runs inside a request's waitUntil. The
// two lifecycles were kept apart rather than merged behind a `kind`
// column — see the 0079 migration header for the full reasoning.
//
// The three axes are recorded as they were chosen: `scope_kind` +
// `scope_descriptor` (what), `form` (the descriptive shape), `format`
// (the serialisation). `scope_descriptor` is the ledger row's OWN WORDS
// — a branch's code and title chain, a carried scope's pills and
// arithmetic, a handlist's id and name — and is never re-resolved, so
// renaming the branch or editing the handlist cannot rewrite history.
//
// `record_class` says what kind of thing the scope holds, in the search
// tabs' vocabulary. It reshapes both other axes (an authority scope has
// no descriptive-standard form and no finding aid), which is why the
// legality matrix keys on it. `include_authorities` is Not applicable
// for an authority scope and keeps its default there.
//
// Lifecycle: running → completed | failed | cancelled. `stage` is an
// unconstrained machine code for the dialog's working line (a new
// emitter may add stages without a migration); progress_done/total feed
// "800 of 1,204 records"; `failure` is JSON {code, detail} so the failed
// row can be rendered in the reader's language rather than replaying a
// stored English sentence. `r2_key` is nulled by the 30-day read-time
// sweep, which is what lets a history row outlive its own artifact.
// ---------------------------------------------------------------------------

export const WORKSPACE_EXPORT_SCOPE_KINDS = [
  "workspace",
  "branch",
  "carried",
  "handlist",
] as const;

export const WORKSPACE_EXPORT_RECORD_CLASSES = [
  "records",
  "entities",
  "places",
] as const;

export const WORKSPACE_EXPORT_FORMS = [
  "isadg",
  "dacs",
  "rad",
  "dc",
  "canonical",
] as const;

export const WORKSPACE_EXPORT_FORMATS = [
  "csv",
  "ead-xml",
  "json",
  "pdf",
] as const;

export const WORKSPACE_EXPORT_STATUSES = [
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;

export const workspaceExportRuns = sqliteTable(
  "workspace_export_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    scopeKind: text("scope_kind", {
      enum: [...WORKSPACE_EXPORT_SCOPE_KINDS],
    }).notNull(),
    /** JSON, display + re-run provenance only: never re-resolved. */
    scopeDescriptor: text("scope_descriptor").notNull().default("{}"),
    recordClass: text("record_class", {
      enum: [...WORKSPACE_EXPORT_RECORD_CLASSES],
    }),
    includeAuthorities: integer("include_authorities", { mode: "boolean" })
      .notNull()
      .default(true),
    form: text("form", { enum: [...WORKSPACE_EXPORT_FORMS] }),
    format: text("format", { enum: [...WORKSPACE_EXPORT_FORMATS] }),
    status: text("status", { enum: [...WORKSPACE_EXPORT_STATUSES] })
      .notNull()
      .default("running"),
    /** Machine code for the working line; deliberately unconstrained. */
    stage: text("stage"),
    progressDone: integer("progress_done"),
    progressTotal: integer("progress_total"),
    countRecords: integer("count_records"),
    countEntities: integer("count_entities"),
    countPlaces: integer("count_places"),
    fileName: text("file_name"),
    fileSize: integer("file_size"),
    /** Nulled by the 30-day sweep once the object is deleted. */
    r2Key: text("r2_key"),
    /** JSON {code, detail} — never a stored English sentence. */
    failure: text("failure"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("workspace_export_runs_tenant_idx").on(
      table.tenantId,
      table.createdAt,
    ),
  ]
);

// ---------------------------------------------------------------------------
// Media pipeline (0.8.0)
//
// The tables behind the media pipeline: what it works on (recipe
// declarations, pipeline volumes and their pages, migration 0082), what
// it ran (runs, their dispatch chunks and their volumes, 0083), and
// what people decided about the output (review items and gate passes,
// 0084). Every table carries `tenant_id` and every statement on them is
// tenant-scoped. The CHECK constraints live in the migrations; the
// `enum` hints here narrow the TypeScript types and are pinned to the
// same constants by the enum drift test.
//
// A recipe declaration family is the set of declaration rows sharing
// one (tenantId, scopeDescriptionId). A row is immutable; amending
// inserts `version + 1`. A pipeline volume points at its family through
// `recipeScopeDescriptionId`, and a run resolves the family's latest
// version when it is dispatched, so amending a declaration never
// rewrites a volume row.
//
// `pipelineVolumes` is a third volume-shaped table beside
// `descriptions` and `volumes`, which it does not alter. Its
// `referenceCode` is copied at registration and is the tile root.
// `lastRunId` and `heldByRunId` carry no foreign key; whether the run
// named in `heldByRunId` still holds the volume is decided from the
// run row when asked. `pipelineVolumePages` holds the canonical page
// key of every page, with either a master object key (a volume run) or
// a page of the item's PDF (an item PDF), never both, and the master's
// SHA-256 when the volume was registered with one (0092).
// ---------------------------------------------------------------------------

export const pipelineRecipeDeclarations = sqliteTable(
  "pipeline_recipe_declarations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    scopeDescriptionId: text("scope_description_id")
      .notNull()
      .references(() => descriptions.id, { onDelete: "restrict" }),
    version: integer("version").notNull(),
    platen: text("platen", { enum: [...PIPELINE_PLATENS] }).notNull(),
    background: text("background", { enum: [...PIPELINE_BACKGROUNDS] }).notNull(),
    outputClass: text("output_class", { enum: [...PIPELINE_OUTPUT_CLASSES] }).notNull(),
    ocr: integer("ocr", { mode: "boolean" }).notNull().default(false),
    ocrLang: text("ocr_lang"),
    tonePreset: text("tone_preset").notNull(),
    /** JSON object of advanced parameters; `{}` when none are set. */
    advancedParams: text("advanced_params").notNull().default("{}"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(table.tenantId, table.scopeDescriptionId, table.version),
  ]
);

export const pipelineVolumes = sqliteTable(
  "pipeline_volumes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    descriptionId: text("description_id")
      .notNull()
      .references(() => descriptions.id, { onDelete: "restrict" }),
    referenceCode: text("reference_code").notNull(),
    kind: text("kind", { enum: [...PIPELINE_RUN_KINDS] }).notNull(),
    state: text("state", { enum: [...PIPELINE_VOLUME_STATES] })
      .notNull()
      .default("received"),
    mastersBackend: text("masters_backend", { enum: ["b2", "r2"] }).notNull(),
    mastersEndpoint: text("masters_endpoint").notNull(),
    mastersBucket: text("masters_bucket").notNull(),
    /** Set for a volume run, null for an item PDF. */
    mastersPrefix: text("masters_prefix"),
    /** Set for an item PDF, null for a volume run. */
    mastersKey: text("masters_key"),
    checksumsKey: text("checksums_key"),
    expectedCount: integer("expected_count").notNull(),
    recipeScopeDescriptionId: text("recipe_scope_description_id")
      .notNull()
      .references(() => descriptions.id, { onDelete: "restrict" }),
    /**
     * Whether this volume's material is restricted, set per volume for its
     * archive; never derived from the description's access conditions.
     * A restricted volume is never dispatched or published.
     */
    restricted: integer("restricted", { mode: "boolean" }).notNull().default(false),
    restrictionCheckedAt: integer("restriction_checked_at"),
    currentTileRoot: text("current_tile_root"),
    openReviewCount: integer("open_review_count").notNull().default(0),
    lastRunId: text("last_run_id"),
    heldByRunId: text("held_by_run_id"),
    /** JSON `{ class, ... }`, or null. */
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /**
     * Raised by every write that replaces the volume's page list (0093).
     * Dispatch claims the volume only at the revision it built its spec
     * from.
     */
    pagesRevision: integer("pages_revision").notNull().default(0),
  },
  (table) => [
    unique().on(table.tenantId, table.referenceCode),
    unique().on(table.tenantId, table.descriptionId),
    index("pipeline_volumes_state_idx").on(table.tenantId, table.state),
    index("pipeline_volumes_held_idx").on(table.tenantId, table.heldByRunId),
  ]
);

export const pipelineVolumePages = sqliteTable(
  "pipeline_volume_pages",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    seq: integer("seq").notNull(),
    pageKey: text("page_key").notNull(),
    masterKey: text("master_key"),
    pdfPage: integer("pdf_page"),
    /**
     * SHA-256 of the object at `masterKey`, 64 lowercase hex characters
     * (migration 0092), or null when the route that registered the
     * volume supplied none.
     */
    sha256: text("sha256"),
  },
  (table) => [
    unique().on(table.pipelineVolumeId, table.seq),
    unique().on(table.pipelineVolumeId, table.pageKey),
  ]
);

// The run ledger (0083). A run is one request to process a set of
// pipeline volumes, dispatched to the runner in chunks. Only the
// SHA-256 digest of the callback token is stored. `tokenRevokedAt`
// marks the run closed and decides whether anything new is accepted;
// `status` records what happened, and a CHECK in the migration ties the
// two together (`halted` may be open or closed). `runnerImage` is a
// digest reference, never a tag. A run volume records the exact
// declaration row resolved at dispatch and the complete resolved recipe
// as JSON. `claimId` is the compare-and-swap value that makes a
// callback batch apply at most once; `idempotencyKey`, `bodySha256` and
// `storedResponse` serve exact replays. `regeneratesRunId` carries no
// foreign key. Rows are never deleted by application code.
//
// A review run (0102) is a row here too, with kind `review_run`, no
// purpose and, when a delivery started it, no user. It writes no run
// volume: what it did is in `capture_review_runs`.

export const pipelineRuns = sqliteTable(
  "pipeline_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    federationId: text("federation_id").references(() => federations.id, {
      onDelete: "restrict",
    }),
    /** Who started the run; null only for a review run a delivery started (0102) or a preservation run (0142). */
    userId: text("user_id").references(() => users.id, { onDelete: "restrict" }),
    kind: text("kind", { enum: [...PIPELINE_LEDGER_RUN_KINDS] }).notNull(),
    /** Sample or wave; null exactly for a review run (0102) and a preservation run (0142). */
    purpose: text("purpose", { enum: [...PIPELINE_RUN_PURPOSES] }),
    regeneratesRunId: text("regenerates_run_id"),
    status: text("status", { enum: [...PIPELINE_RUN_STATUSES] })
      .notNull()
      .default("pending"),
    runnerImage: text("runner_image").notNull(),
    scriptVersion: text("script_version").notNull(),
    arch: text("arch", { enum: ["x64"] }).notNull(),
    maxReviewFrac: real("max_review_frac").notNull(),
    specKey: text("spec_key").notNull(),
    specSha256: text("spec_sha256").notNull(),
    specUrlExpiresAt: integer("spec_url_expires_at").notNull(),
    chunkCount: integer("chunk_count").notNull(),
    volumeCount: integer("volume_count").notNull(),
    volumesReported: integer("volumes_reported").notNull().default(0),
    /** SHA-256 hex digest of the callback token; the token is never stored. */
    callbackTokenHash: text("callback_token_hash").notNull(),
    tokenExpiresAt: integer("token_expires_at").notNull(),
    /** Set when the run closes; null while it is open. */
    tokenRevokedAt: integer("token_revoked_at"),
    /** JSON `{ class, ... }`, or null. */
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    dispatchedAt: integer("dispatched_at"),
    completedAt: integer("completed_at"),
  },
  (table) => [
    index("pipeline_runs_tenant_idx").on(table.tenantId, table.createdAt),
    index("pipeline_runs_open_idx").on(table.tokenRevokedAt, table.tokenExpiresAt),
  ]
);

export const pipelineRunChunks = sqliteTable(
  "pipeline_run_chunks",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "restrict" }),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    chunkIndex: integer("chunk_index").notNull(),
    status: text("status", { enum: [...PIPELINE_RUN_CHUNK_STATUSES] })
      .notNull()
      .default("pending"),
    /** JSON, or null. */
    dispatchError: text("dispatch_error"),
    claimId: text("claim_id"),
    idempotencyKey: text("idempotency_key"),
    bodySha256: text("body_sha256"),
    storedResponse: text("stored_response"),
    attempt: text("attempt"),
    conclusion: text("conclusion", { enum: ["success", "failure", "cancelled"] }),
    /** JSON array of volume ids, or null. */
    unreportedVolumeIds: text("unreported_volume_ids"),
    dispatchedAt: integer("dispatched_at"),
    reportedAt: integer("reported_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(table.runId, table.chunkIndex),
    // 0112: the digitization queue's revision counts a tenant's chunks by status.
    index("pipeline_run_chunks_tenant_idx").on(table.tenantId, table.status),
  ]
);

export const pipelineRunVolumes = sqliteTable(
  "pipeline_run_volumes",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "restrict" }),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    declarationId: text("declaration_id")
      .notNull()
      .references(() => pipelineRecipeDeclarations.id, { onDelete: "restrict" }),
    jobIndex: integer("job_index").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    referenceCode: text("reference_code").notNull(),
    tileRoot: text("tile_root").notNull(),
    expectedCount: integer("expected_count").notNull(),
    /** JSON: the complete recipe as applied to this volume. */
    resolvedRecipe: text("resolved_recipe").notNull(),
    status: text("status", { enum: [...PIPELINE_RUN_VOLUME_STATUSES] })
      .notNull()
      .default("dispatched"),
    claimId: text("claim_id"),
    idempotencyKey: text("idempotency_key"),
    bodySha256: text("body_sha256"),
    storedResponse: text("stored_response"),
    attempt: text("attempt"),
    runnerVersions: text("runner_versions"),
    stages: text("stages"),
    qc: text("qc"),
    verification: text("verification"),
    flagsCount: integer("flags_count"),
    /** JSON array of open flags, each with its assigned review-item id. */
    flags: text("flags"),
    flagsTruncated: integer("flags_truncated", { mode: "boolean" })
      .notNull()
      .default(false),
    flagsIngestedAt: integer("flags_ingested_at"),
    /** Scheduled flag-ingest retries that made no progress. */
    flagsIngestAttempts: integer("flags_ingest_attempts").notNull().default(0),
    tilesBytes: integer("tiles_bytes"),
    ocrBytes: integer("ocr_bytes"),
    elapsedS: real("elapsed_s"),
    manifestKey: text("manifest_key"),
    reportKey: text("report_key"),
    /** JSON `{ class, ... }`, or null. */
    error: text("error"),
    reportedAt: integer("reported_at"),
    createdAt: integer("created_at").notNull(),
    /**
     * JSON: the report's `review_purge` block as it came (0103), when the
     * spec named review prefixes to delete; null otherwise.
     */
    reviewPurge: text("review_purge"),
  },
  (table) => [
    unique().on(table.runId, table.pipelineVolumeId),
    index("pipeline_run_volumes_volume_idx").on(table.pipelineVolumeId, table.createdAt),
    index("pipeline_run_volumes_chunk_idx").on(table.runId, table.chunkIndex, table.status),
    index("pipeline_run_volumes_flags_idx").on(table.flagsTruncated, table.flagsIngestedAt),
    // 0112: the digitization queue's revision counts a tenant's run volumes by status.
    index("pipeline_run_volumes_tenant_idx").on(table.tenantId, table.status, table.reportedAt),
  ]
);

// Review items and gate passes (0084). A review item is one flag a run
// raised on a page, open until it gets a verdict. Verdicts attach to the
// recipe that produced the output: the declaration row, its version and
// the script version. A gate pass covers one declaration row (one
// version of a family) with one script version, so amending a
// declaration needs a new pass. `declarationId` on a review item and
// `sampleRunId` on a gate pass carry no foreign key.

export const pipelineReviewItems = sqliteTable(
  "pipeline_review_items",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "restrict" }),
    pageKey: text("page_key").notNull(),
    stage: text("stage", { enum: [...PIPELINE_STAGES] }).notNull(),
    code: text("code").notNull(),
    summary: text("summary").notNull(),
    declarationId: text("declaration_id").notNull(),
    declarationVersion: integer("declaration_version").notNull(),
    scriptVersion: text("script_version").notNull(),
    verdict: text("verdict", { enum: [...PIPELINE_VERDICTS] }),
    verdictNote: text("verdict_note"),
    verdictBy: text("verdict_by").references(() => users.id, { onDelete: "restrict" }),
    verdictAt: integer("verdict_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(
      table.runId,
      table.pipelineVolumeId,
      table.pageKey,
      table.stage,
      table.code,
    ),
    index("pipeline_review_items_open_idx")
      .on(table.tenantId, table.pipelineVolumeId)
      .where(sql`verdict IS NULL`),
  ]
);

export const pipelineGatePasses = sqliteTable(
  "pipeline_gate_passes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    declarationId: text("declaration_id")
      .notNull()
      .references(() => pipelineRecipeDeclarations.id, { onDelete: "restrict" }),
    scriptVersion: text("script_version").notNull(),
    sampleRunId: text("sample_run_id"),
    passedBy: text("passed_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    passedAt: integer("passed_at").notNull(),
    /** Why the pass exists when no sample run won it (0105); null otherwise. */
    note: text("note"),
    /** The id of the pass this one was carried forward from (0105); null for a pass won directly. */
    carriedFrom: text("carried_from"),
  },
  (table) => [unique().on(table.declarationId, table.scriptVersion)]
);

// OCR pages (0.8.0)
// One row per page of OCR text, in canvas order. Text that the media
// pipeline produced carries the key of its canonical object in
// `sourceKey`; text migrated from the retired `ocr_text` column does
// not. The full-text index over `text` (ocr_pages_fts) is a virtual
// table maintained by triggers in migration 0085 and is not modelled
// here, as `descriptions_fts` is not.
export const ocrPages = sqliteTable(
  "ocr_pages",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull().references(() => tenants.id, { onDelete: "restrict" }),
    descriptionId: text("description_id").notNull().references(() => descriptions.id, { onDelete: "cascade" }),
    pageSeq: integer("page_seq").notNull(),
    text: text("text").notNull().default(""),
    sourceKey: text("source_key"),
    altoKey: text("alto_key"),
    runId: text("run_id"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("ocr_pages_desc_seq_idx").on(t.descriptionId, t.pageSeq),
    index("ocr_pages_tenant_idx").on(t.tenantId),
  ],
);

export const ocrPagesStaging = sqliteTable(
  "ocr_pages_staging",
  {
    attemptId: text("attempt_id").notNull(),
    runId: text("run_id").notNull(),
    descriptionId: text("description_id").notNull(),
    pageSeq: integer("page_seq").notNull(),
    tenantId: text("tenant_id").notNull(),
    text: text("text").notNull().default(""),
    sourceKey: text("source_key"),
    altoKey: text("alto_key"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.attemptId, t.pageSeq] }),
    index("ocr_pages_staging_desc_idx").on(t.tenantId, t.descriptionId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// Media pipeline publication (0.8.0)
// One row per attempt to publish a ready pipeline volume (migration
// 0088). `claimed` and `copying` are in flight, at most one per volume;
// one row per volume may be `published`; and at most one in-flight or
// published row may name a canonical key across all tenants, because
// the canonical key space is shared. Those three rules are partial
// unique indexes in the migration. `canonicalExpect` is the condition
// the canonical put is made under. The `previous*` columns record a
// pre-pipeline chain of delivery objects, which nothing in Fisqua
// deletes. Rows are never deleted by application code.
// ---------------------------------------------------------------------------
export const pipelinePublications = sqliteTable(
  "pipeline_publications",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "restrict" }),
    runVolumeId: text("run_volume_id")
      .notNull()
      .references(() => pipelineRunVolumes.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    status: text("status", { enum: [...PIPELINE_PUBLICATION_STATUSES] }).notNull(),
    claimId: text("claim_id").notNull(),
    canonicalUrl: text("canonical_url").notNull(),
    canonicalKey: text("canonical_key").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    /** JSON `{ absent: true }` or `{ etag }`. */
    canonicalExpect: text("canonical_expect").notNull(),
    /** JSON `{ iiifManifestUrl, hasDigital }` read just before copying. */
    descriptionBefore: text("description_before"),
    previousCatalogueUrl: text("previous_catalogue_url"),
    previousManifestSha256: text("previous_manifest_sha256"),
    previousManifestEtag: text("previous_manifest_etag"),
    previousManifestCopyKey: text("previous_manifest_copy_key"),
    /** JSON array of image service roots, or null. */
    previousImageRoots: text("previous_image_roots"),
    retirementStatus: text("retirement_status", { enum: [...PIPELINE_RETIREMENT_STATUSES] })
      .notNull()
      .default("none"),
    ocrPagesWritten: integer("ocr_pages_written"),
    ocrBytesRead: integer("ocr_bytes_read"),
    /** JSON `{ class, ... }`, or null. */
    error: text("error"),
    needsPerson: integer("needs_person", { mode: "boolean" }).notNull().default(false),
    resolveAttempts: integer("resolve_attempts").notNull().default(0),
    claimedAt: integer("claimed_at").notNull(),
    copyingAt: integer("copying_at"),
    publishedAt: integer("published_at"),
    finishedAt: integer("finished_at"),
    /** Where migrated OCR text replaced by this publication was kept. */
    previousOcrCopyKey: text("previous_ocr_copy_key"),
    previousOcrSha256: text("previous_ocr_sha256"),
  },
  (table) => [
    uniqueIndex("pipeline_publications_in_flight")
      .on(table.pipelineVolumeId)
      .where(sql`status IN ('claimed','copying')`),
    uniqueIndex("pipeline_publications_published")
      .on(table.pipelineVolumeId)
      .where(sql`status = 'published'`),
    uniqueIndex("pipeline_publications_canonical_key")
      .on(table.canonicalKey)
      .where(sql`status IN ('claimed','copying','published')`),
    index("pipeline_publications_tenant_idx").on(table.tenantId, table.status, table.claimedAt),
    index("pipeline_publications_stalled_idx")
      .on(table.needsPerson, table.resolveAttempts, table.status, table.copyingAt, table.claimedAt)
      .where(sql`status IN ('claimed','copying')`),
  ],
);

// ---------------------------------------------------------------------------
// Capture link (0.8.0, migration 0093)
// The direct link by which a Captua unit delivers its capture manifests
// and follows its volumes, under the Captua exchange contract. A
// scanner is one unit with its bearer token, of which only the SHA-256
// is kept; one per tenant for now, kept a table of its own so that
// several per tenant
// only lift the unique index. `revokedAt` refuses the token from the
// next call; `rateWindowStart` and `rateWindowCalls` are its fixed
// one-minute call counter. A delivery is one manifest received, over the
// link from its scanner or from a file by the registration command (its
// `route`, 0095), with the answer given so a repeated id gets it back
// verbatim; `bodySha256`
// is the digest of the parsed body in canonical form (keys sorted, no
// whitespace). `records` keeps the accepted manifest's records, which
// capture QC decisions are made against; `seq`
// orders deliveries by commit; one per volume is `registered`. An
// image of an accepted manifest is a `captureImages` row, with every
// object it names (the RAW capture and its preview), digests and sizes.
// ---------------------------------------------------------------------------
export const captureScanners = sqliteTable(
  "capture_scanners",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    tokenSha256: text("token_sha256"),
    tokenCreatedAt: integer("token_created_at"),
    lastSeenAt: integer("last_seen_at"),
    revokedAt: integer("revoked_at"),
    rateWindowStart: integer("rate_window_start"),
    rateWindowCalls: integer("rate_window_calls").notNull().default(0),
    /** Raised by every token write, which is guarded by the value it read (0101). */
    revision: integer("revision").notNull().default(0),
    /** The id of the token write that set `revision` (0101). */
    writeId: text("write_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** The mode the unit last reported with its user list, and when (0112); null until it reports one. */
    mode: text("mode", { enum: [...CAPTURE_SCANNER_MODES] }),
    modeReportedAt: integer("mode_reported_at"),
    /** The unit's name and device id as reported when it paired (0123); null for a scanner registered before pairing. */
    unitName: text("unit_name"),
    deviceId: text("device_id"),
  },
  (table) => [
    uniqueIndex("capture_scanners_tenant_idx").on(table.tenantId),
    uniqueIndex("capture_scanners_token_idx").on(table.tokenSha256),
  ],
);

// ---------------------------------------------------------------------------
// Capture pairing (0.9.0, migration 0123)
// The handshake by which a Captua unit is linked to a workspace by a
// six-character code (contract 1.11). A `capturePairingCodes` row is one
// code issued by a unit; only the SHA-256 of the code and of the secret
// the unit collects with are kept. `state` is `waiting` until a manager
// approves the code, `approved` until the unit collects, `collected`
// after, and `void` when withdrawn or expired. `expiresAt` is the end of
// the current step and `collectBy` the end of the collection window; the
// two `...RevisionSeen` columns are the scanner and key revisions the
// approver saw, which are checked at collection. `pollWindowStart` and
// `pollWindowCalls` are the code's fixed one-minute poll counter.
// `captureScannerKeys` holds the storage key sealed for a workspace's
// unit, one row per tenant, with a `revision` raised by every write;
// an erased row has `sealed` null, and `erasedBy` is plain text, not a
// key to users. `capturePairingLimits` is the counter of the rate
// limits no other table holds, one row per limit key. `expiresAt` and
// `windowStart` are indexed for the live-code count and for the
// deletion of rows more than a day old.
// ---------------------------------------------------------------------------
export const capturePairingCodes = sqliteTable(
  "capture_pairing_codes",
  {
    id: text("id").primaryKey(),
    codeSha256: text("code_sha256").notNull(),
    collectSecretSha256: text("collect_secret_sha256").notNull(),
    unitName: text("unit_name").notNull(),
    deviceId: text("device_id").notNull(),
    /** The workspace the unit reports it is currently linked to; never looked up. */
    currentTenant: text("current_tenant"),
    state: text("state", { enum: [...CAPTURE_PAIRING_STATES] }).notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    tenantId: text("tenant_id").references(() => tenants.id, { onDelete: "restrict" }),
    approvedBy: text("approved_by").references(() => users.id, { onDelete: "set null" }),
    approvedAt: integer("approved_at"),
    collectBy: integer("collect_by"),
    scannerRevisionSeen: integer("scanner_revision_seen"),
    keysRevisionSeen: integer("keys_revision_seen"),
    collectedAt: integer("collected_at"),
    pollWindowStart: integer("poll_window_start"),
    pollWindowCalls: integer("poll_window_calls").notNull().default(0),
  },
  (table) => [
    uniqueIndex("capture_pairing_codes_code_idx").on(table.codeSha256),
    index("capture_pairing_codes_expires_idx").on(table.expiresAt),
  ],
);

export const captureScannerKeys = sqliteTable("capture_scanner_keys", {
  tenantId: text("tenant_id")
    .primaryKey()
    .references(() => tenants.id, { onDelete: "restrict" }),
  applianceId: text("appliance_id").notNull(),
  bucket: text("bucket").notNull(),
  /** The sealed key; null once erased. */
  sealed: text("sealed"),
  ageRecipient: text("age_recipient").notNull(),
  /** Raised by every write. */
  revision: integer("revision").notNull(),
  storedAt: integer("stored_at").notNull(),
  erasedAt: integer("erased_at"),
  /** Plain text, not a key to users. */
  erasedBy: text("erased_by"),
});

export const capturePairingLimits = sqliteTable(
  "capture_pairing_limits",
  {
    key: text("key").primaryKey(),
    windowStart: integer("window_start").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [index("capture_pairing_limits_window_idx").on(table.windowStart)],
);

export const captureDeliveries = sqliteTable(
  "capture_deliveries",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** The manifest's envelope `id`. */
    id: text("id").notNull(),
    /** `link` or `file` (0095). */
    route: text("route", { enum: [...CAPTURE_DELIVERY_ROUTES] }).notNull(),
    /** The scanner of a link delivery; null for a file delivery. */
    scannerId: text("scanner_id").references(() => captureScanners.id, { onDelete: "restrict" }),
    referenceCode: text("reference_code"),
    pipelineVolumeId: text("pipeline_volume_id").references(() => pipelineVolumes.id, {
      onDelete: "restrict",
    }),
    bodySha256: text("body_sha256").notNull(),
    state: text("state", { enum: [...CAPTURE_DELIVERY_STATES] }).notNull(),
    /**
     * JSON array of `{ rule, message, ... }` that an accepted delivery's
     * registration reported without refusing it. A refusal's problems are
     * in its answer only.
     */
    problems: text("problems").notNull().default("[]"),
    answerStatus: integer("answer_status").notNull(),
    /**
     * The JSON body answered, returned verbatim on a repeated id. This,
     * `problems` and `records` are stored as `{"$gzip": ...}` past
     * 64 KiB (`packJson` in the capture link).
     */
    answerBody: text("answer_body").notNull(),
    /** JSON array of the accepted manifest's records, or null. */
    records: text("records"),
    /** The accepted manifest's openings, records `in_review` or `approved`; 0 for a refusal (0095). */
    openings: integer("openings").notNull(),
    /**
     * The accepted manifest's records `rejected`, each an opening with a
     * retake outstanding on the unit; 0 for a refusal (0110). Any holds
     * the volume from processing (`hold.server.ts`).
     */
    rejectedRecords: integer("rejected_records").notNull().default(0),
    receivedAt: integer("received_at").notNull(),
    supersededBy: text("superseded_by"),
    supersededAt: integer("superseded_at"),
    /** The tenant's deliveries in the order they were committed. */
    seq: integer("seq").notNull(),
    /** The request that wrote an accepted delivery; its images join on it. */
    writeId: text("write_id"),
    /**
     * When the review run sweep declined the delivery for a reason of its
     * own, in ms (0104); the sweep leaves it out until a person's Prepare
     * or Retry clears it.
     */
    reviewDeclinedAt: integer("review_declined_at"),
    /**
     * What the manifest volume says of its calibration shots, `present` or
     * `skipped` (contract §13, 0128); null when it says nothing.
     */
    calibrationStatus: text("calibration_status", { enum: ["present", "skipped"] }),
    /** Why the shots were skipped, as the unit gave it; only with `skipped` (0128). */
    calibrationSkippedReason: text("calibration_skipped_reason"),
    /**
     * When the preservation tick found nothing to preserve for the
     * delivery, in ms (0142): its masters already in the object's head, or
     * a fault of its own. Later ticks leave it out.
     */
    preservationConsideredAt: integer("preservation_considered_at"),
    /** Why the tick found nothing to preserve (0142): `unchanged`, or the refusal's code. */
    preservationConsideredReason: text("preservation_considered_reason"),
    /** The revision of the delivery's capture QC set when it was considered (0142); a later revision makes it eligible again. */
    preservationConsideredRevision: integer("preservation_considered_revision"),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id] }),
    index("capture_deliveries_ref_idx").on(table.tenantId, table.referenceCode, table.receivedAt),
    uniqueIndex("capture_deliveries_seq_idx").on(table.tenantId, table.seq),
    uniqueIndex("capture_deliveries_holder_idx")
      .on(table.tenantId, table.pipelineVolumeId)
      .where(sql`state = 'registered'`),
  ],
);

export const captureImages = sqliteTable(
  "capture_images",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** With `tenantId`, the delivery's key (a composite foreign key in 0093). */
    deliveryId: text("delivery_id").notNull(),
    captuaRecordId: integer("captua_record_id").notNull(),
    captureId: text("capture_id").notNull(),
    pairId: text("pair_id"),
    role: text("role", { enum: ["left", "right", "single"] }).notNull(),
    pageKey: text("page_key").notNull(),
    /** The capture as shot (the RAW on a RAW rig), by its full key in the masters bucket. */
    captureKey: text("capture_key").notNull(),
    captureSha256: text("capture_sha256").notNull(),
    captureBytes: integer("capture_bytes"),
    previewKey: text("preview_key"),
    previewSha256: text("preview_sha256"),
    previewBytes: integer("preview_bytes"),
    /** The status of the image's record in the manifest (0100; `excluded` from 0111); null where it could not be told. */
    recordStatus: text("record_status", { enum: ["captured", "in_review", "approved", "rejected", "excluded"] }),
    /**
     * The clockwise rotation, 0, 90, 180 or 270 degrees, that makes the
     * image the pipeline reads upright from its stored pixels, EXIF
     * ignored (0109); null follows the EXIF tag.
     */
    rotateDeg: integer("rotate_deg"),
  },
  (table) => [
    index("capture_images_delivery_idx").on(table.tenantId, table.deliveryId),
    index("capture_images_record_idx").on(table.tenantId, table.deliveryId, table.captuaRecordId),
  ],
);

/**
 * A delivery's calibration shots (contract §13, 0128): photographs of a
 * colour reference card, never pages, kept apart from `captureImages` so
 * nothing that reads a volume's images or openings meets them. `seq` is
 * the shot's place in the manifest's list, from 1; `settings` is the JSON
 * object the manifest gives, as given.
 */
export const captureCalibrationShots = sqliteTable(
  "capture_calibration_shots",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** With `tenantId`, the delivery's key (a composite foreign key in 0128). */
    deliveryId: text("delivery_id").notNull(),
    seq: integer("seq").notNull(),
    captureId: text("capture_id").notNull(),
    filename: text("filename").notNull(),
    camera: text("camera").notNull(),
    /** ISO 8601, as the manifest gives it. */
    capturedAt: text("captured_at").notNull(),
    settings: text("settings").notNull(),
    appliesFromCaptureId: text("applies_from_capture_id").notNull(),
    captureKey: text("capture_key").notNull(),
    captureSha256: text("capture_sha256").notNull(),
    captureBytes: integer("capture_bytes"),
    previewKey: text("preview_key"),
    previewSha256: text("preview_sha256"),
    previewBytes: integer("preview_bytes"),
    rotateDeg: integer("rotate_deg"),
  },
  (table) => [uniqueIndex("capture_calibration_shots_delivery_idx").on(table.tenantId, table.deliveryId, table.seq)],
);

// ---------------------------------------------------------------------------
// Capture QC (0.8.0, migrations 0094 and 0096; excluded openings, 0111)
// The decisions Fisqua makes on each opening a Captua unit delivered
// (the Captua exchange contract's capture QC). A `captureQcSets` row is
// the decision set of one delivery: decisions belong to the delivery
// they were made
// on. A retake's new delivery starts with the approvals of the openings
// whose images it did not change, carried from the delivery it
// supersedes (`carriedFrom`, migration 0100). `decisionsId` and
// `decidedAt` change with every write; the counts and `state` are
// recounted from the decisions in the same batch. A decision is one per
// opening (Captua record): approved, rejected for retake, or excluded
// as not a page (a test shot, a duplicate), with its reason when
// rejected, an optional
// note (required for `other`), and who decided, by id and by the name
// the unit is told. Rotations are per image of a decision, in
// quarter-turns clockwise. An image is its capture id and its role
// together: the left and right images of a spread come from one trigger
// of the rig and share a capture id. A volume's capture QC reviewer is one
// `captureQcReviewers` row.
// ---------------------------------------------------------------------------
export const captureQcSets = sqliteTable(
  "capture_qc_sets",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** With `tenantId`, the delivery's key (a composite foreign key in 0094). */
    deliveryId: text("delivery_id").notNull(),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    decisionsId: text("decisions_id").notNull(),
    decidedAt: integer("decided_at").notNull(),
    revision: integer("revision").notNull(),
    /** The delivery's openings: its records `in_review` or `approved`. */
    openingCount: integer("opening_count").notNull(),
    decidedCount: integer("decided_count").notNull().default(0),
    approvedCount: integer("approved_count").notNull().default(0),
    rejectedCount: integer("rejected_count").notNull().default(0),
    /** Openings excluded as not pages (0111); approved, rejected and excluded add up to decided. */
    excludedCount: integer("excluded_count").notNull().default(0),
    /** The bytes of every note of the set; capped at 1,000,000 by a CHECK. */
    notesBytes: integer("notes_bytes").notNull().default(0),
    state: text("state", { enum: [...CAPTURE_QC_SET_STATES] }).notNull(),
    stateEnteredAt: integer("state_entered_at").notNull(),
    /** The request that last wrote the set. */
    writeId: text("write_id").notNull(),
    /** The delivery the set's first approvals were carried from on a retake (0100); null otherwise. */
    carriedFrom: text("carried_from"),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.deliveryId] }),
    uniqueIndex("capture_qc_sets_decisions_idx").on(table.tenantId, table.decisionsId),
    index("capture_qc_sets_volume_idx").on(table.tenantId, table.pipelineVolumeId),
  ],
);

export const captureQcDecisions = sqliteTable(
  "capture_qc_decisions",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    deliveryId: text("delivery_id").notNull(),
    captuaRecordId: integer("captua_record_id").notNull(),
    decision: text("decision", { enum: [...CAPTURE_QC_DECISIONS] }).notNull(),
    reason: text("reason", { enum: [...CAPTURE_QC_REASONS] }),
    /** The image of a two-image opening to retake, for a rejection only (0106). */
    side: text("side", { enum: [...CAPTURE_QC_SIDES] }),
    note: text("note"),
    decidedBy: text("decided_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    decidedByName: text("decided_by_name").notNull(),
    decidedAt: integer("decided_at").notNull(),
    /** The set's revision as of the write that last wrote this decision (0100). */
    setRevision: integer("set_revision").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.deliveryId, table.captuaRecordId] })],
);

export const captureQcRotations = sqliteTable(
  "capture_qc_rotations",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    deliveryId: text("delivery_id").notNull(),
    captuaRecordId: integer("captua_record_id").notNull(),
    captureId: text("capture_id").notNull(),
    role: text("role", { enum: [...CAPTURE_IMAGE_ROLES] }).notNull(),
    quarterTurns: integer("quarter_turns").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.deliveryId, table.captuaRecordId, table.captureId, table.role] }),
  ],
);

/**
 * Each decision set the unit read from the decisions endpoint (0100):
 * one row per `decisionsId`, with the set's revision as answered, and
 * when the unit first and last read it.
 */
export const captureQcFetches = sqliteTable(
  "capture_qc_fetches",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    deliveryId: text("delivery_id").notNull(),
    decisionsId: text("decisions_id").notNull(),
    /** The set's revision as the endpoint answered it. */
    setRevision: integer("set_revision").notNull(),
    firstFetchedAt: integer("first_fetched_at").notNull(),
    lastFetchedAt: integer("last_fetched_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.decisionsId] }),
    index("capture_qc_fetches_delivery_idx").on(table.tenantId, table.deliveryId, table.setRevision),
  ],
);

export const captureQcReviewers = sqliteTable(
  "capture_qc_reviewers",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    reviewerId: text("reviewer_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    assignedBy: text("assigned_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    assignedAt: integer("assigned_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.pipelineVolumeId] }),
    index("capture_qc_reviewers_reviewer_idx").on(table.tenantId, table.reviewerId),
  ],
);

/**
 * The review runs of a capture delivery (0103): one row per review run
 * and volume, with the runner's report and what became of the tiles.
 * A review run writes no `pipeline_run_volumes` row, so it holds and
 * releases nothing that processing reads.
 */
export const captureReviewRuns = sqliteTable(
  "capture_review_runs",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "restrict" }),
    deliveryId: text("delivery_id").notNull(),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    /** `{slug}/{delivery id}/`, as the spec named it. */
    reviewPrefix: text("review_prefix").notNull(),
    status: text("status", { enum: [...CAPTURE_REVIEW_RUN_STATUSES] })
      .notNull()
      .default("dispatched"),
    claimId: text("claim_id"),
    idempotencyKey: text("idempotency_key"),
    bodySha256: text("body_sha256"),
    storedResponse: text("stored_response"),
    attempt: text("attempt"),
    /** JSON `{ class, ... }`, or null. */
    error: text("error"),
    tilesBytes: integer("tiles_bytes"),
    reportKey: text("report_key"),
    reportedAt: integer("reported_at"),
    createdAt: integer("created_at").notNull(),
    purgeStatus: text("purge_status", { enum: [...CAPTURE_REVIEW_PURGE_STATUSES] }),
    purgedAt: integer("purged_at"),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.runId, table.pipelineVolumeId] }),
    index("capture_review_runs_delivery_idx").on(table.tenantId, table.deliveryId, table.createdAt),
    index("capture_review_runs_volume_idx").on(table.tenantId, table.pipelineVolumeId, table.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// Digitization queue (0112)
// A scanner's operators are the user list its Captua unit sends, kept
// per scanner and replaced whole by each send; they are not Fisqua
// accounts. A queue entry is one description the workspace wants
// captured, one row per description per tenant, withdrawn rather than
// deleted. `changedAt` is stamped by every write and strictly increases
// across the tenant's entries, so its maximum orders the queue's
// revisions; `withdrawnAt` carries the withdrawal's stamp. The unit's
// acknowledgement is kept on the entry: applied (with its collection
// id), skipped (with its reason), and the highest revision stamp it was
// acknowledged under (`ackedRevision`). A volume with retakes
// outstanding is in the queue without a row; `origin` 'retake' marks a
// row written to hold its assignment, note or acknowledgement.
// ---------------------------------------------------------------------------
export const captureScannerOperators = sqliteTable(
  "capture_scanner_operators",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    scannerId: text("scanner_id")
      .notNull()
      .references(() => captureScanners.id, { onDelete: "restrict" }),
    username: text("username").notNull(),
    displayName: text("display_name").notNull(),
    role: text("role", { enum: [...CAPTURE_OPERATOR_ROLES] }).notNull(),
    active: integer("active", { mode: "boolean" }).notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scannerId, table.username] }),
    index("capture_scanner_operators_tenant_idx").on(table.tenantId, table.scannerId),
  ],
);

export const captureQueueEntries = sqliteTable(
  "capture_queue_entries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    descriptionId: text("description_id")
      .notNull()
      .references(() => descriptions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    /**
     * 'retake' for a row written only to hold a retake volume's
     * assignment, note or acknowledgement; its id is the pipeline
     * volume's. 'queue' for a description someone added.
     */
    origin: text("origin", { enum: [...CAPTURE_QUEUE_ORIGINS] }).notNull().default("queue"),
    action: text("action", { enum: [...CAPTURE_QUEUE_ACTIONS] }).notNull().default("full-digitisation"),
    note: text("note"),
    scannerId: text("scanner_id").references(() => captureScanners.id, { onDelete: "restrict" }),
    /** An operator of `scannerId`, by the unit's username; needs the scanner. */
    assigneeUsername: text("assignee_username"),
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    addedAt: integer("added_at").notNull(),
    changedAt: integer("changed_at").notNull(),
    withdrawnAt: integer("withdrawn_at"),
    appliedAt: integer("applied_at"),
    collectionId: text("collection_id"),
    skippedAt: integer("skipped_at"),
    skippedReason: text("skipped_reason"),
    ackedRevision: integer("acked_revision"),
    /** The stamp at which a withdrawn entry was added again; earlier revisions' acknowledgements do not count. */
    revivedStamp: integer("revived_stamp"),
  },
  (table) => [
    uniqueIndex("capture_queue_entries_description_idx").on(table.tenantId, table.descriptionId),
    index("capture_queue_entries_position_idx").on(table.tenantId, table.position),
    index("capture_queue_entries_scanner_idx").on(table.tenantId, table.scannerId),
  ],
);

/**
 * The queue revisions answered to each scanner (0112), with the stamp
 * each was served at; an acknowledgement counts only under one of them.
 */
export const captureQueueServed = sqliteTable(
  "capture_queue_served",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    scannerId: text("scanner_id")
      .notNull()
      .references(() => captureScanners.id, { onDelete: "restrict" }),
    revision: text("revision").notNull(),
    stamp: integer("stamp").notNull(),
    servedAt: integer("served_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scannerId, table.revision] }),
    index("capture_queue_served_age_idx").on(table.tenantId, table.scannerId, table.servedAt),
  ],
);

// Duplicate candidates (migration 0129). A scheduled job reads the marks in
// `duplicate_recheck`, rechecks those records, and writes the pairs to
// `duplicate_candidates`. The triggers in the migration write the marks;
// the app writes none of these tables except through the job.

// One row per record to look at again: an entity (`descriptionId` empty) or
// an entity on one description. A record marked again gets a higher `seq`.
export const duplicateRecheck = sqliteTable(
  "duplicate_recheck",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    entityId: text("entity_id").notNull(),
    descriptionId: text("description_id").notNull().default(""),
    markedAt: integer("marked_at").notNull(),
  },
  (table) => [unique("duplicate_recheck_entity_description_unq").on(table.entityId, table.descriptionId)],
);

// The name-key deletion variants of each entity, for names one edit apart.
export const duplicateNameDeletions = sqliteTable(
  "duplicate_name_deletions",
  {
    federationId: text("federation_id").notNull(),
    deletion: text("deletion").notNull(),
    entityId: text("entity_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.federationId, table.deletion, table.entityId] }),
    index("duplicate_name_deletions_entity_idx").on(table.entityId),
  ],
);

// The candidate pairs. `idA` sorts before `idB`; `facts` is JSON.
export const duplicateCandidates = sqliteTable(
  "duplicate_candidates",
  {
    idA: text("id_a").notNull(),
    idB: text("id_b").notNull(),
    federationId: text("federation_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    facts: text("facts").notNull(),
    weight: integer("weight").notNull(),
    computedAt: integer("computed_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.idA, table.idB] }),
    index("duplicate_candidates_weight_idx").on(table.tenantId, sql`${table.weight} DESC`),
    index("duplicate_candidates_id_a_idx").on(table.idA),
    index("duplicate_candidates_id_b_idx").on(table.idB),
  ],
);

// ---------------------------------------------------------------------------
// Preservation registry (migrations 0130 and 0141), federation-scoped and
// shaped by OCFL objects and versions. The `enum:` hints mirror the SQL
// CHECKs in the migration, which Drizzle does not model; nor does it
// model the append-only triggers on `preservation_events` or the
// composite foreign keys, which carry the workspace (`tenant_id`) in
// every key within the registry and live in migration 0141.
// Timestamps are epoch milliseconds.
// ---------------------------------------------------------------------------

export const PRESERVATION_OBJECT_STATES = ["active", "withdrawn"] as const;
export const PRESERVATION_DIGEST_ALGORITHMS = ["sha256"] as const;
export const PRESERVATION_LOCATION_TYPES = [
  "b2",
  "dropbox",
  "nas",
  "glacier",
  "ucsb-storage",
  "physical-media",
  "other",
] as const;
export const PRESERVATION_COPY_ROLES = ["canonical", "offsite", "local", "offline"] as const;
export const PRESERVATION_OBJECT_LOCKS = ["none", "compliance"] as const;
export const PRESERVATION_COPY_STATES = ["present", "missing", "retired"] as const;
export const PRESERVATION_EVENT_KINDS = [
  "object-registered",
  "version-added",
  "copy-added",
  "copy-missing",
  "copy-retired",
  "fixity-check",
  "object-withdrawn",
] as const;
export const PRESERVATION_EVENT_RESULTS = ["pass", "fail", "partial"] as const;
export const PRESERVATION_EVENT_METHODS = [
  "ocfl-validate",
  "bagit-full",
  "manifest-compare",
  "payload-oxum",
  "rclone-check",
  "md5-crosscheck",
] as const;
export const PRESERVATION_EVENT_ORIGINS = ["run", "imported", "operator"] as const;
export const PRESERVATION_SECOND_COPY_TYPES = ["dropbox", "b2", "nas", "other"] as const;
/** The form of a Dropbox root namespace id (migration 0144): 1 to 20 digits. */
export const DROPBOX_ROOT_NAMESPACE_PATTERN = /^[0-9]{1,20}$/;

// One row per OCFL object, one object per catalogue unit. `ocflId` is
// `<collection prefix>/<reference code>`, unique in the federation, and
// also the object's path under the storage layout. `referenceCode` is
// unique within the workspace (`tenantId`) of the federation.
// `descriptionId` links the description, at most one object per
// description in a workspace, and is cleared when that description is
// deleted. `headVersion` and `inventorySha256` describe the head
// inventory. An object is never deleted; one taken out of preservation
// is `withdrawn`.
export const preservationObjects = sqliteTable(
  "preservation_objects",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    ocflId: text("ocfl_id").notNull(),
    referenceCode: text("reference_code").notNull(),
    descriptionId: text("description_id").references(() => descriptions.id, { onDelete: "set null" }),
    unitKind: text("unit_kind").notNull(),
    preservationScope: integer("preservation_scope", { mode: "boolean" }).notNull().default(true),
    publicationScope: integer("publication_scope", { mode: "boolean" }).notNull().default(false),
    headVersion: integer("head_version").notNull(),
    digestAlgorithm: text("digest_algorithm", { enum: PRESERVATION_DIGEST_ALGORITHMS }).notNull().default("sha256"),
    inventorySha256: text("inventory_sha256").notNull(),
    state: text("state", { enum: PRESERVATION_OBJECT_STATES }).notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("preservation_objects_ocfl_id_idx").on(table.federationId, table.ocflId),
    uniqueIndex("preservation_objects_reference_idx").on(table.federationId, table.tenantId, table.referenceCode),
    uniqueIndex("preservation_objects_description_idx")
      .on(table.descriptionId, table.tenantId)
      .where(sql`description_id IS NOT NULL`),
    uniqueIndex("preservation_objects_tenant_key_idx").on(table.tenantId, table.id),
    uniqueIndex("preservation_objects_federation_key_idx").on(table.federationId, table.tenantId, table.id),
    index("preservation_objects_federation_id_idx").on(table.federationId, table.id),
  ],
);

// One row per version of an object, keyed by object and `number` (1,
// 2, ...). `created`, `message`, `userName` and `userAddress` are the
// inventory's values for the version. `fileCount` and `byteCount` count
// the version's state. `deliveryId`, with `tenantId`, names the capture
// delivery the version came from (a composite foreign key in 0141).
export const preservationVersions = sqliteTable(
  "preservation_versions",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** With `tenantId`, the object's key (a composite foreign key in 0141). */
    objectId: text("object_id").notNull(),
    number: integer("number").notNull(),
    created: text("created").notNull(),
    message: text("message").notNull(),
    userName: text("user_name"),
    userAddress: text("user_address"),
    fileCount: integer("file_count").notNull(),
    byteCount: integer("byte_count").notNull(),
    deliveryId: text("delivery_id"),
    inventorySha256: text("inventory_sha256").notNull(),
    recordedAt: integer("recorded_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.objectId, table.number] }),
    uniqueIndex("preservation_versions_tenant_key_idx").on(table.tenantId, table.objectId, table.number),
    index("preservation_versions_delivery_idx")
      .on(table.tenantId, table.deliveryId)
      .where(sql`delivery_id IS NOT NULL`),
  ],
);

// One row per copy of an object at a location: a bucket and key prefix,
// a Dropbox path, a NAS path or a media label in `locator`.
// `headVersionSeen` is the head version the copy last verified, null
// until one is. A copy is never deleted; one no longer kept is `retired`.
// The four `lastCheck*` columns hold the copy's latest full fixity check
// as the ledger's `latestCheckOf` chooses it (its event id, result,
// `occurred_at` and `recorded_at`), all null until one is recorded; the
// writers keep them with `recordLatestCheckSql`
// (`app/lib/preservation/copy-status-sql.ts`) in the batch that inserts
// the check. `rootNamespace` (migration 0146) is the Dropbox namespace a
// Dropbox copy lies in, null for the personal space and for any other
// location; a Dropbox copy's destination is its locator
// (`<root>/<object id>/`) and that namespace, and the location index
// counts the namespace, null as one namespace of its own.
export const preservationCopies = sqliteTable(
  "preservation_copies",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** With `tenantId`, the object's key (a composite foreign key in 0141). */
    objectId: text("object_id").notNull(),
    locationType: text("location_type", { enum: PRESERVATION_LOCATION_TYPES }).notNull(),
    locator: text("locator").notNull(),
    role: text("role", { enum: PRESERVATION_COPY_ROLES }).notNull(),
    objectLock: text("object_lock", { enum: PRESERVATION_OBJECT_LOCKS }).notNull().default("none"),
    retainUntil: integer("retain_until"),
    state: text("state", { enum: PRESERVATION_COPY_STATES }).notNull().default("present"),
    headVersionSeen: integer("head_version_seen"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    rootNamespace: text("root_namespace"),
    lastCheckEventId: text("last_check_event_id"),
    lastCheckResult: text("last_check_result", { enum: PRESERVATION_EVENT_RESULTS }),
    lastCheckAt: integer("last_check_at"),
    lastCheckRecordedAt: integer("last_check_recorded_at"),
  },
  (table) => [
    uniqueIndex("preservation_copies_location_idx").on(
      table.objectId, table.locationType, table.locator, sql`COALESCE(${table.rootNamespace}, '')`,
    ),
    uniqueIndex("preservation_copies_tenant_key_idx").on(table.tenantId, table.objectId, table.id),
    index("preservation_copies_status_idx").on(
      table.objectId, table.state, table.lastCheckResult, table.lastCheckAt, table.locationType, table.role, table.headVersionSeen,
    ),
  ],
);

// The append-only ledger (BEFORE UPDATE / BEFORE DELETE triggers RAISE
// ABORT, and a BEFORE INSERT trigger refuses an id already present). The
// table is WITHOUT ROWID in the migration, which Drizzle does not model;
// queries are unaffected. An event names its object, and the version and
// copy it concerns when it concerns one, by keys that carry the
// workspace, so it can name only a version or copy of its own object.
// `origin` is `run` for an event Fisqua ran, `imported` for one taken
// from records, whose document or file is named in `source`, and
// `operator` for one an operator recorded by hand. `occurredAt` is when
// it happened, `recordedAt` when the row was written.
export const preservationEvents = sqliteTable(
  "preservation_events",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    objectId: text("object_id").notNull(),
    version: integer("version"),
    copyId: text("copy_id"),
    kind: text("kind", { enum: PRESERVATION_EVENT_KINDS }).notNull(),
    result: text("result", { enum: PRESERVATION_EVENT_RESULTS }),
    method: text("method", { enum: PRESERVATION_EVENT_METHODS }),
    origin: text("origin", { enum: PRESERVATION_EVENT_ORIGINS }).notNull(),
    source: text("source"),
    detail: text("detail"),
    actor: text("actor"),
    occurredAt: integer("occurred_at").notNull(),
    recordedAt: integer("recorded_at").notNull(),
  },
  (table) => [
    index("preservation_events_object_idx").on(table.objectId, table.occurredAt),
    index("preservation_events_copy_idx").on(table.copyId, table.kind, table.occurredAt),
    index("preservation_events_federation_order_idx").on(table.federationId, table.occurredAt, table.id),
  ],
);

// ---------------------------------------------------------------------------
// The task envelope (migration 0140). One `tasks` row per piece of work
// in any module: who does it, who reviews it, whether review applies,
// the outcome and the credit. The kind (`<module>.<name>`) and the
// subject are open text, validated by the registry in
// `app/lib/tasks/registry.server.ts`; the subject keeps its own state in
// its own table. `task_records` lists the records a task covers, written
// once at filing; `task_events` logs every transition. None of the three
// can be deleted, a closed task cannot change, and a task keeps its
// kind, subject and origin (the migration's triggers). Task ids share
// the id space of `pending_decisions` (`app/lib/tasks/types.ts`).
// ---------------------------------------------------------------------------

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    volumeDescriptionId: text("volume_description_id").references(() => descriptions.id, { onDelete: "restrict" }),
    originKind: text("origin_kind", { enum: TASK_ORIGIN_KINDS }).notNull(),
    originUserId: text("origin_user_id").references(() => users.id, { onDelete: "restrict" }),
    originLabel: text("origin_label"),
    originRef: text("origin_ref"),
    assigneeId: text("assignee_id").references(() => users.id, { onDelete: "restrict" }),
    assignedBy: text("assigned_by").references(() => users.id, { onDelete: "restrict" }),
    assignedAt: integer("assigned_at"),
    reviewerId: text("reviewer_id").references(() => users.id, { onDelete: "restrict" }),
    reviewerPool: text("reviewer_pool", { enum: TASK_REVIEWER_POOLS }),
    reviewRequired: integer("review_required", { mode: "boolean" }),
    reviewOutcome: text("review_outcome", { enum: TASK_REVIEW_OUTCOMES }),
    // Only a federation steward may review (migration 0140); set at
    // submission and kept when a steward takes the task from the pool.
    stewardRequired: integer("steward_required", { mode: "boolean" }).notNull().default(false),
    state: text("state", { enum: TASK_STATES }).notNull().default("backlog"),
    result: text("result"), // JSON, the kind's shape
    writeId: text("write_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    closedAt: integer("closed_at"),
  },
  (table) => [
    index("tasks_board_idx").on(table.tenantId, table.state, table.kind),
    index("tasks_assignee_idx").on(table.assigneeId, table.state),
    index("tasks_reviewer_idx").on(table.reviewerId, table.state),
    index("tasks_pool_idx")
      .on(table.tenantId, table.reviewerPool, table.state)
      .where(sql`reviewer_pool IS NOT NULL`),
    index("tasks_project_idx").on(table.projectId, table.state),
    index("tasks_subject_idx").on(table.subjectType, table.subjectId),
    index("tasks_volume_idx")
      .on(table.volumeDescriptionId)
      .where(sql`volume_description_id IS NOT NULL`),
  ],
);

export type TaskRow = typeof tasks.$inferSelect;

export const taskRecords = sqliteTable(
  "task_records",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    recordType: text("record_type").notNull(),
    recordId: text("record_id").notNull(),
    access: text("access", { enum: TASK_RECORD_ACCESS }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.recordType, table.recordId] }),
    index("task_records_record_idx").on(table.recordType, table.recordId),
  ],
);

export const taskEvents = sqliteTable(
  "task_events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    event: text("event", { enum: TASK_EVENTS }).notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "restrict" }),
    actorLabel: text("actor_label"),
    // The person an `assigned` or `reviewer_set` event names.
    namedUserId: text("named_user_id").references(() => users.id, { onDelete: "restrict" }),
    fromState: text("from_state", { enum: TASK_STATES }),
    toState: text("to_state", { enum: TASK_STATES }).notNull(),
    note: text("note"),
    // The doer's result on `submitted`, the reviewer's on `edited`.
    result: text("result"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("task_events_task_idx").on(table.taskId, table.createdAt)],
);

// One row per preservation run (migration 0142): the capture volume and
// delivery it preserves, the federation, the OCFL id of the object and
// the version the run writes (for a copy-only run, the version whose
// second copy it makes), whether it only writes the second copy and which
// attempt it is, the SHA-256 of its spec and of the round's master
// SHA-256s, what the runner's report must match (`expect`, JSON), what
// the report said, and when. A run whose canonical copy failed part-way
// is `needs_review` until an operator records it cleared (`clearedAt`,
// `clearedBy`). A later version whose second copy failed while the
// registry held no Dropbox copy of the version before it is
// `second_copy_waiting`, and spends no copy retry until one is held.
export const PRESERVATION_INTAKE_STATUSES = ["dispatched", "dispatch_unknown", "done", "second_copy_failed", "second_copy_waiting", "failed", "needs_review", "aborted"] as const;
export const preservationIntakeRuns = sqliteTable(
  "preservation_intake_runs",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    runId: text("run_id")
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: "restrict" }),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    /** With `tenantId`, the delivery's key (a composite foreign key in 0142). */
    deliveryId: text("delivery_id").notNull(),
    ocflId: text("ocfl_id").notNull(),
    version: integer("version").notNull(),
    copyOnly: integer("copy_only", { mode: "boolean" }).notNull().default(false),
    attempt: integer("attempt").notNull().default(1),
    /** The revision of the delivery's capture QC set the run started from; 0 for none. */
    qcRevision: integer("qc_revision").notNull().default(0),
    specSha256: text("spec_sha256").notNull(),
    mastersSetSha256: text("masters_set_sha256").notNull(),
    expect: text("expect").notNull(),
    status: text("status", { enum: PRESERVATION_INTAKE_STATUSES }).notNull().default("dispatched"),
    claimId: text("claim_id"),
    idempotencyKey: text("idempotency_key"),
    bodySha256: text("body_sha256"),
    storedResponse: text("stored_response"),
    error: text("error"),
    reportedAt: integer("reported_at"),
    /** The report's warnings, a JSON array of strings; they change nothing registered. */
    warnings: text("warnings"),
    /** When an operator cleared a run held for review, and who (a user id); only on `needs_review`. */
    clearedAt: integer("cleared_at"),
    clearedBy: text("cleared_by"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.runId] }),
    index("preservation_intake_runs_volume_idx").on(table.tenantId, table.pipelineVolumeId, table.createdAt),
    index("preservation_intake_runs_delivery_idx").on(table.tenantId, table.deliveryId, table.createdAt),
    index("preservation_intake_runs_object_idx").on(table.federationId, table.ocflId, table.version, table.createdAt),
    index("preservation_intake_runs_status_idx").on(table.status, table.createdAt),
  ],
);

// One row per capture volume that has had a preservation run (migration
// 0142): the run that holds the volume, the one that claimed it last.
// The claim batch sets it; only the holder's report is taken.
export const preservationVolumeHolders = sqliteTable(
  "preservation_volume_holders",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    pipelineVolumeId: text("pipeline_volume_id")
      .notNull()
      .references(() => pipelineVolumes.id, { onDelete: "restrict" }),
    /** With `tenantId`, the holding intake run's key (a composite foreign key in 0142). */
    runId: text("run_id").notNull(),
    claimedAt: integer("claimed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.pipelineVolumeId] })],
);

// One row per operator request to retry the second copy of an object's
// version (migration 0142, `fisqua preservation retry-copy`); `actor` is
// the user's id. The object and version keys carry the workspace and the
// federation. A request starts the version's copy attempts again.
export const preservationCopyRetryRequests = sqliteTable(
  "preservation_copy_retry_requests",
  {
    id: text("id").primaryKey(),
    federationId: text("federation_id")
      .notNull()
      .references(() => federations.id, { onDelete: "restrict" }),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "restrict" }),
    /** With `federationId` and `tenantId`, the object's key (a composite foreign key in 0142). */
    objectId: text("object_id").notNull(),
    /** With `tenantId` and `objectId`, the version's key (a composite foreign key in 0142). */
    version: integer("version").notNull(),
    actor: text("actor").notNull(),
    requestedAt: integer("requested_at").notNull(),
  },
  (table) => [index("preservation_copy_retry_requests_object_idx").on(table.objectId, table.version, table.requestedAt)],
);

// @version v0.11.1
