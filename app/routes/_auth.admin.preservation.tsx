/**
 * Preservation — the federation's page
 *
 * This page lists the OCFL objects the request workspace's federation
 * preserves, their versions and copies, and the latest fixity check of
 * each copy. It is read-only: you run checks from the command line
 * (`fisqua preservation check`), and intake checks each version it
 * writes. It is for the federation's stewards, on a federation with the
 * preservation capability (`requirePreservationSteward`: a bare 404
 * without the capability, a bare 403 for anyone else).
 *
 * Under the introduction come the summary strip (the whole federation's
 * objects, versions and copies, the copies by fixity status and the
 * objects below the copy policy), and the copy policy box: the policy's
 * copies and kinds of location, the cadence of canonical and offsite
 * copies, of local and offline copies when the federation holds any, and
 * of each location type the policy gives its own, then the order in
 * which statuses take precedence. The filters are a GET form, so a
 * filtered view is a link: collection, the fixity of any copy, location,
 * copy policy and description. The list is grouped by collection prefix,
 * one row per object; with a fixity filter set, the last column shows
 * only the copies in that state. The filter form is keyed on the filters
 * the loader read, so its selects always match the list, after Back too.
 * When the stored policy does not parse, the page shows an error state
 * instead of the list. `./pages.ts` in the preservation lib
 * holds the rules and `registry-read.server.ts` reads the page in SQL:
 * counts as indexed GROUP BYs, and only the page's objects and their
 * copies. The list is paged by OCFL id, `PRESERVATION_PAGE_SIZE`
 * objects at a time, with Previous and Next links that carry the id to
 * read after or before.
 *
 * @version v0.11.0
 */

import { Form, Link, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { Archive } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { CaptureEmptyState } from "../components/capture/capture-parts";
import { FixityBadge, PolicyError, formatCount, formatSize, keyOf } from "../components/preservation/preservation-parts";
import { COPY_STATUSES } from "../lib/preservation/ledger";
import { FIXITY_FILTERS, type FederationFilters, type FederationPage, type FederationRow } from "../lib/preservation/pages";
import type { PreservationPolicy } from "../lib/preservation/policy";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.preservation";

/** Objects per page. */
export const PRESERVATION_PAGE_SIZE = 50;

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("preservation:federation.title"));
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { requirePreservationSteward } = await import("../lib/preservation/access.server");
  const { readFederationPage } = await import("../lib/preservation/registry-read.server");
  const { parseFederationFilters } = await import("../lib/preservation/pages");
  const db = drizzle(context.cloudflare.env.DB);
  const federation = await requirePreservationSteward(db, user, tenant, { request, context });
  if (federation.policy === null) return { policyError: true as const };
  const policy = federation.policy;
  const filters = parseFederationFilters(new URL(request.url).searchParams);
  const page = await readFederationPage(db, federation.id, policy, filters, Date.now(), tenant.id, PRESERVATION_PAGE_SIZE);
  return {
    federation: { name: federation.name, policy, policyIsDefault: federation.policyIsDefault },
    filters,
    page,
  };
}

export default function PreservationPage({ loaderData }: Route.ComponentProps) {
  if ("policyError" in loaderData) return <PolicyError />;
  return <FederationView data={loaderData} />;
}

