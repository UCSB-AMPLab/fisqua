/**
 * Preservation — the page of one OCFL object
 *
 * This page shows one object of the federation's preservation registry:
 * its facts (OCFL id, reference code and a link to its description when
 * the description is in this workspace, workspace, unit kind as stored,
 * head version, digest algorithm, inventory SHA-256 and state), its
 * versions (each with its creation date, its message as the inventory
 * stores it, who created it, and the files and size of the object at
 * that version), its copies, and its append-only history. It is
 * read-only, and gated as the federation's page is
 * (`requirePreservationSteward`); an id that is not an object of the
 * request's federation is a bare 404.
 *
 * An object with no description takes its OCFL id as its heading, in
 * mono, with a line saying no description is linked and why that
 * happens. A withdrawn object carries a banner with the day it was
 * withdrawn.
 *
 * The copies section says where the federation keeps copies (the
 * location types of its copies that are not retired), says what a
 * fixity check is, shows the below-policy banner when the object falls
 * short of the copy policy, and lists every copy, retired ones included:
 * location and locator, role, state, the version it last verified, its
 * latest full check with its method and scope, its next check, and its
 * fixity status with the ledger's reason and, for the statuses that call
 * for it, why the status matters. The history is newest first, a page of
 * `HISTORY_PAGE` events at a time. When the federation's stored policy does not
 * parse, the page shows an error state instead.
 *
 * @version v0.11.0
 */

import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ChevronLeft } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { Pager } from "../components/ui/pager";
import { FixityBadge, PolicyError, SectionLabel, formatCount, formatSize, isoDay, keyOf } from "../components/preservation/preservation-parts";
import type { ObjectPageCopy } from "../lib/preservation/pages";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.preservation.objects.$objectId";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("preservation:federation.title"));
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { requirePreservationSteward } = await import("../lib/preservation/access.server");
  const reads = await import("../lib/preservation/registry-read.server");
  const { buildObjectPage } = await import("../lib/preservation/pages");
  const db = drizzle(context.cloudflare.env.DB);
  const federation = await requirePreservationSteward(db, user, tenant, { request, context });
  if (federation.policy === null) return { policyError: true as const };
  const policy = federation.policy;
  const object = await reads.readObject(db, federation.id, params.objectId);
  if (!object) throw new Response(null, { status: 404 });
  const historyPage = Math.max(1, Number.parseInt(new URL(request.url).searchParams.get("page") ?? "1", 10) || 1);
  const [versions, copies, history, withdrawnAt, locationTypes] = await Promise.all([
    reads.readObjectVersions(db, object.id),
    reads.readObjectCopies(db, object.id),
    reads.readObjectHistory(db, object.id, historyPage),
    object.state === "withdrawn" ? reads.readWithdrawnAt(db, object.id) : Promise.resolve(null),
    reads.readFederationLocationTypes(db, federation.id),
  ]);
  const page = buildObjectPage(object, copies, history.events, policy, Date.now());
  return {
    object,
    openDescription: object.descriptionId !== null && object.tenantId === tenant.id,
    versions,
    page,
    policy: { minCopies: policy.minCopies, minLocationTypes: policy.minLocationTypes },
    withdrawnAt,
    locationTypes,
    history: { page: historyPage, total: history.total, pageSize: reads.HISTORY_PAGE },
  };
}

const TABLE = "mt-3 w-full min-w-[900px] border-collapse font-sans text-13";
const TH = "whitespace-nowrap border-b border-stone-200 bg-stone-50 px-2.5 py-2 text-left font-sans text-11 font-semibold uppercase tracking-[0.06em] text-stone-600";
const TD = "border-b border-stone-200 p-2.5 align-top text-stone-700";
const NUM = `${TD} whitespace-nowrap text-right font-mono tabular-nums`;
const NOTE = "mt-2 max-w-[72ch] font-sans text-13 leading-normal text-stone-600";
const HELP = "mt-1 block max-w-[40ch] text-xs leading-snug text-stone-600";

export default function PreservationObjectPage({ loaderData }: Route.ComponentProps) {
  if ("policyError" in loaderData) return <PolicyError />;
  return <ObjectView loaderData={loaderData} />;
}

