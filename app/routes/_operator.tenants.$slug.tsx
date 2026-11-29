/**
 * Operator — Tenant Detail
 *
 * This page renders GET `/operator/tenants/:slug` — the tenant
 * overview, the capabilities edit form, the manifest settings form,
 * the default interface language, the role-picker for
 * login-as, and the
 * danger-zone (soft-disable / re-enable). The platform tenant detail
 * page hides every editable surface; only the overview is shown — the
 * operator never impersonates INTO themselves and soft-disabling the
 * platform tenant would lock the operator out.
 *
 * POST is a multi-intent action handler that switches over `intent`:
 *
 *   - `set_capability` — diff submitted vs current capabilities; if
 *     non-empty, write a `set_capability` audit row carrying the change
 *     list in `details.changes`. No-ops (no flips) skip the audit
 *     write entirely so an idempotent submission produces no DB churn.
 *     The media pipeline cannot be turned on for a tenant whose storage
 *     destination is incomplete (its federation's destination columns,
 *     or the Worker secrets their prefix names): the form answers with a field error that says the
 *     destination is not set up, and shows none of its values. Turning
 *     it off, or leaving it on, is never refused.
 *   - `set_manifest_fields` — saves the tenant's manifest settings
 *     (public site URL and name, provider name and URL, METS base
 *     URL). The URLs must be http or https; trailing slashes are
 *     stripped from the site and METS URLs; an empty field clears its
 *     column. A change writes a `set_capability` audit row whose
 *     details carry `settingsChanged='manifest_fields'` and the
 *     before and after of each changed field; no change writes
 *     nothing. A change of the METS base URL moves, in the same batch,
 *     the version of every description of the tenant, each of which
 *     publishes its METS address under that base. The save writes only
 *     while the manifest fields are as the action read them; one that
 *     another save landed before writes nothing, audits nothing, and
 *     answers `conflict`.
 *   - `set_default_locale` — sets the language the workspace's pages
 *     are shown in to a visitor who has not chosen one: `en`, `es`, or
 *     an empty value for no default, where the browser's language
 *     decides. Any other value is refused with a field error. A change
 *     writes a `set_capability` audit row whose details carry
 *     `settingsChanged='default_locale'` with `from` and `to`; no
 *     change writes nothing. The rule, its write and its audit row are
 *     `setDefaultLocale` (`default-locale.server.ts`), which the
 *     workspace's own Users page also calls, so this arm holds no
 *     `withAuditLog` of its own.
 *   - `soft_disable`   — confirmSlug must equal the URL slug (a
 *     simple anti-misclick guard); writes `disabled_at = now` + a
 *     `soft_disable_tenant` audit row. The platform tenant rejects
 *     this with 400 — operator does not lock themselves out.
 *   - `re_enable`      — clears `disabled_at`. The audit row uses the
 *     `set_capability` action (deliberate repurposing: avoid amending
 *     the audit_log enum invariant) and carries
 *     `details.capabilityChanged='re_enable_tenant'` so audit-UI
 *     consumers can distinguish re-enable from a real capability flip.
 *
 * Each `case` arm wraps its DB writes in `withAuditLog` exactly once,
 * or hands them to a helper that does (`set_default_locale`) — the
 * audit-coverage CI keystone allows at most one wrapper per arm.
 * Splitting the work across multiple batches would defeat atomicity; a
 * single batch with its audit row is the only allowed shape.
 *
 * While the tenant's stored scanner keys are erased (after a Captua
 * unit was revoked as compromised, or its keys were erased on their
 * own), the page shows when they were erased and the names of the two
 * B2 keys an operator must revoke in Backblaze B2, which Fisqua does
 * not do. The loader reads the keys through `loadStoredKeys`, which
 * never reads the sealed text, and names them with `applianceKeyNames`
 * for the environment `CAPTURE_PAIRING_ENVIRONMENT` names. Nothing is
 * shown while the keys are usable or none were stored.
 *
 * The role-picker form's POST target is
 * `/operator/tenants/:slug/login-as`.
 *
 * @version v0.10.0
 */

