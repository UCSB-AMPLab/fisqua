/**
 * Tests — context
 *
 * This module deals with lightweight builders that return objects
 * matching the runtime shapes of `userContext` and `tenantContext`
 * from `app/context.ts`.
 * Tests that exercise pure helpers (`hasCapability`,
 * `requireCapability`, `isOperator`, `requireTenantUser`) need to
 * pass a `User` or `Tenant` value without spinning up the real
 * `authMiddleware` or hitting D1 -- these factories produce that
 * value with safe defaults that callers override field-by-field.
 *
 * `makeUserContext` defaults every role flag to `false`, the standing
 * to none from the workspace and the pronouns to not set, defaults
 * `tenantId` to `DEFAULT_TEST_TENANT_ID` (the seeded Neogranadina
 * row), and accepts a `Partial<User>` to override any field.
 *
 * `makeTenantContext` defaults to a `kind: "tenant"` row with the
 * five long-standing capability flags ON (matching the Neogranadina
 * seed) and `descriptiveStandard: "isadg"`. The three operator-granted
 * flags, `importsEnabled`, `mediaPipelineEnabled` and
 * `digitizationEnabled`, default to `false`, because their columns
 * default to 0. Pass overrides to flip
 * capabilities, change `kind` to `"platform"` (operator carve-out
 * tests), or seed a different tenant id.
 *
 * Neither helper writes to D1 or invokes React Router middleware;
 * they just return plain objects. Tests that need real middleware
 * round-trip should use the integration scaffolding in
 * `tests/middleware/auth.test.ts` instead.
 *
 * @version v0.12.0
 */
import type { User, Tenant } from "../../app/context";
import { DEFAULT_TEST_TENANT_ID } from "./db";
import { NEOGRANADINA_FEDERATION_ID } from "../../app/lib/tenant";

/**
 * Build a `User` value with safe defaults for tests. Override any
 * field via the `overrides` argument; missing fields fall back to
 * the v0.3 baseline (every role flag false, no GitHub link, no
 * lastActiveAt) plus `tenantId = DEFAULT_TEST_TENANT_ID`.
 */
export function makeUserContext(overrides: Partial<User> = {}): User {
  return {
    id: overrides.id ?? "test-user-id",
    tenantId: overrides.tenantId ?? DEFAULT_TEST_TENANT_ID,
    email: overrides.email ?? "test@example.com",
    name: overrides.name ?? null,
    isAdmin: overrides.isAdmin ?? false,
    isSuperAdmin: overrides.isSuperAdmin ?? false,
    isCollabAdmin: overrides.isCollabAdmin ?? false,
    isArchiveUser: overrides.isArchiveUser ?? false,
    isUserManager: overrides.isUserManager ?? false,
    isRecordsAdmin: overrides.isRecordsAdmin ?? false,
    isAuthoritiesAdmin: overrides.isAuthoritiesAdmin ?? false,
    isImportsAdmin: overrides.isImportsAdmin ?? false,
    isDigitizationAdmin: overrides.isDigitizationAdmin ?? false,
    standing: overrides.standing ?? null,
    standingSource: overrides.standingSource ?? "workspace",
    pronouns: overrides.pronouns ?? null,
    lastActiveAt: overrides.lastActiveAt ?? null,
    githubId: overrides.githubId ?? null,
  };
}

/**
 * Build a `Tenant` value matching the seeded Neogranadina row by
 * default (kind="tenant", all four capabilities ON, isadg
 * descriptive standard, active status). Override any field via the
 * `overrides` argument; common test patterns include flipping
 * `workSystemEnabled` to false (capability-off route 404 cases)
 * and switching `kind` to `"platform"` (operator carve-out cases).
 */
export function makeTenantContext(overrides: Partial<Tenant> = {}): Tenant {
  const now = Date.now();
  return {
    id: overrides.id ?? DEFAULT_TEST_TENANT_ID,
    slug: overrides.slug ?? "neogranadina",
    name: overrides.name ?? "Neogranadina",
    kind: overrides.kind ?? "tenant",
    descriptiveStandard: overrides.descriptiveStandard ?? "isadg",
    status: overrides.status ?? "active",
    workSystemEnabled: overrides.workSystemEnabled ?? true,
    volunteersEnabled: overrides.volunteersEnabled ?? false,
    vocabularyHubEnabled: overrides.vocabularyHubEnabled ?? true,
    publishPipelineEnabled: overrides.publishPipelineEnabled ?? true,
    multiRepositoryEnabled: overrides.multiRepositoryEnabled ?? true,
    authoritiesEnabled: overrides.authoritiesEnabled ?? true,
    // imports (migration 0061) defaults OFF platform-wide; tests that
    // exercise the import surface flip it on explicitly.
    importsEnabled: overrides.importsEnabled ?? false,
    // media pipeline (migration 0081) defaults OFF, as imports does.
    mediaPipelineEnabled: overrides.mediaPipelineEnabled ?? false,
    // digitization (migration 0098) defaults OFF, as imports does.
    digitizationEnabled: overrides.digitizationEnabled ?? false,
    quotaStorageBytes: overrides.quotaStorageBytes ?? null,
    disabledAt: overrides.disabledAt ?? null,
    // No default interface language (migration 0113); a test of the
    // workspace default sets it.
    defaultLocale: overrides.defaultLocale ?? null,
    federationId: overrides.federationId ?? NEOGRANADINA_FEDERATION_ID,
    // Authority code prefixes (migration 0068) default to NULL, as they
    // do on the seeded Neogranadina TENANT row: Neogranadina's pair
    // lives on its federation, because its authority space is shared.
    // A fixture standing in for a tenant that mints its own records
    // sets them explicitly.
    entityCodePrefix: overrides.entityCodePrefix ?? null,
    placeCodePrefix: overrides.placeCodePrefix ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    // Manifest settings (migration 0090) default to NULL, as on every
    // row the migration found.
    publicSiteUrl: overrides.publicSiteUrl ?? null,
    publicSiteName: overrides.publicSiteName ?? null,
    providerName: overrides.providerName ?? null,
    providerUrl: overrides.providerUrl ?? null,
    metsBaseUrl: overrides.metsBaseUrl ?? null,
  };
}

// @version v0.12.0