function FederationView({ data }: { data: Exclude<Route.ComponentProps["loaderData"], { policyError: true }> }) {
  const { t, i18n } = useTranslation("preservation");
  const loaderData = data;
  const { federation, filters, page } = data;
  const [params] = useSearchParams();
  const lang = i18n.language;
  const empty = page.summary.objects === 0;

  const hrefTo = (key: "after" | "before", id: string) => {
    const next = new URLSearchParams(params);
    next.delete("after");
    next.delete("before");
    next.set(key, id);
    return `?${next.toString()}`;
  };
  const { from, to } = page;

  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <header>
        <p className="font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">
          {t("federation.federation")} · {federation.name}
        </p>
        <h1 className="mt-1 font-serif text-3xl font-semibold text-indigo">{t("federation.title")}</h1>
        <p className="mt-2 max-w-[64ch] font-serif text-base leading-relaxed text-indigo-soft">{t("federation.intro")}</p>
      </header>

      {empty ? (
        <CaptureEmptyState icon={Archive} title={t("federation.empty_title")} body={t("federation.empty_body")} />
      ) : (
        <>
          <Summary summary={page.summary} lang={lang} />
          <PolicyBox federation={federation} heldRoles={page.heldRoles} />
          <Filters page={page} filters={filters} />
          <div className="mt-3 flex justify-end">
            <span className="font-mono text-13 text-stone-600" data-testid="range">
              {t("list.showing", { from: formatCount(from, lang), to: formatCount(to, lang), count: page.total })}
            </span>
          </div>
          {page.total === 0 ? (
            <p className="mt-6 font-sans text-sm text-stone-500">{t("list.empty_filter")}</p>
          ) : (
            <ObjectTable page={page} filtered={filters.fixity !== null} lang={lang} policy={federation.policy} />
          )}
          {(page.previousBefore !== null || page.nextAfter !== null) && (
            <PageLinks
              previous={page.previousBefore === null ? null : hrefTo("before", page.previousBefore)}
              next={page.nextAfter === null ? null : hrefTo("after", page.nextAfter)}
            />
          )}
        </>
      )}
    </div>
  );
}

const PAGE_LINK =
  "inline-flex h-7 min-w-7 items-center justify-center rounded-lg border border-stone-200 px-2 text-13 text-stone-700 hover:bg-stone-50";
const PAGE_SPENT = "inline-flex h-7 min-w-7 items-center justify-center rounded-lg border border-stone-100 px-2 text-13 text-stone-300";

/** Previous and Next, in the pager's look, for paging by OCFL id. */
function PageLinks({ previous, next }: { previous: string | null; next: string | null }) {
  const { t } = useTranslation("search");
  return (
    <nav className="mt-5 flex justify-end gap-1.5">
      {previous ? (
        <Link to={previous} className={PAGE_LINK} rel="prev">{t("previous")}</Link>
      ) : (
        <span className={PAGE_SPENT} aria-hidden="true">{t("previous")}</span>
      )}
      {next ? (
        <Link to={next} className={PAGE_LINK} rel="next">{t("next")}</Link>
      ) : (
        <span className={PAGE_SPENT} aria-hidden="true">{t("next")}</span>
      )}
    </nav>
  );
}

