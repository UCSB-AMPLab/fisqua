/**
 * Imports Admin — stewardship run detail + revert action
 *
 * This page reads one run (imports spec §5; stewardship record spec §§4-5):
 * the required message and optional justification, the author, the pinned
 * profile + version, the counts by kind, the Workflow progress/steps, an
 * error message if the run failed, download links to the run's artefacts,
 * the two-way revert linkage (this run's target and/or the revert that
 * reverted it), and — for a revertable run — the gated revert action.
 *
 * The revert action (spec §4) requires its OWN message; it mints a
 * kind='revert' run pointing at this one and stamps this run's
 * `reverted_by_run_id` ATOMICALLY (the double-submit mutex, mirroring the
 * commit mint), then launches the Cloudflare Workflow under a
 * target-derived deterministic instance id. It refuses a target that is
 * not complete, already reverted, or has no message. Reverting a revert is
 * allowed — it re-applies the original.
 *
 * A `bulk` run, which applies an approved name form to the records, and
 * the revert of one, have the same page: the counts of what was changed
 * and left out, the fields left out or kept, by their records' codes and
 * with the reason, and a link to the query. They belong to the area of
 * that query, not to imports: whoever works in it opens the page and its
 * administrators revert the run, or the federation's stewards when it
 * changed records the federation shares. A run that ended in error after
 * it changed something is reverted like a completed one. One whose
 * Workflow was not started or stopped, and the revert of an import that
 * was not started or stopped before it changed a record, can be discarded here
 * (`../lib/import/ruling-runs.server.ts`).
 *
 * For every other run the loader and action both gate on the imports
 * area + the `imports` capability. Both read the run tenant-scoped through `getRun` (a
 * first-class `tenant_id` filter), so a cross-tenant run id 404s.
 *
 * @version v0.12.0
 */

import { useEffect, useState } from "react";
import { Form, Link, redirect, useActionData, useNavigation, useRevalidator } from "react-router";
import { useTranslation } from "react-i18next";
import { isPendingIntent, BusySpinner } from "../components/imports/busy-submit";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { useFormatters } from "../lib/use-formatters";
import { DocsHelpLink } from "../components/help/docs-help-link";
import type { Route } from "./+types/_auth.admin.imports.runs.$runId";
import { pageMeta, heading } from "../lib/page-title";

/** One recorded readiness-check acceptance, as snapshotted on the run. */
interface AcceptedFinding {
  classKeys?: string[];
  level?: string;
  fields?: string[];
  count?: number;
  cascadeCount?: number;
}

/** Import-shaped counts (created/updated/…); a subset of fields is present. */
interface ImportCounts {
  created: number;
  updated: number;
  unchanged?: number;
  skipped: number;
  rejected: number;
  /** Created rows whose computed pathCache exceeded the cap (cap-and-warn). */
  pathCacheCapped?: number;
}

/** Revert-shaped counts (spec §4). */
interface RevertCounts {
  skippedGone?: number;
  skippedShared?: number;
  skippedNoRoom?: number;
  /** Fields that had their earlier text before the revert reached them. */
  alreadyEarlier?: number;
  deleted: number;
  restored: number;
  reinserted: number;
  skippedEdited: number;
  skippedForeignChildren: number;
  skippedOpenThread?: number;
  skippedOpenQuery?: number;
  skippedPreservationObject?: number;
  skippedConflict: number;
}

/** The fields a run left out or kept, for a run that applied a ruling or reverted one. */
interface LeftField {
  recordType: string;
  referenceCode: string | null;
  entityCode?: string | null;
  labelKey: string;
  reason: string;
}

/** At most this many of them are listed; the report has them all. */
const LISTED = 100;

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("imports:runs.heading"),
    heading("imports:title"),
  );
}

