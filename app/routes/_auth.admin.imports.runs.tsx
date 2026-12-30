/**
 * Imports Admin — stewardship run list
 *
 * This page lists the workspace's runs (imports spec §5; stewardship
 * record spec §5 stage 1): message, kind, status, author, counts, and
 * created date, newest first. Rows whose status is still `pending` or
 * `running` refresh on an interval — the same live-progress affordance the
 * publish-run surface uses — so an operator watching a commit sees it
 * advance without a manual reload.
 *
 * The list has the imports and their reverts for whoever works in the
 * imports area, and the runs that apply an approved ruling, with their
 * reverts, for whoever works in the area of its query (`mayOpenRun`);
 * each person is given only the runs they open. Someone outside imports, or
 * in a workspace without it, is refused while there is none for them. The reads are tenant-scoped:
 * `stewardship_runs` carries a first-class `tenant_id`, so one tenant can
 * never see another's runs.
 *
 * @version v0.12.0
 */

import { useEffect } from "react";
import { Link, useRevalidator } from "react-router";
import { useTranslation } from "react-i18next";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { useFormatters } from "../lib/use-formatters";
import { DocsHelpLink } from "../components/help/docs-help-link";
import type { Route } from "./+types/_auth.admin.imports.runs";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("imports:runs.heading"),
    heading("imports:title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { listRuns } = await import("~/lib/import/runs.server");

  const { mayOpenRun } = await import("~/lib/import/ruling-runs.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const opensImports = mayOpenRun(user, tenant, null);
  const db = drizzle(context.cloudflare.env.DB);
  const opensRulings = mayOpenRun(user, tenant, "records.name-form") || mayOpenRun(user, tenant, "authorities.name-form");
  const runs = opensImports || opensRulings ? (await listRuns(db, tenant.id)).filter((r) => mayOpenRun(user, tenant, r.taskKind)) : [];
  if (!opensImports && runs.length === 0) {
    requireAreaWork(user, "imports");
    requireCapability(tenant, "imports");
  }
  return { runs, opensImports };
}

/**
 * A run's counts JSON, loosely typed: import runs carry created/updated/…,
 * revert runs carry deleted/restored/…, so every field is optional and the
 * kind-aware renderer reads only the ones that apply.
 */
function parseCounts(json: string | null): Record<string, number> | null {
  if (!json) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export default function ImportRunsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("imports");
  const { formatIsoDateTime } = useFormatters();
  const { runs, opensImports } = loaderData;
  const revalidator = useRevalidator();

  // Live refresh while any run is still in flight (the publish-run pattern).
  const anyInFlight = runs.some((r) => r.status === "pending" || r.status === "running");
  useEffect(() => {
    if (!anyInFlight) return;
    const id = setInterval(() => revalidator.revalidate(), 4000);
    return () => clearInterval(id);
  }, [anyInFlight, revalidator]);

  return (
    <div className="mx-auto max-w-5xl px-8 py-12">
      {opensImports && (
        <nav aria-label={t("nav.breadcrumb")} className="mb-4 text-sm">
          <Link to="/admin/imports" className="text-stone-500 hover:text-stone-700">
            {t("nav.back")}
          </Link>
        </nav>
      )}

      <div className="flex items-center gap-2">
        <h1 className="font-serif text-2xl font-semibold text-stone-700">{t("runs.heading")}</h1>
        <DocsHelpLink topic="importsRuns" />
      </div>
      <p className="mt-2 max-w-2xl text-sm text-stone-500">{t("runs.intro")}</p>

      {runs.length === 0 ? (
        <p className="mt-6 text-sm text-stone-500">{t("runs.empty")}</p>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-lg border border-stone-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-stone-200 text-xs uppercase tracking-wider text-stone-500">
                <th scope="col" className="px-4 py-2">{t("runs.colMessage")}</th>
                <th scope="col" className="px-4 py-2">{t("runs.colKind")}</th>
                <th scope="col" className="px-4 py-2">{t("runs.colStatus")}</th>
                <th scope="col" className="px-4 py-2">{t("runs.colCounts")}</th>
                <th scope="col" className="px-4 py-2">{t("runs.colCreated")}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const counts = parseCounts(run.recordCounts);
                return (
                  <tr key={run.id} className="border-b border-stone-100">
                    <td className="px-4 py-2">
                      <Link
                        to={`/admin/imports/runs/${run.id}`}
                        className="font-semibold text-indigo hover:underline"
                      >
                        {run.message}
                      </Link>
                    </td>
                    <td className="px-4 py-2 text-stone-600">{t(`runs.kind.${run.kind}`)}</td>
                    <td className="px-4 py-2">
                      <span className="font-mono text-xs text-stone-600">
                        {t(`runs.status.${run.status}`)}
                        {(run.status === "running" || run.status === "pending") &&
                          run.totalSteps > 0 &&
                          ` · ${run.stepsCompleted}/${run.totalSteps}`}
                      </span>
                    </td>
                    <td className="px-4 py-2 font-mono text-xs text-stone-600">
                      {!counts
                        ? "—"
                        : run.kind === "revert"
                          ? t("runs.revertCountsSummary", {
                              reverted:
                                (counts.deleted ?? 0) +
                                (counts.restored ?? 0) +
                                (counts.reinserted ?? 0),
                              kept:
                                (counts.skippedEdited ?? 0) +
                                (counts.skippedForeignChildren ?? 0) +
                                (counts.skippedOpenThread ?? 0) +
                                (counts.skippedOpenQuery ?? 0) +
                                (counts.skippedPreservationObject ?? 0) +
                                (counts.skippedConflict ?? 0) +
                                (counts.skippedGone ?? 0) +
                                (counts.skippedShared ?? 0) +
                                (counts.skippedNoRoom ?? 0),
                            })
                          : run.kind === "bulk"
                            ? t("runs.bulkCountsSummary", { changed: counts.changed ?? 0, done: counts.done ?? 0, left: counts.left ?? 0 })
                            : t("runs.countsSummary", {
                              created: counts.created ?? 0,
                              updated: counts.updated ?? 0,
                              unchanged: counts.unchanged ?? 0,
                              skipped: counts.skipped ?? 0,
                              rejected: counts.rejected ?? 0,
                            })}
                    </td>
                    <td className="px-4 py-2 font-mono text-xs text-stone-600">
                      {formatIsoDateTime(run.createdAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* @version v0.12.0 */