import { Form, useLoaderData, useActionData } from "react-router";
import { drizzle } from "drizzle-orm/d1";
import { and, eq, sql } from "drizzle-orm";
import { useTranslation } from "react-i18next";
import { descriptions, tenants } from "../db/schema";
import { PLATFORM_TENANT_ID } from "../lib/tenant";
import { withAuditLog } from "../lib/audit.server";
import { nextVersionSql } from "../lib/record-version.server";
import {
  SetCapabilitySchema,
  SoftDisableSchema,
  diffCapabilities,
  normalizeCapabilities,
} from "../lib/operator-actions.server";
import {
  readManifestFields,
  TENANT_MANIFEST_FIELDS,
} from "../lib/validation/manifest-fields";
import { setDefaultLocale } from "../lib/default-locale.server";
import { isTenantDestinationComplete } from "../lib/pipeline/tenant-destination.server";
import { applianceKeyNames, loadStoredKeys } from "../lib/capture/scanner-keys.server";
import { pairingEnvironment } from "../lib/capture/appliance-key-names";
import { userContext } from "../context";
import { useFormatters } from "../lib/use-formatters";
import type { Route } from "./+types/_operator.tenants.$slug";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.tenant?.name,
    heading("operator:tenants_list.page_title"),
  );
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const env = (context as any).cloudflare.env;
  const db = drizzle(env.DB);
  // Cross-tenant read by design — operator surface; no `where(tenantId, ...)`
  // predicate needed (the cross-tenant keystone deliberately scopes
  // out _operator.* routes).
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.slug, params.slug))
    .limit(1)
    .all();
  if (!tenant) {
    throw new Response(null, { status: 404 });
  }

  // Management flags — the platform tenant gets every editable surface
  // suppressed (operators do not lock themselves out). canDisable is
  // suppressed for both the platform tenant AND any tenant already
  // disabled (the latter shows the re-enable form via canReEnable
  // instead).
  const isPlatform = tenant.kind === "platform";
  const isDisabled = tenant.disabledAt !== null;
  return {
    tenant,
    canEdit: !isPlatform,
    canImpersonate: !isPlatform && !isDisabled,
    canDisable: !isPlatform && !isDisabled,
    canReEnable: !isPlatform && isDisabled,
    erasedScannerKeys: await erasedScannerKeys(db, tenant, env.CAPTURE_PAIRING_ENVIRONMENT),
  };
}

/**
 * While the tenant's stored scanner keys are erased, when they were
 * erased and the names of the two B2 keys to revoke; null while they are
 * usable or none were stored. Read without the sealed text.
 */