export async function loader({ context, params }: Route.LoaderArgs) {
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { getRun } = await import("~/lib/import/runs.server");

  const { changedNothing, isForStewards, isStalled, isUnstarted, mayOpenRun, mayRevertRun, runArea } = await import("~/lib/import/ruling-runs.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);

  const db = drizzle(context.cloudflare.env.DB);
  const run = await getRun(db, tenant.id, params.runId);
  const area = runArea(run?.taskKind ?? null);
  if (!mayOpenRun(user, tenant, run?.taskKind ?? null)) {
    requireAreaWork(user, area);
    requireCapability(tenant, area === "authorities" ? "authorities" : "imports");
  }
  if (!run) throw new Response(null, { status: 404 });

  let counts: Record<string, number> | null = null;
  if (run.recordCounts) {
    try {
      counts = JSON.parse(run.recordCounts);
    } catch {
      counts = null;
    }
  }

  // A completed run of any kind that has not itself been reverted can be.
  // (Reverting a revert re-applies the original.) The imports page offers
  // it to whoever opens it and its action refuses those who only work
  // there; a ruling's run offers it to its area's administrators alone.
  // A ruling's run can also be reverted when it ended in error after it
  // changed something, and only by the stewards of the federation when it
  // changed records the federation shares.
  const { anchoredDescriptionsOfRun, isRevertable } = await import("~/lib/import/revert.server");
  const revertable = (run.taskId === null || mayRevertRun(user, tenant, run.taskKind)) && (await isRevertable(db, run));
  const stewardsOnly = revertable && run.taskId !== null && (await isForStewards(db, user, tenant, run.id));
  const canRevert = revertable && !stewardsOnly;
  const mayDiscard = mayRevertRun(user, tenant, run.taskKind);
  const stalled = mayDiscard && isStalled(run);
  // A stopped revert of an import that changed a record is not discarded: the page says what to do instead.
  const stalledPartly = stalled && run.taskId === null && !(await changedNothing(db, run.id));
  const discardable = !mayDiscard || stalledPartly ? null : isUnstarted(run) ? ("notStarted" as const) : stalled ? (run.taskId === null ? ("stalledRevert" as const) : ("stalled" as const)) : null;

  // Descriptions the run created that are volumes in cataloguing: a revert
  // would delete them, so it is refused, and the page says so first.
  const anchoredCodes = canRevert ? await anchoredDescriptionsOfRun(db, tenant.id, run.id) : [];

  // What a ruling's run left out, or its revert kept.
  let left: { total: number; rows: LeftField[] } | null = null;
  if (run.taskId !== null && run.reportArtifact) {
    const { getStagingStore } = await import("~/lib/import/staging.server");
    const { fieldLabelKey } = await import("~/lib/queries/targets.server");
    const bytes = await getStagingStore(context.cloudflare.env).getBytes(run.reportArtifact);
    if (bytes) {
      const report = JSON.parse(new TextDecoder().decode(bytes)) as { leftOut?: any[]; keptRecords?: any[] };
      const all = report.leftOut ?? report.keptRecords ?? [];
      left = {
        total: all.length,
        rows: all.slice(0, LISTED).map((x) => ({
          recordType: x.recordType,
          referenceCode: x.referenceCode,
          entityCode: x.entityCode ?? null,
          labelKey: fieldLabelKey({ recordType: x.recordType, field: x.field }),
          reason: x.reason,
        })),
      };
    }
  }

  return { run, counts, canRevert, stewardsOnly, discardable, stalledPartly, anchoredCodes, left, opensTask: tenant.workSystemEnabled };
}

export async function action({ context, params, request }: Route.ActionArgs) {
  const { requireArea, requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { getRun } = await import("~/lib/import/runs.server");

  const { discardRun, failRulingRun, isForStewards, mayOpenRun, rulingRunActive, runArea } = await import("~/lib/import/ruling-runs.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  const target = await getRun(db, tenant.id, params.runId);
  const area = runArea(target?.taskKind ?? null);
  if (!mayOpenRun(user, tenant, target?.taskKind ?? null)) {
    requireAreaWork(user, area);
    requireCapability(tenant, area === "authorities" ? "authorities" : "imports");
  }

  const formData = await request.formData();
  const intent = formData.get("intent");
  if (intent !== "revert" && intent !== "discard") {
    return { ok: false as const, error: "revertFailed" };
  }
  // Reverting an import removes the records it brought in, and reverting a
  // ruling's run changes many records at once: administration of the run's
  // area, which a staff grant does not have, though committing one is work.
  requireArea(user, area);

  if (intent === "discard") {
    if (!(await discardRun(db, tenant.id, params.runId))) return { ok: false as const, error: "discardFailed" };
    return redirect(`/admin/imports/runs/${params.runId}`);
  }

  // The target must be one of this tenant's runs that can be reverted
  // (`isRevertable`). This read is the friendly path; the atomic mutex against a double-submit
  // race lives in `mintRevertRun`.
  if (!target) throw new Response(null, { status: 404 });
  const { anchoredDescriptionsOfRun, isRevertable, mintRevertRun } = await import("~/lib/import/revert.server");
  if (!(await isRevertable(db, target))) {
    return { ok: false as const, error: target.status === "complete" || (target.taskId && target.revertedByRunId) ? "alreadyReverted" : "notComplete" };
  }

  if (target.taskId && (await rulingRunActive(db, target.taskId))) {
    return { ok: false as const, error: "rulingRunning" };
  }

  const message = String(formData.get("message") ?? "").trim();
  if (message === "") {
    return { ok: false as const, error: "messageRequired" };
  }
  const justificationRaw = String(formData.get("justification") ?? "").trim();
  const justification = justificationRaw === "" ? null : justificationRaw;

  const anchoredCodes = await anchoredDescriptionsOfRun(db, tenant.id, target.id);
  if (anchoredCodes.length > 0) {
    return { ok: false as const, error: "hasVolumes", codes: anchoredCodes };
  }
  // A ruling's run can have changed records the federation shares, which
  // only its stewards change back. Everything that can fail is read before
  // the revert is written.
  const { isFederationSteward } = await import("~/lib/federation.server");
  const steward = target.taskId ? await isFederationSteward(db, user, tenant) : undefined;
  if (target.taskId && !steward && (await isForStewards(db, user, tenant, target.id))) {
    return { ok: false as const, error: "stewardsOnly" };
  }
  const minted = await mintRevertRun(db, {
    tenantId: tenant.id,
    userId: user.id,
    message,
    justification,
    targetRunId: target.id,
  });
  // Null = the atomic mutex fired: another revert claimed this target
  // between our read and the mint. Nothing was minted; do NOT launch a
  // Workflow.
  if (!minted) {
    return { ok: false as const, error: "alreadyReverted" };
  }
  const { runId: revertRunId } = minted;

  // Launch the Workflow after the mint has landed (the commit pattern). The
  // instance id is the revert run's own: a target whose earlier revert was
  // refused and let it go can be reverted again, and Cloudflare keeps the
  // failed instance's id. The double-submit mutex is the mint. An error
  // here ends the revert run and lets the target go, unless a Workflow has
  // taken the run up: then only the answer was lost, and the Workflow goes on.
  context.cloudflare.ctx.waitUntil(
    env.IMPORT_REVERT.create({ id: `revert-${revertRunId}`, params: { runId: revertRunId, ...(steward === undefined ? {} : { steward }) } })
      .then(() => undefined)
      .catch(async (err: unknown) => {
        const { drizzle } = await import("drizzle-orm/d1");
        const d = drizzle(env.DB);
        const msg =
          err instanceof Error ? err.message : "failed to create import-revert workflow";
        await failRulingRun(d, revertRunId, `workflow create failed: ${msg}`);
      }),
  );

  return redirect(`/admin/imports/runs/${revertRunId}`);
}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <div className="rounded-lg border border-stone-200 px-4 py-3">
      <div className="font-mono text-2xl text-stone-700">{value}</div>
      <div className="text-xs uppercase tracking-wider text-stone-500">{label}</div>
    </div>
  );
}

export default function ImportRunDetailPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("imports");
  const { formatIsoDateTime } = useFormatters();
  const { run, counts, canRevert, stewardsOnly, discardable, stalledPartly, anchoredCodes, left, opensTask } = loaderData;
  const actionData = useActionData<typeof action>();
  const revalidator = useRevalidator();
  const navigation = useNavigation();
  const reverting = isPendingIntent(navigation.state, navigation.formData, "revert");
  const [confirmed, setConfirmed] = useState(false);

  const inFlight = run.status === "pending" || run.status === "running";
  useEffect(() => {
    if (!inFlight) return;
    const id = setInterval(() => revalidator.revalidate(), 3000);
    return () => clearInterval(id);
  }, [inFlight, revalidator]);

  const progressPct =
    run.totalSteps > 0 ? Math.min(100, Math.round((run.stepsCompleted / run.totalSteps) * 100)) : 0;

  const isRevert = run.kind === "revert";
  const isImport = run.kind === "import";
  const isBulk = run.kind === "bulk";
  const ofRuling = run.taskId !== null;
  const acceptedFindings: AcceptedFinding[] = (() => {
    if (!run.acceptedFindings) return [];
    try {
      const value = JSON.parse(run.acceptedFindings);
      return Array.isArray(value) ? (value as AcceptedFinding[]) : [];
    } catch {
      return [];
    }
  })();
  const levelLabel = (level: string) => {
    const key = `check.levels.${level}`;
    const label = t(key);
    return label === key ? level : label;
  };
  const fieldsLabel = (fields: string[]) =>
    fields
      .map((f) => {
        const key = `check.fieldNames.${f}`;
        const label = t(key);
        return label === key ? f : label;
      })
      .join(", ");
  const revertError = actionData && !actionData.ok ? actionData.error : undefined;
  const importCounts = isImport ? (counts as ImportCounts | null) : null;
  const revertCounts = isRevert ? (counts as unknown as RevertCounts | null) : null;
  // In-flight revert heartbeats write the adapter-shaped counts (no
  // revert-native fields), so every read must default — otherwise the
  // auto-refreshing detail renders NaN until finalize lands the real shape.
  const revertedTotal = revertCounts
    ? (revertCounts.deleted ?? 0) + (revertCounts.restored ?? 0) + (revertCounts.reinserted ?? 0)
    : 0;
  const keptTotal = revertCounts
    ? (revertCounts.skippedEdited ?? 0) +
      (revertCounts.skippedForeignChildren ?? 0) +
      (revertCounts.skippedOpenThread ?? 0) +
      (revertCounts.skippedOpenQuery ?? 0) +
      (revertCounts.skippedPreservationObject ?? 0) +
      (revertCounts.skippedConflict ?? 0) +
      (revertCounts.skippedGone ?? 0) +
      (revertCounts.skippedShared ?? 0) +
      (revertCounts.skippedNoRoom ?? 0)
    : 0;

  return (
    <div className="mx-auto max-w-4xl px-8 py-12">
      <nav aria-label={t("nav.breadcrumb")} className="mb-4 text-sm">
        <Link to="/admin/imports/runs" className="text-stone-500 hover:text-stone-700">
          {t("runDetail.back")}
        </Link>
      </nav>

      <div className="flex flex-wrap items-center gap-3">
        <h1 className="font-serif text-2xl font-semibold text-stone-700">{run.message}</h1>
        <span className="rounded bg-stone-100 px-2 py-0.5 font-mono text-xs text-stone-600">
          {t(`runs.status.${run.status}`)}
        </span>
        <span className="rounded bg-indigo-tint px-2 py-0.5 text-xs font-semibold text-indigo">
          {t(`runs.kind.${run.kind}`)}
        </span>
      </div>

      {run.justification && (
        <p className="mt-3 max-w-2xl text-sm text-stone-600">{run.justification}</p>
      )}

      {/* Two-way revert linkage (spec §2). */}
      {(run.revertsRun || run.revertedByRun) && (
        <div className="mt-4 space-y-1 text-sm">
          {run.revertsRun && (
            <p className="text-stone-600">
              {t("revert.revertsLabel")}{" "}
              <Link
                to={`/admin/imports/runs/${run.revertsRun.id}`}
                className="font-semibold text-indigo hover:underline"
              >
                {run.revertsRun.message}
              </Link>
            </p>
          )}
          {run.revertedByRun && (
            <p className="text-stone-600">
              {t("revert.revertedByLabel")}{" "}
              <Link
                to={`/admin/imports/runs/${run.revertedByRun.id}`}
                className="font-semibold text-indigo hover:underline"
              >
                {run.revertedByRun.message}
              </Link>
              {/* A non-complete revert stamped this target at mint (the
                  mutex), so without the status the target reads as fully
                  reverted while the revert may have failed partway. */}
              {run.revertedByRun.status !== "complete" && (
                <span className="ml-2 text-xs font-semibold uppercase tracking-wide text-amber-700">
                  {t(`runs.status.${run.revertedByRun.status}`)}
                </span>
              )}
            </p>
          )}
        </div>
      )}

      <dl className="mt-6 grid grid-cols-1 gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
        {isImport && (
          <div>
            <dt className="text-xs uppercase tracking-wider text-stone-400">{t("runDetail.profile")}</dt>
            <dd className="text-stone-700">
              {run.profileName ?? t("runDetail.profileDeleted")}
              {run.profileVersion != null && (
                <span className="ml-1 font-mono text-xs text-stone-400">
                  {t("profiles.version", { version: run.profileVersion })}
                </span>
              )}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-xs uppercase tracking-wider text-stone-400">{t("runDetail.created")}</dt>
          <dd className="font-mono text-xs text-stone-600">{formatIsoDateTime(run.createdAt)}</dd>
        </div>
        {run.taskId && opensTask && (
          <div>
            <dt className="text-xs uppercase tracking-wider text-stone-400">{t("runDetail.query")}</dt>
            <dd>
              <Link to={`/tareas/${run.taskId}`} className="font-semibold text-indigo hover:underline">
                {t("runDetail.openQuery")}
              </Link>
            </dd>
          </div>
        )}
      </dl>

      {inFlight && (
        <section className="mt-8" aria-live="polite">
          <div className="flex items-center justify-between text-sm text-stone-600">
            <span>{run.currentStep ? t("runDetail.step", { step: run.currentStep }) : t("runDetail.starting")}</span>
            <span className="font-mono text-xs">
              {run.stepsCompleted}/{run.totalSteps}
            </span>
          </div>
          <div
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-stone-100"
            role="progressbar"
            aria-label={t("runDetail.progressLabel")}
            aria-valuenow={progressPct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="h-full bg-indigo transition-all" style={{ width: `${progressPct}%` }} />
          </div>
        </section>
      )}

      {/* A run whose Workflow was not started, or stopped, holds the ruling or the import until someone discards it, or restarts it. */}
      {(discardable || stalledPartly || revertError === "discardFailed") && (
        <section className="mt-8 rounded-lg border border-stone-200 p-6">
          {revertError === "discardFailed" ? (
            <p role="alert" className="text-sm text-stone-700">{t("revert.errors.discardFailed")}</p>
          ) : (
            <p className="text-sm text-stone-700">{t(`runDetail.${discardable ?? "stalledPartly"}`)}</p>
          )}
          {discardable && (
            <Form method="post" className="mt-4">
              <input type="hidden" name="intent" value="discard" />
              <button type="submit" disabled={navigation.state !== "idle"} className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-50">
                {t("runDetail.discard")}
              </button>
            </Form>
          )}
        </section>
      )}

      {run.status === "error" && run.errorMessage && (
        <div role="alert" className="mt-8 rounded-md border border-madder bg-madder-tint px-4 py-3 text-sm text-madder-deep">
          {t("runDetail.errorHeading")}: {run.errorMessage}
        </div>
      )}

      {/* What applying a ruling changed. */}
      {isBulk && counts && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500">{t("runDetail.countsHeading")}</h2>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat value={counts.changed ?? 0} label={t("bulk.changed")} />
            <Stat value={counts.done ?? 0} label={t("bulk.done")} />
            <Stat value={counts.left ?? 0} label={t("bulk.left")} />
          </div>
        </section>
      )}

      {/* Import counts. */}
      {importCounts && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500">
            {t("runDetail.countsHeading")}
          </h2>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
            <Stat value={importCounts.created} label={t("report.creates")} />
            <Stat value={importCounts.updated} label={t("report.updates")} />
            <Stat value={importCounts.unchanged ?? 0} label={t("runs.unchanged")} />
            <Stat value={importCounts.skipped} label={t("report.skips")} />
            <Stat value={importCounts.rejected} label={t("report.rejects")} />
          </div>
          {/* The "warn" half of the pathCache cap-and-warn: shown only when
              a run actually capped something, never as a permanent zero. */}
          {(importCounts.pathCacheCapped ?? 0) > 0 && (
            <p className="mt-3 rounded-md border border-saffron bg-saffron-tint px-4 py-3 text-sm text-saffron-deep">
              {t("runDetail.pathCapped", { capped: importCounts.pathCacheCapped })}
            </p>
          )}
        </section>
      )}

      {/* Accepted incompleteness (design §3.5): which required-field gaps the
          operator knowingly imported, per class with counts. */}
      {isImport && acceptedFindings.length > 0 && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500">
            {t("runDetail.acceptedHeading")}
          </h2>
          <p className="mt-1 text-sm text-stone-500">{t("runDetail.acceptedIntro")}</p>
          <ul className="mt-3 space-y-2">
            {acceptedFindings.map((a, i) => (
              <li
                key={(a.classKeys ?? []).join(",") || i}
                className="rounded-lg border border-sage-tint bg-sage-wash px-4 py-3 text-sm text-sage-deep"
              >
                {t("runDetail.acceptedItem", {
                  count: a.count ?? 0,
                  level: levelLabel(a.level ?? "item"),
                  fields: fieldsLabel(a.fields ?? []),
                })}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Revert counts — the reverted/kept split, stated honestly (spec §4). */}
      {revertCounts && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500">
            {t("revert.countsHeading")}
          </h2>
          <p className="mt-1 text-sm text-stone-500">
            {t("revert.split", { reverted: revertedTotal, kept: keptTotal })}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {!ofRuling && <Stat value={revertCounts.deleted ?? 0} label={t("revert.deleted")} />}
            <Stat value={revertCounts.restored ?? 0} label={t("revert.restored")} />
            {!ofRuling && <Stat value={revertCounts.reinserted ?? 0} label={t("revert.reinserted")} />}
            <Stat value={revertCounts.skippedEdited ?? 0} label={t("revert.skippedEdited")} />
            {ofRuling ? (
              <>
                <Stat value={revertCounts.skippedGone ?? 0} label={t("revert.skippedGone")} />
                <Stat value={revertCounts.skippedShared ?? 0} label={t("revert.skippedShared")} />
                {(revertCounts.skippedNoRoom ?? 0) > 0 && <Stat value={revertCounts.skippedNoRoom!} label={t("revert.skippedNoRoom")} />}
                <Stat value={revertCounts.alreadyEarlier ?? 0} label={t("revert.alreadyEarlier")} />
              </>
            ) : (
              <>
                <Stat value={revertCounts.skippedForeignChildren ?? 0} label={t("revert.skippedForeignChildren")} />
                <Stat value={revertCounts.skippedOpenThread ?? 0} label={t("revert.skippedOpenThread")} />
                <Stat value={revertCounts.skippedOpenQuery ?? 0} label={t("revert.skippedOpenQuery")} />
                <Stat value={revertCounts.skippedPreservationObject ?? 0} label={t("revert.skippedPreservationObject")} />
                <Stat value={revertCounts.skippedConflict ?? 0} label={t("revert.skippedConflict")} />
              </>
            )}
          </div>
        </section>
      )}

      {/* What a ruling's run left out, or its revert kept. */}
      {left && left.total > 0 && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500">
            {t(isRevert ? "bulk.keptHeading" : "bulk.leftHeading")}
          </h2>
          <ul className="mt-3 divide-y divide-stone-100 rounded-lg border border-stone-200 bg-white text-sm">
            {left.rows.map((x, i) => (
              <li key={i} className="flex flex-wrap gap-x-3 px-4 py-2 text-stone-700">
                <span className="font-mono text-xs leading-5">{[x.referenceCode, x.entityCode].filter(Boolean).join(" · ") || t("bulk.noCode")}</span>
                <span>{t(x.labelKey)}</span>
                <span className="text-stone-500">{t(`bulk.reason.${x.reason}`)}</span>
              </li>
            ))}
          </ul>
          {left.total > left.rows.length && (
            <p className="mt-2 text-sm text-stone-500">{t("bulk.moreInReport", { shown: left.rows.length, total: left.total })}</p>
          )}
        </section>
      )}

      {/* Artefact downloads. Import runs link the upload's artefacts; a
          revert run streams its own run-scoped report. */}
      {isImport && run.uploadId && (
        <section className="mt-8 flex flex-wrap gap-3">
          <a
            href={`/admin/imports/uploads/${run.uploadId}/download/source`}
            className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
          >
            {t("runDetail.downloadSource")}
          </a>
          <a
            href={`/admin/imports/uploads/${run.uploadId}/download/report`}
            className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
          >
            {t("runDetail.downloadReport")}
          </a>
          <a
            href={`/admin/imports/uploads/${run.uploadId}/download/rejects`}
            className="rounded-md border border-verdigris bg-verdigris-tint px-4 py-2 text-sm font-semibold text-verdigris-deep hover:bg-verdigris-wash"
          >
            {t("runDetail.downloadRejects")}
          </a>
        </section>
      )}
      {!isImport && run.reportArtifact && (
        <section className="mt-8 flex flex-wrap gap-3">
          <a
            href={`/admin/imports/runs/${run.id}/report`}
            className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
          >
            {t(isRevert ? "revert.downloadReport" : "runDetail.downloadReport")}
          </a>
        </section>
      )}

      {(stewardsOnly || revertError === "stewardsOnly") && (
        <p className="mt-10 text-sm text-stone-600">{t("revert.errors.stewardsOnly")}</p>
      )}

      {/* Revert action (spec §4): its own required message + a confirm. */}
      {canRevert && (
        <section className="mt-10 rounded-lg border border-madder bg-madder-tint/40 p-6">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-madder-deep">
              {t("revert.heading")}
            </h2>
            <DocsHelpLink topic="importsRevert" />
          </div>
          <p className="mt-2 text-sm text-stone-600">
            {isRevert ? t("revert.helpRevertOfRevert") : t(isBulk ? "revert.helpBulk" : "revert.help")}
          </p>

          {anchoredCodes.length > 0 ? (
            <div role="alert" className="mt-3 rounded-md border border-madder bg-madder-tint px-4 py-3 text-sm text-madder-deep">
              {t("revert.errors.hasVolumes", { codes: anchoredCodes.join(", ") })}
            </div>
          ) : revertError && (
            <div role="alert" className="mt-3 rounded-md border border-madder bg-madder-tint px-4 py-3 text-sm text-madder-deep">
              {revertError === "hasVolumes" && actionData && "codes" in actionData
                ? t("revert.errors.hasVolumes", { codes: (actionData.codes as string[]).join(", ") })
                : t(`revert.errors.${revertError}`)}
            </div>
          )}

          <Form method="post" className="mt-4 space-y-4">
            <input type="hidden" name="intent" value="revert" />
            <div>
              <label htmlFor="message" className="mb-1 block text-xs font-medium text-madder-deep">
                {t("revert.messageLabel")}
              </label>
              <input
                type="text"
                id="message"
                name="message"
                required
                maxLength={500}
                placeholder={ofRuling ? undefined : t("revert.messagePlaceholder")}
                className="block w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-madder focus:outline-none"
              />
              <p className="mt-1 text-xs text-stone-400">{t("revert.messageHelp")}</p>
            </div>
            <div>
              <label htmlFor="justification" className="mb-1 block text-xs font-medium text-madder-deep">
                {t("revert.justificationLabel")}
              </label>
              <textarea
                id="justification"
                name="justification"
                rows={2}
                className="block w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-madder focus:outline-none"
              />
            </div>
            <label className="flex items-start gap-2 text-sm text-stone-700">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-stone-200 text-madder focus:ring-madder"
              />
              {t(ofRuling ? "revert.confirmFields" : "revert.confirm")}
            </label>
            <button
              type="submit"
              disabled={!confirmed || reverting}
              aria-disabled={!confirmed || reverting}
              aria-busy={reverting || undefined}
              className={`rounded-md bg-madder px-4 py-2 text-sm font-semibold text-parchment ${
                reverting
                  ? "cursor-progress opacity-70"
                  : confirmed
                    ? "hover:bg-madder-deep"
                    : "cursor-not-allowed opacity-40"
              }`}
            >
              {reverting && <BusySpinner />}
              {reverting ? t("busy.revert") : t("revert.submit")}
            </button>
            {!ofRuling && <p className="text-xs text-stone-400">{t("revert.note")}</p>}
          </Form>
        </section>
      )}
    </div>
  );
}

// @version v0.12.0