function ObjectView({ loaderData }: { loaderData: Exclude<Route.ComponentProps["loaderData"], { policyError: true }> }) {
  const { t, i18n } = useTranslation("preservation");
  const lang = i18n.language;
  const { object, versions, page, policy, withdrawnAt, locationTypes, history } = loaderData;
  const [params] = useSearchParams();
  const titled = object.descriptionTitle !== null;
  const loc = (l: string) => t(`location.${keyOf(l)}`);
  const live = page.copies.filter((c) => c.state !== "retired");
  const locks = live.map((c) =>
    c.objectLock === "compliance" && c.retainUntil !== null
      ? t("copies.lock_compliance", { date: isoDay(c.retainUntil) })
      : t("copies.lock_none"),
  );
  const sameLock = locks.every((l) => l === locks[0]);

  const historyHref = (n: number) => {
    const next = new URLSearchParams(params);
    if (n <= 1) next.delete("page");
    else next.set("page", String(n));
    const q = next.toString();
    return q ? `?${q}` : "?";
  };

  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <Link to="/admin/preservation" className="inline-flex items-center gap-1 font-sans text-13 font-medium text-stone-600 hover:text-indigo">
        <ChevronLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        {t("object.back")}
      </Link>
      <p className="mt-4 font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">{t("object.eyebrow")}</p>
      {titled ? (
        <h1 className="mt-1.5 font-serif text-2xl font-semibold leading-tight tracking-[-0.01em] text-indigo">{object.descriptionTitle}</h1>
      ) : (
        <>
          <h1 className="mt-1.5 break-all font-mono text-xl font-medium text-indigo">{object.ocflId}</h1>
          <p className="mt-1 font-sans text-13 text-stone-600">{t("object.unlinked")}</p>
          <p className={NOTE}>{t("object.unlinked_why")}</p>
        </>
      )}

      {object.state === "withdrawn" && withdrawnAt !== null && (
        <p className="mt-4 rounded-md border border-stone-300 bg-stone-50 px-3.5 py-2.5 font-sans text-sm text-stone-700">
          {t("object.withdrawn_banner", { date: isoDay(withdrawnAt) })}
        </p>
      )}

      <dl className="mt-4.5 grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-6 border-t border-stone-200">
        <Fact label={t("object.ocfl_id")}>
          <span className="font-mono text-13 font-medium text-indigo-soft">{object.ocflId}</span>
        </Fact>
        <Fact label={t("object.reference_code")}>
          {loaderData.openDescription ? (
            <>
              <Link to={`/admin/descriptions/${object.descriptionId}`} className="font-mono text-13 font-medium text-verdigris-deep">
                {object.referenceCode}
              </Link>
              {" · "}
              <Link to={`/admin/descriptions/${object.descriptionId}`} className="text-verdigris-deep">
                {t("object.open_description")}
              </Link>
            </>
          ) : (
            <span className="font-mono text-13 font-medium text-indigo-soft">{object.referenceCode}</span>
          )}
        </Fact>
        <Fact label={t("object.workspace")}>
          <span className="font-mono text-13">{object.workspace ?? "—"}</span>
        </Fact>
        <Fact label={t("object.unit_kind")}>{object.unitKind}</Fact>
        <Fact label={t("object.head_version")}>
          <span className="font-mono text-13">v{object.headVersion}</span>
        </Fact>
        <Fact label={t("object.digest")}>
          <span className="font-mono text-13">{object.digestAlgorithm}</span>
        </Fact>
        <Fact label={t("object.inventory")}>
          <span className="font-mono text-xs">{object.inventorySha256}</span>
        </Fact>
        <Fact label={t("object.state")}>{t(`object_state.${object.state}`)}</Fact>
      </dl>

      <SectionLabel>{t("versions.heading")}</SectionLabel>
      <p className={NOTE}>
        {t("versions.intro")} {t("versions.counts_note")}
      </p>
      <div className="overflow-x-auto">
        <table className={TABLE}>
          <thead>
            <tr>
              <th scope="col" className={TH}>{t("col.version")}</th>
              <th scope="col" className={TH}>{t("col.created")}</th>
              <th scope="col" className={TH}>{t("col.message")}</th>
              <th scope="col" className={TH}>{t("col.created_by")}</th>
              <th scope="col" className={`${TH} text-right`}>{t("col.files")}</th>
              <th scope="col" className={`${TH} text-right`}>{t("col.size")}</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((v) => (
              <tr key={v.number}>
                <td className={`${TD} font-mono`}>v{v.number}</td>
                <td className={`${TD} whitespace-nowrap font-mono`}>{v.created.slice(0, 10)}</td>
                <td className={TD}>
                  <div className="max-w-[60ch] break-words font-mono text-xs leading-relaxed text-stone-600">{v.message}</div>
                </td>
                <td className={TD}>{v.userName ?? "—"}</td>
                <td className={NUM}>{formatCount(v.fileCount, lang)}</td>
                <td className={NUM}>{formatSize(v.byteCount, lang)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={NOTE}>{t("versions.as_stored")}</p>

      <SectionLabel>{t("copies.heading")}</SectionLabel>
      <p className={NOTE}>{t("copies.intro", { locations: locationTypes.map(loc).join(", ") })}</p>
      <p className={NOTE}>{t("copies.fixity_intro")}</p>
      {page.below && (
        <p className="mt-4 rounded-md border border-saffron bg-white px-3.5 py-2.5 font-sans text-sm text-saffron-deep" role="status">
          {t("copies.below_policy", {
            copies: page.below.copies,
            min: policy.minCopies,
            types: page.below.locationTypes,
            minTypes: policy.minLocationTypes,
          })}
        </p>
      )}
      <div className="overflow-x-auto">
        <table className={TABLE}>
          <thead>
            <tr>
              <th scope="col" className={TH}>{t("col.location")}</th>
              <th scope="col" className={TH}>{t("col.role")}</th>
              <th scope="col" className={TH}>{t("col.state")}</th>
              <th scope="col" className={TH}>{t("col.head_seen")}</th>
              <th scope="col" className={TH}>
                {t("col.last_check")}
                <span className="block font-medium normal-case tracking-normal">
                  {t("col.method")} · {t("col.scope")}
                </span>
              </th>
              <th scope="col" className={TH}>{t("col.next_check")}</th>
              <th scope="col" className={TH}>{t("col.fixity")}</th>
            </tr>
          </thead>
          <tbody>
            {page.copies.map((c) => (
              <CopyRow key={c.id} copy={c} cadence={page.cadence[c.id] ?? null} headVersion={object.headVersion} />
            ))}
          </tbody>
        </table>
      </div>
      <p className={NOTE}>
        {t("copies.object_lock")}:{" "}
        {sameLock ? (locks[0] ?? t("copies.lock_none")) : live.map((c, i) => `${loc(c.locationType)}: ${locks[i]}`).join(" · ")}
        {" · "}
        {t("copies.stale_not_counted")}
      </p>

      <SectionLabel>{t("history.heading")}</SectionLabel>
      <p className={NOTE}>{t("history.intro")}</p>
      <div className="overflow-x-auto">
        <table className={TABLE}>
          <thead>
            <tr>
              <th scope="col" className={TH}>{t("col.when")}</th>
              <th scope="col" className={TH}>{t("col.event")}</th>
              <th scope="col" className={TH}>{t("col.version")}</th>
              <th scope="col" className={TH}>{t("col.copy")}</th>
              <th scope="col" className={TH}>{t("col.result")}</th>
              <th scope="col" className={TH}>{t("col.method")}</th>
              <th scope="col" className={TH}>{t("col.origin")}</th>
              <th scope="col" className={TH}>{t("col.by")}</th>
            </tr>
          </thead>
          <tbody>
            {page.history.map((e) => (
              <tr key={e.id}>
                <td className={`${TD} whitespace-nowrap font-mono`}>
                  {isoDay(e.occurredAt)}
                  {isoDay(e.recordedAt) !== isoDay(e.occurredAt) && (
                    <span className={`${HELP} font-sans`}>{t("history.recorded", { date: isoDay(e.recordedAt) })}</span>
                  )}
                </td>
                <td className={TD}>
                  <b className="font-semibold">{t(`event.${keyOf(e.kind)}`)}</b>
                  {e.source && <span className={HELP}>{t("history.source", { source: e.source })}</span>}
                </td>
                <td className={`${TD} font-mono`}>{e.version === null ? "—" : `v${e.version}`}</td>
                <td className={TD}>{e.copyLocation ? loc(e.copyLocation) : "—"}</td>
                <td className={TD}>{e.result ? t(`result.${e.result}`) : "—"}</td>
                <td className={TD}>{e.method ? t(`method.${keyOf(e.method)}`) : "—"}</td>
                <td className={TD}>{t(`origin.${e.origin}`)}</td>
                <td className={TD}>{e.actorName ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {history.total > history.pageSize && (
        <Pager page={history.page} pageSize={history.pageSize} total={history.total} makeHref={historyHref} />
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-b border-stone-200 py-2.5">
      <dt className="font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">{label}</dt>
      <dd className="mt-1 break-words font-sans text-sm text-indigo">{children}</dd>
    </div>
  );
}

function CopyRow({ copy, cadence, headVersion }: { copy: ObjectPageCopy; cadence: number | null; headVersion: number }) {
  const { t } = useTranslation("preservation");
  const { standing, latestCheck } = copy;
  const date = standing.lastCheck ? isoDay(standing.lastCheck.occurredAt) : "";
  const due = standing.dueAt !== null ? isoDay(standing.dueAt) : "";
  const help = (() => {
    switch (standing.status) {
      case "ok":
        return standing.dueAt === null ? t("status_help.ok_unscheduled", { date }) : t("status_help.ok", { date, due });
      case "due":
        return t("status_help.due", { date, due });
      case "overdue":
        return t("status_help.overdue", { date, due, days: cadence ?? 0 });
      case "never-checked":
        return t("status_help.never_checked");
      case "failing":
        return t("status_help.failing", { date, result: t(`result.${standing.lastCheck!.result}`) });
      case "stale":
        return t("status_help.stale", { seen: copy.headVersionSeen, head: headVersion });
    }
  })();
  const why =
    standing.status === "never-checked" || standing.status === "failing" || standing.status === "stale"
      ? t(`status_why.${keyOf(standing.status)}`)
      : null;
  const next =
    copy.next.kind === "date"
      ? isoDay(copy.next.at)
      : copy.next.kind === "now"
        ? t("copies.due_now")
        : copy.next.kind === "after_update"
          ? t("copies.after_update")
          : t("copies.not_scheduled");
  return (
    <tr>
      <td className={TD}>
        <b className="font-semibold">{t(`location.${keyOf(copy.locationType)}`)}</b>
        <span className="block break-all font-mono text-xs text-stone-600">{copy.locator}</span>
      </td>
      <td className={TD}>{t(`role.${copy.role}`)}</td>
      <td className={TD}>{t(`copy_state.${copy.state}`)}</td>
      <td className={`${TD} font-mono`}>{copy.headVersionSeen === null ? t("copies.head_seen_none") : `v${copy.headVersionSeen}`}</td>
      <td className={TD}>
        {latestCheck ? (
          <>
            <span className="font-mono">{isoDay(latestCheck.occurredAt)}</span>
            <span className={HELP}>
              {latestCheck.method ? t(`method.${keyOf(latestCheck.method)}`) : "—"}
              <br />
              {latestCheck.hashedScope === "head_version" ? t("scope.head_version") : t("scope.full")}
            </span>
          </>
        ) : (
          <span className="font-mono">{t("copies.never")}</span>
        )}
      </td>
      <td className={`${TD} ${copy.next.kind === "date" || copy.next.kind === "now" ? "font-mono" : ""}`}>{next}</td>
      <td className={TD}>
        <FixityBadge status={standing.status} />
        <span className={HELP}>
          {help}
          {why ? ` ${why}` : null}
        </span>
      </td>
    </tr>
  );
}

// @version v0.11.0