async function erasedScannerKeys(
  db: ReturnType<typeof drizzle>,
  tenant: { id: string; slug: string },
  environment: string | undefined,
): Promise<{ erasedAt: number; writeKeyName: string; readKeyName: string } | null> {
  const keys = await loadStoredKeys(db, tenant.id);
  if (!keys || keys.usable || keys.erasedAt === null) return null;
  const names = applianceKeyNames(tenant.slug, keys.applianceId, pairingEnvironment(environment));
  return { erasedAt: keys.erasedAt, writeKeyName: names.write, readKeyName: names.read };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const env = (context as any).cloudflare.env;
  const db = drizzle(env.DB);
  const user = context.get(userContext);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.slug, params.slug))
    .limit(1)
    .all();
  if (!tenant) {
    throw new Response(null, { status: 404 });
  }

  // Defence-in-depth: the platform tenant cannot be the target of any
  // multi-intent write. The component-side suppression (canEdit /
  // canDisable / canImpersonate all false on platform) is the primary
  // gate; this guard catches a hostile direct-POST that bypasses the
  // UI affordances.
  if (tenant.kind === "platform") {
    return Response.json({ error: "platform_tenant" }, { status: 400 });
  }

  switch (intent) {
    case "set_capability": {
      const parsedForm = SetCapabilitySchema.safeParse(
        Object.fromEntries(formData),
      );
      if (!parsedForm.success) {
        return { fieldErrors: parsedForm.error.flatten().fieldErrors };
      }
      // Volunteers need the work system: turning the work system off
      // turns volunteers off with it, in the row and in the audit.
      const parsed = { data: normalizeCapabilities(parsedForm.data) };
      // The pipeline writes to the federation's storage, under the
      // tenant's slug, so it cannot be turned on before that storage is
      // set up.
      if (
        parsed.data.mediaPipelineEnabled &&
        !(tenant.mediaPipelineEnabled as unknown as boolean) &&
        !(await isTenantDestinationComplete(db, tenant, env))
      ) {
        return { fieldErrors: { mediaPipelineEnabled: ["destination_unset"] } };
      }
      const changes = diffCapabilities(
        {
          workSystemEnabled: tenant.workSystemEnabled as unknown as boolean,
          volunteersEnabled: tenant.volunteersEnabled as unknown as boolean,
          vocabularyHubEnabled: tenant.vocabularyHubEnabled as unknown as boolean,
          publishPipelineEnabled: tenant.publishPipelineEnabled as unknown as boolean,
          multiRepositoryEnabled: tenant.multiRepositoryEnabled as unknown as boolean,
          authoritiesEnabled: tenant.authoritiesEnabled as unknown as boolean,
          importsEnabled: tenant.importsEnabled as unknown as boolean,
          mediaPipelineEnabled: tenant.mediaPipelineEnabled as unknown as boolean,
          digitizationEnabled: tenant.digitizationEnabled as unknown as boolean,
        },
        {
          workSystemEnabled: parsed.data.workSystemEnabled,
          volunteersEnabled: parsed.data.volunteersEnabled,
          vocabularyHubEnabled: parsed.data.vocabularyHubEnabled,
          publishPipelineEnabled: parsed.data.publishPipelineEnabled,
          multiRepositoryEnabled: parsed.data.multiRepositoryEnabled,
          authoritiesEnabled: parsed.data.authoritiesEnabled,
          importsEnabled: parsed.data.importsEnabled,
          mediaPipelineEnabled: parsed.data.mediaPipelineEnabled,
          digitizationEnabled: parsed.data.digitizationEnabled,
        },
      );
      if (changes.length === 0) {
        // Idempotent submission — no audit row, no DB churn. The
        // "Audit failure rolls back work" rule only applies when
        // there IS work; an empty diff is no work. The keystone
        // scanner allows zero wrappers per case arm because `case`
        // arms may legitimately no-op.
        return { saved: true, noop: true };
      }
      const now = Date.now();
      await withAuditLog(
        db,
        {
          action: "set_capability",
          actorUserId: user.id,
          actorUserIdText: user.email,
          actorTenantId: PLATFORM_TENANT_ID,
          targetTenantId: tenant.id,
          targetObjectKind: "tenant",
          targetObjectId: tenant.id,
          details: { slug: tenant.slug, changes },
          now,
        },
        async (txDb) => {
          const update = txDb
            .update(tenants)
            .set({
              workSystemEnabled: parsed.data.workSystemEnabled,
              volunteersEnabled: parsed.data.volunteersEnabled,
              vocabularyHubEnabled: parsed.data.vocabularyHubEnabled,
              publishPipelineEnabled: parsed.data.publishPipelineEnabled,
              multiRepositoryEnabled: parsed.data.multiRepositoryEnabled,
              authoritiesEnabled: parsed.data.authoritiesEnabled,
              importsEnabled: parsed.data.importsEnabled,
              mediaPipelineEnabled: parsed.data.mediaPipelineEnabled,
              digitizationEnabled: parsed.data.digitizationEnabled,
              updatedAt: now,
            })
            .where(eq(tenants.id, tenant.id));
          return {
            workStatements: [update],
            result: { saved: true, changes },
          };
        },
      );
      return { saved: true, noop: false };
    }

    case "set_manifest_fields": {
      // The public site, provider and METS location a pipeline manifest
      // names. The three URLs must be http or https; an empty field
      // clears its column. Audited as `set_capability`, as re-enable is,
      // with `details.settingsChanged` naming what changed.
      const read = readManifestFields(formData, TENANT_MANIFEST_FIELDS);
      if (!read.ok) {
        return { fieldErrors: read.errors };
      }
      const changes = TENANT_MANIFEST_FIELDS.filter(
        (field) => (tenant[field] ?? null) !== read.values[field],
      ).map((field) => ({ field, from: tenant[field] ?? null, to: read.values[field] }));
      if (changes.length === 0) {
        return { manifestSaved: true, noop: true };
      }
      const now = Date.now();
      // The save holds only while the tenant's manifest fields are as the
      // action read them. The batch opens with a guard that fails it whole
      // (`json()` of text that is not JSON raises) when another save
      // landed in between, so a stale form never writes back an old METS
      // base URL; this save then answers with the conflict.
      const asRead = and(
        eq(tenants.id, tenant.id),
        ...TENANT_MANIFEST_FIELDS.map((field) => sql`${tenants[field]} IS ${tenant[field] ?? null}`),
      );
      const manifestAsRead = db
        .select({
          asRead: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM ${tenants} WHERE ${asRead}) THEN 1 ELSE json('the tenant changed since it was read') END`,
        })
        .from(sql`(SELECT 1)`);
      try {
        await withAuditLog(
          db,
          {
            action: "set_capability",
            actorUserId: user.id,
            actorUserIdText: user.email,
            actorTenantId: PLATFORM_TENANT_ID,
            targetTenantId: tenant.id,
            targetObjectKind: "tenant",
            targetObjectId: tenant.id,
            details: { slug: tenant.slug, settingsChanged: "manifest_fields", changes },
            now,
          },
          async (txDb) => {
            const update = txDb
              .update(tenants)
              .set({ ...read.values, updatedAt: now })
              .where(asRead);
            // Every description of the tenant publishes its METS address
            // under the METS base URL, so a change of it moves all their
            // versions in the same batch.
            const metsChanged = changes.some((c) => c.field === "metsBaseUrl");
            const descriptionsFollow = txDb
              .update(descriptions)
              .set({ updatedAt: nextVersionSql(descriptions.updatedAt, now) })
              .where(eq(descriptions.tenantId, tenant.id));
            return {
              workStatements: metsChanged
                ? [manifestAsRead, update, descriptionsFollow]
                : [manifestAsRead, update],
              result: { manifestSaved: true, changes },
            };
          },
        );
      } catch (err) {
        const [current] = await db.select().from(tenants).where(eq(tenants.id, tenant.id)).all();
        const unchanged =
          current !== undefined &&
          TENANT_MANIFEST_FIELDS.every((field) => (current[field] ?? null) === (tenant[field] ?? null));
        if (unchanged) throw err;
        return { error: "conflict" };
      }
      return { manifestSaved: true, noop: false };
    }

    case "set_default_locale": {
      // The workspace's default interface language, read by the i18next
      // middleware after `?lang=` and the `lang` cookie. The workspace's
      // own Users page sets it through the same rule, which validates,
      // writes and audits it (`setDefaultLocale`).
      return setDefaultLocale(db, tenant, formData.get("defaultLocale"), {
        userId: user.id,
        email: user.email,
        tenantId: PLATFORM_TENANT_ID,
      });
    }

    case "soft_disable": {
      const parsed = SoftDisableSchema.safeParse(
        Object.fromEntries(formData),
      );
      if (!parsed.success || parsed.data.confirmSlug !== tenant.slug) {
        return {
          fieldErrors: { confirmSlug: ["confirm_slug_mismatch"] },
        };
      }
      const now = Date.now();
      await withAuditLog(
        db,
        {
          action: "soft_disable_tenant",
          actorUserId: user.id,
          actorUserIdText: user.email,
          actorTenantId: PLATFORM_TENANT_ID,
          targetTenantId: tenant.id,
          targetObjectKind: "tenant",
          targetObjectId: tenant.id,
          details: { slug: tenant.slug, action: "disable" },
          now,
        },
        async (txDb) => {
          const update = txDb
            .update(tenants)
            .set({ disabledAt: now, updatedAt: now })
            .where(eq(tenants.id, tenant.id));
          return {
            workStatements: [update],
            result: { disabled: true },
          };
        },
      );
      return { disabled: true };
    }

    case "re_enable": {
      // The re-enable transition is audited as `set_capability`
      // rather than introducing a new `re_enable_tenant` enum value
      // (which would amend the audit_log.action CHECK invariant).
      // The details payload carries
      // `capabilityChanged='re_enable_tenant'` so audit-UI consumers
      // can distinguish re-enable from a real capability flip.
      const now = Date.now();
      await withAuditLog(
        db,
        {
          action: "set_capability",
          actorUserId: user.id,
          actorUserIdText: user.email,
          actorTenantId: PLATFORM_TENANT_ID,
          targetTenantId: tenant.id,
          targetObjectKind: "tenant",
          targetObjectId: tenant.id,
          details: {
            slug: tenant.slug,
            capabilityChanged: "re_enable_tenant",
            from: "disabled",
            to: "active",
          },
          now,
        },
        async (txDb) => {
          const update = txDb
            .update(tenants)
            .set({ disabledAt: null, updatedAt: now })
            .where(eq(tenants.id, tenant.id));
          return {
            workStatements: [update],
            result: { reenabled: true },
          };
        },
      );
      return { reenabled: true };
    }

    default:
      return Response.json({ error: "unknown_intent" }, { status: 400 });
  }
}

const ROLE_FLAGS = [
  "isAdmin",
  "isSuperAdmin",
  "isCollabAdmin",
  "isArchiveUser",
  "isUserManager",
  "isCataloguer",
] as const;

const MANIFEST_FIELD_INPUTS = [
  { name: "publicSiteUrl", labelKey: "tenant_detail.manifest_form.public_site_url" },
  { name: "publicSiteName", labelKey: "tenant_detail.manifest_form.public_site_name" },
  { name: "providerName", labelKey: "tenant_detail.manifest_form.provider_name" },
  { name: "providerUrl", labelKey: "tenant_detail.manifest_form.provider_url" },
  { name: "metsBaseUrl", labelKey: "tenant_detail.manifest_form.mets_base_url" },
] as const;

interface ActionData {
  saved?: boolean;
  manifestSaved?: boolean;
  localeSaved?: boolean;
  noop?: boolean;
  disabled?: boolean;
  reenabled?: boolean;
  error?: string;
  fieldErrors?: Record<string, string[] | undefined>;
}

export default function TenantDetailPage() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData() as ActionData | undefined;
  const { t } = useTranslation("operator");
  const { formatDateTime } = useFormatters();
  const { tenant, canEdit, canImpersonate, canDisable, canReEnable, erasedScannerKeys } = data;

  return (
    <section className="max-w-3xl space-y-8">
      <header>
        <h1 className="font-display text-2xl font-semibold text-stone-900">
          {t("tenant_detail.page_title", { name: tenant.name })}
        </h1>
      </header>

      {/* Overview — visible for every tenant, including platform. */}
      <section className="space-y-2">
        <h2 className="font-display text-lg font-semibold text-stone-800">
          {t("tenant_detail.sections.overview")}
        </h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 font-sans text-sm">
          <dt className="text-stone-500">{t("tenant_detail.overview.slug")}</dt>
          <dd className="font-mono text-stone-900">{tenant.slug}</dd>
          <dt className="text-stone-500">{t("tenant_detail.overview.kind")}</dt>
          <dd className="text-stone-900">{tenant.kind}</dd>
          <dt className="text-stone-500">
            {t("tenant_detail.overview.descriptive_standard")}
          </dt>
          <dd className="text-stone-900">{tenant.descriptiveStandard ?? "—"}</dd>
          <dt className="text-stone-500">
            {t("tenant_detail.overview.created_at")}
          </dt>
          <dd className="text-stone-900">
            {formatDateTime(tenant.createdAt)}
          </dd>
          {tenant.disabledAt !== null ? (
            <>
              <dt className="text-stone-500">
                {t("tenant_detail.overview.disabled_at")}
              </dt>
              <dd className="text-rust">
                {formatDateTime(tenant.disabledAt)}
              </dd>
            </>
          ) : null}
        </dl>
      </section>

      {erasedScannerKeys ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-rust">
            {t("tenant_detail.sections.scanner_keys_erased")}
          </h2>
          <p className="font-sans text-sm text-stone-700">
            {t("tenant_detail.scanner_keys_erased.erased_at", {
              date: formatDateTime(erasedScannerKeys.erasedAt),
            })}
          </p>
          <p className="font-sans text-sm text-stone-700">
            {t("tenant_detail.scanner_keys_erased.revoke")}
          </p>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 font-sans text-sm">
            <dt className="text-stone-500">{t("tenant_detail.scanner_keys_erased.write_key")}</dt>
            <dd className="font-mono text-stone-900">{erasedScannerKeys.writeKeyName}</dd>
            <dt className="text-stone-500">{t("tenant_detail.scanner_keys_erased.read_key")}</dt>
            <dd className="font-mono text-stone-900">{erasedScannerKeys.readKeyName}</dd>
          </dl>
          <p className="font-sans text-xs text-stone-500">
            {t("tenant_detail.scanner_keys_erased.pairing")}
          </p>
        </section>
      ) : null}

      {canEdit ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-stone-800">
            {t("tenant_detail.sections.capabilities")}
          </h2>
          <Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="set_capability" />
            <div className="grid grid-cols-2 gap-2 font-sans text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="workSystemEnabled"
                  value="true"
                  defaultChecked={
                    tenant.workSystemEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.work_system")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="volunteersEnabled"
                  value="true"
                  defaultChecked={
                    tenant.volunteersEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.volunteers")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="vocabularyHubEnabled"
                  value="true"
                  defaultChecked={
                    tenant.vocabularyHubEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.vocabulary_hub")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="publishPipelineEnabled"
                  value="true"
                  defaultChecked={
                    tenant.publishPipelineEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.publish_pipeline")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="multiRepositoryEnabled"
                  value="true"
                  defaultChecked={
                    tenant.multiRepositoryEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.multi_repository")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="authoritiesEnabled"
                  value="true"
                  defaultChecked={
                    tenant.authoritiesEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.authorities")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="importsEnabled"
                  value="true"
                  defaultChecked={
                    tenant.importsEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.imports")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="mediaPipelineEnabled"
                  value="true"
                  defaultChecked={
                    tenant.mediaPipelineEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.media_pipeline")}</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="digitizationEnabled"
                  value="true"
                  defaultChecked={
                    tenant.digitizationEnabled as unknown as boolean
                  }
                />
                <span>{t("tenants_list.capabilities.digitization")}</span>
              </label>
            </div>
            {actionData?.fieldErrors?.mediaPipelineEnabled?.[0] === "destination_unset" ? (
              <p className="font-sans text-xs text-rust">
                {t("tenant_detail.capabilities_form.destination_unset")}
              </p>
            ) : null}
            <button
              type="submit"
              className="rounded bg-verdigris px-4 py-2 font-sans text-sm font-medium text-white hover:bg-verdigris/90"
            >
              {t("tenant_detail.capabilities_form.submit")}
            </button>
            {actionData?.saved ? (
              <p className="font-sans text-sm text-verdigris">
                {t("tenant_detail.capabilities_form.success")}
              </p>
            ) : null}
          </Form>
        </section>
      ) : null}

      {canEdit ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-stone-800">
            {t("tenant_detail.sections.manifests")}
          </h2>
          <Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="set_manifest_fields" />
            {MANIFEST_FIELD_INPUTS.map(({ name, labelKey }) => (
              <div key={name}>
                <label
                  htmlFor={name}
                  className="block font-sans text-sm font-medium text-indigo"
                >
                  {t(labelKey)}
                </label>
                <input
                  id={name}
                  name={name}
                  type="text"
                  defaultValue={tenant[name] ?? ""}
                  className="mt-1 block h-10 w-full rounded border border-stone-300 px-3 font-sans text-sm shadow-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
                {actionData?.fieldErrors?.[name]?.[0] ? (
                  <p className="mt-1 font-sans text-xs text-rust">
                    {actionData.fieldErrors[name]?.[0]}
                  </p>
                ) : null}
              </div>
            ))}
            <button
              type="submit"
              className="rounded bg-verdigris px-4 py-2 font-sans text-sm font-medium text-white hover:bg-verdigris/90"
            >
              {t("tenant_detail.manifest_form.submit")}
            </button>
            {actionData?.manifestSaved ? (
              <p className="font-sans text-sm text-verdigris">
                {t("tenant_detail.manifest_form.success")}
              </p>
            ) : null}
          </Form>
        </section>
      ) : null}

      {canEdit ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-stone-800">
            {t("tenant_detail.sections.default_locale")}
          </h2>
          <Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="set_default_locale" />
            <div>
              <label
                htmlFor="defaultLocale"
                className="block font-sans text-sm font-medium text-indigo"
              >
                {t("tenant_detail.default_locale_form.label")}
              </label>
              <select
                id="defaultLocale"
                name="defaultLocale"
                defaultValue={tenant.defaultLocale ?? ""}
                className="mt-1 block h-10 w-full rounded border border-stone-300 px-3 font-sans text-sm shadow-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
              >
                <option value="">{t("tenant_detail.default_locale_form.browser")}</option>
                <option value="es">{t("tenant_detail.default_locale_form.es")}</option>
                <option value="en">{t("tenant_detail.default_locale_form.en")}</option>
              </select>
              <p className="mt-1 font-sans text-xs text-stone-500">
                {t("tenant_detail.default_locale_form.help")}
              </p>
            </div>
            <button
              type="submit"
              className="rounded bg-verdigris px-4 py-2 font-sans text-sm font-medium text-white hover:bg-verdigris/90"
            >
              {t("tenant_detail.default_locale_form.submit")}
            </button>
            {actionData?.localeSaved ? (
              <p className="font-sans text-sm text-verdigris">
                {t("tenant_detail.default_locale_form.success")}
              </p>
            ) : null}
          </Form>
        </section>
      ) : null}

      {canImpersonate ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-stone-800">
            {t("tenant_detail.sections.impersonate")}
          </h2>
          {/*
            Role-picker for the login-as flow. The form POSTs to
            `/operator/tenants/:slug/login-as`.
          */}
          <Form
            method="post"
            action={`/operator/tenants/${tenant.slug}/login-as`}
            className="space-y-3"
          >
            <fieldset>
              <legend className="block font-sans text-sm font-medium text-indigo">
                {t("tenant_detail.impersonate_form.role_legend")}
              </legend>
              <div className="mt-2 grid grid-cols-2 gap-2 font-sans text-sm">
                {ROLE_FLAGS.map((role) => (
                  <label key={role} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="target_role"
                      value={role}
                      required
                    />
                    <span className="font-mono">{role}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div>
              <label
                htmlFor="reason"
                className="block font-sans text-sm font-medium text-indigo"
              >
                {t("tenant_detail.impersonate_form.reason_label")}
              </label>
              <textarea
                id="reason"
                name="reason"
                rows={2}
                className="mt-1 block w-full rounded border border-stone-300 px-3 py-2 font-sans text-sm shadow-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
              />
              <p className="mt-1 font-sans text-xs text-stone-500">
                {t("tenant_detail.impersonate_form.reason_help")}
              </p>
            </div>
            <button
              type="submit"
              className="rounded bg-indigo px-4 py-2 font-sans text-sm font-medium text-white hover:bg-indigo/90"
            >
              {t("tenant_detail.impersonate_form.submit", { role: "..." })}
            </button>
          </Form>
        </section>
      ) : null}

      {canDisable ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-rust">
            {t("tenant_detail.sections.danger_zone")}
          </h2>
          <p className="font-sans text-sm text-stone-700">
            {t("tenant_detail.soft_disable.help")}
          </p>
          <Form method="post" className="space-y-2">
            <input type="hidden" name="intent" value="soft_disable" />
            <label
              htmlFor="confirmSlug"
              className="block font-sans text-sm font-medium text-stone-700"
            >
              {t("tenant_detail.soft_disable.confirm_disable", {
                slug: tenant.slug,
              })}
            </label>
            <input
              id="confirmSlug"
              name="confirmSlug"
              type="text"
              required
              className="block h-10 w-full rounded border border-stone-300 px-3 font-mono text-sm shadow-sm focus:border-rust focus:outline-none focus:ring-1 focus:ring-rust"
            />
            <button
              type="submit"
              className="rounded bg-rust px-4 py-2 font-sans text-sm font-medium text-white hover:bg-rust/90"
            >
              {t("tenant_detail.soft_disable.submit")}
            </button>
          </Form>
        </section>
      ) : null}

      {canReEnable ? (
        <section className="space-y-2">
          <h2 className="font-display text-lg font-semibold text-verdigris">
            {t("tenant_detail.sections.danger_zone")}
          </h2>
          <Form method="post">
            <input type="hidden" name="intent" value="re_enable" />
            <button
              type="submit"
              className="rounded bg-verdigris px-4 py-2 font-sans text-sm font-medium text-white hover:bg-verdigris/90"
            >
              {t("tenant_detail.soft_disable.reenable")}
            </button>
          </Form>
        </section>
      ) : null}
    </section>
  );
}

// @version v0.10.0