function Summary({ summary, lang }: { summary: FederationPage["summary"]; lang: string }) {
  const { t } = useTranslation("preservation");
  const n = (count: number) => ({ count });
  return (
    <section className="mt-5 flex flex-wrap gap-x-7 gap-y-2.5 rounded-md border border-stone-200 px-4 py-3.5 font-mono text-15 font-medium text-indigo">
      <span>{t("summary.objects", n(summary.objects))}</span>
      <span>{t("summary.versions", n(summary.versions))}</span>
      <span>{t("summary.copies", n(summary.copies.total))}</span>
      <span>{t("summary.withdrawn", n(summary.withdrawn))}</span>
      <span className={summary.belowPolicy > 0 ? "text-saffron-deep" : undefined}>
        {t("summary.below_policy", n(summary.belowPolicy))}
      </span>
      <div className="flex basis-full flex-col gap-2 font-sans text-xs font-normal text-stone-600">
        {t("summary.by_status")}
        <ul className="flex flex-wrap items-center gap-x-3.5 gap-y-2 font-mono text-13 text-stone-700">
          {COPY_STATUSES.map((s) => (
            <li key={s} className="flex items-center gap-1.5">
              <FixityBadge status={s} />
              {formatCount(summary.copies[s], lang)}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function PolicyBox({
  federation,
  heldRoles,
}: {
  federation: { name: string; policy: PreservationPolicy; policyIsDefault: boolean };
  heldRoles: { local: boolean; offline: boolean };
}) {
  const { t } = useTranslation("preservation");
  const { policy } = federation;
  const lines: string[] = [t("policy.copies", { copies: policy.minCopies, types: policy.minLocationTypes })];
  if (policy.cadenceDays.canonical !== null) lines.push(t("policy.cadence_canonical", { days: policy.cadenceDays.canonical }));
  if (policy.cadenceDays.offsite !== null) lines.push(t("policy.cadence_offsite", { days: policy.cadenceDays.offsite }));
  if (heldRoles.local && policy.cadenceDays.local !== null) lines.push(t("policy.cadence_local", { days: policy.cadenceDays.local }));
  if (heldRoles.offline) {
    lines.push(
      policy.cadenceDays.offline === null
        ? t("policy.cadence_offline_none")
        : t("policy.cadence_location", { location: t("role.offline"), days: policy.cadenceDays.offline }),
    );
  }
  for (const [location, days] of Object.entries(policy.locationCadenceDays)) {
    if (typeof days === "number") lines.push(t("policy.cadence_location", { location: t(`location.${keyOf(location)}`), days }));
  }
  return (
    <section className="mt-3.5 rounded-md border border-stone-200 bg-stone-50 px-4 py-3 font-sans text-13 leading-relaxed text-stone-700">
      <h2 className="font-semibold">{t("policy.heading")}</h2>
      <ul className="mt-1 list-disc pl-4.5">
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      {federation.policyIsDefault && <p className="mt-1.5 text-stone-600">{t("policy.default")}</p>}
      <p className="mt-1.5 text-stone-600">{t("status.precedence")}</p>
    </section>
  );
}

const SELECT =
  "h-9 rounded-md border border-stone-300 bg-white px-2.5 font-sans text-sm font-normal normal-case tracking-normal text-stone-700";
const LABEL = "flex min-w-[140px] flex-col gap-1 font-sans text-11 font-semibold uppercase tracking-[0.06em] text-stone-600";

function Filters({ page, filters }: { page: FederationPage; filters: FederationFilters }) {
  const { t } = useTranslation("preservation");
  const { t: tc } = useTranslation("common");
  const fixityLabel = (f: (typeof FIXITY_FILTERS)[number]) =>
    f === "needs-check" ? t("filter.fixity_needs_check") : t(`status.${keyOf(f)}`);
  return (
    // Keyed on the filters the loader read, so after Back or Forward the
    // selects are mounted again with the values the list was read with;
    // `defaultValue` alone does not update a mounted select.
    <Form key={JSON.stringify(filters)} method="get" className="mt-5 flex flex-wrap items-end gap-2.5">
      <label className={LABEL}>
        {t("filter.collection")}
        <select name="collection" defaultValue={filters.collection ?? ""} className={SELECT}>
          <option value="">{t("filter.any")}</option>
          {page.collections.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label className={LABEL}>
        {t("filter.fixity_any")}
        <select name="fixity" defaultValue={filters.fixity ?? ""} className={SELECT}>
          <option value="">{t("filter.any")}</option>
          {FIXITY_FILTERS.map((f) => (
            <option key={f} value={f}>
              {fixityLabel(f)}
            </option>
          ))}
        </select>
      </label>
      <label className={LABEL}>
        {t("filter.location")}
        <select name="location" defaultValue={filters.location ?? ""} className={SELECT}>
          <option value="">{t("filter.any")}</option>
          {page.locationTypes.map((l) => (
            <option key={l} value={l}>
              {t(`location.${keyOf(l)}`)}
            </option>
          ))}
        </select>
      </label>
      <label className={LABEL}>
        {t("filter.policy")}
        <select name="policy" defaultValue={filters.policy ?? ""} className={SELECT}>
          <option value="">{t("filter.any")}</option>
          <option value="below">{t("filter.policy_below")}</option>
          <option value="met">{t("filter.policy_met")}</option>
        </select>
      </label>
      <label className={LABEL}>
        {t("filter.description")}
        <select name="description" defaultValue={filters.description ?? ""} className={SELECT}>
          <option value="">{t("filter.any")}</option>
          <option value="linked">{t("filter.linked")}</option>
          <option value="unlinked">{t("filter.unlinked")}</option>
        </select>
      </label>
      <button
        type="submit"
        className="h-9 rounded-md border border-stone-300 bg-white px-3 font-sans text-sm font-medium text-stone-700 hover:bg-stone-50"
      >
        {tc("button.apply")}
      </button>
    </Form>
  );
}

const TH = "whitespace-nowrap border-b border-stone-200 bg-stone-50 px-2.5 py-2 text-left font-sans text-11 font-semibold uppercase tracking-[0.06em] text-stone-600";
const TD = "border-b border-stone-200 px-2.5 py-2.5 align-top text-stone-700";
const NUM = `${TD} whitespace-nowrap text-right font-mono tabular-nums`;

function ObjectTable({
  page,
  filtered,
  lang,
  policy,
}: {
  page: FederationPage;
  filtered: boolean;
  lang: string;
  policy: { minCopies: number; minLocationTypes: number };
}) {
  const { t } = useTranslation("preservation");
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full min-w-[980px] border-collapse font-sans text-13">
        <thead>
          <tr>
            <th scope="col" className={TH}>{t("col.object")}</th>
            <th scope="col" className={TH}>{t("col.description")}</th>
            <th scope="col" className={`${TH} text-right`}>{t("col.head")}</th>
            <th scope="col" className={`${TH} text-right`}>{t("col.files")}</th>
            <th scope="col" className={`${TH} text-right`}>{t("col.size")}</th>
            <th scope="col" className={TH}>{t("col.copies")}</th>
            <th scope="col" className={TH}>{filtered ? t("list.matching_copy") : t("col.fixity")}</th>
          </tr>
        </thead>
        {page.groups.map((g) => (
          <tbody key={g.prefix}>
            <tr>
              <th colSpan={7} scope="rowgroup" className="border-b border-stone-300 bg-stone-50 px-2.5 py-2 text-left font-normal">
                <span className="flex flex-wrap items-baseline gap-x-4 gap-y-1.5">
                  <b className="font-mono text-sm text-indigo">{g.prefix}</b>
                  <span>{t("summary.objects", { count: g.objects })}</span>
                  {g.belowPolicy > 0 && (
                    <span className="text-saffron-deep">{t("summary.below_policy", { count: g.belowPolicy })}</span>
                  )}
                  <span className="text-xs text-stone-600">
                    {t("list.showing", { from: g.from, to: g.to, count: g.objects })}
                  </span>
                </span>
              </th>
            </tr>
            {g.rows.map((r) => (
              <ObjectRow key={r.id} row={r} lang={lang} policy={policy} />
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

function ObjectRow({
  row,
  lang,
  policy,
}: {
  row: FederationRow;
  lang: string;
  policy: { minCopies: number; minLocationTypes: number };
}) {
  const { t } = useTranslation("preservation");
  const href = `/admin/preservation/objects/${row.id}`;
  return (
    <tr>
      <td className={TD}>
        <Link to={href} className="font-mono text-13 font-medium text-indigo-soft hover:underline">
          {row.ocflId}
        </Link>
        {row.workspace && <span className="block font-mono text-xs text-stone-500">{row.workspace}</span>}
      </td>
      <td className={`${TD} font-serif text-15 text-indigo`}>
        {row.descriptionTitle !== null ? (
          <>
            <Link to={href} className="text-indigo hover:underline">
              {row.descriptionTitle}
            </Link>
            <span className="block font-mono text-13 font-medium text-indigo-soft">{row.referenceCode}</span>
          </>
        ) : (
          <span className="inline-block rounded-full bg-stone-100 px-2 py-px font-sans text-11 font-medium text-stone-600">
            {t("list.no_description")}
          </span>
        )}
      </td>
      <td className={NUM}>v{row.headVersion}</td>
      <td className={NUM}>{row.fileCount === null ? "—" : formatCount(row.fileCount, lang)}</td>
      <td className={NUM}>{row.byteCount === null ? "—" : formatSize(row.byteCount, lang)}</td>
      <td className={TD}>
        <span className="font-mono">{t("list.copies_of", { count: row.counted, min: policy.minCopies })}</span>
        {row.below && (
          <span className="mt-0.5 block text-xs text-saffron-deep">
            {t("list.below_policy")}
            {row.below.locationTypes < policy.minLocationTypes
              ? ` · ${t("below.reason_types", { count: row.below.locationTypes, min: policy.minLocationTypes })}`
              : null}
          </span>
        )}
      </td>
      <td className={TD}>
        {row.copies.map((c) => (
          <div key={c.id} className="mb-1 flex items-center gap-1.5">
            <span className="inline-block min-w-[4.2em] text-xs font-semibold text-stone-600">{t(`location.${keyOf(c.locationType)}`)}</span>
            <FixityBadge status={c.status} />
          </div>
        ))}
      </td>
    </tr>
  );
}

// @version v0.11.0
