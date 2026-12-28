/**
 * Digitization — Collections
 *
 * This page lists, at `/admin/capture/collections`, the levels of the
 * archive whose settings the captured volumes below them are processed
 * with, each with its volumes, its settings and its sample, and then the
 * captured volumes no level gives settings to, which cannot be
 * processed. The rows come from `loadCollections`
 * (`lib/pipeline/collections.server.ts`).
 *
 * The tenant must have the digitization capability (a bare 404
 * otherwise), and the page is for those who work in capture, as Volumes
 * is (a bare 403 otherwise). A steward of the lead federation, in a
 * workspace with the media pipeline, gives a level its settings
 * (`SettingsDialog`), takes volumes out of a sample and passes it;
 * everyone else reads the page without those buttons, and the action
 * answers them with a 403. The sample's volumes are chosen on Volumes,
 * by processing them.
 *
 * @version v0.12.0
 */
import { useState } from "react";
import { Link, useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { tenantContext, userContext } from "../context";
import { hasCapability, requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";
import { pageMeta, heading } from "../lib/page-title";
import { useFormatters } from "../lib/use-formatters";
import { CapturePageHeader } from "../components/capture/capture-parts";
import { SettingsDialog, type SettingsDialogProps } from "../components/capture/settings-dialog";
import type { CollectionCard, CollectionsAnswer } from "../lib/pipeline/collections.server";
import type { Route } from "./+types/_auth.admin.capture.collections";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("capture:collections.title"));
}

export async function loader({ context }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { captureAccess } = await import("~/lib/capture/screens.server");
  const { loadCollections } = await import("~/lib/pipeline/collections.server");
  const { isMediaPipelineLead } = await import("~/lib/pipeline/access.server");
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const access = await captureAccess(db, tenant, user);
  if (!access.worker) throw new Response(null, { status: 403 });
  return {
    ...(await loadCollections(db, tenant.id, env.PIPELINE_SCRIPT_VERSION ?? "")),
    steward: hasCapability(tenant, "media_pipeline") && (await isMediaPipelineLead(db, tenant, user)),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { requireMediaPipelineAccess } = await import("~/lib/pipeline/access.server");
  const { collectionsAction } = await import("~/lib/pipeline/collections.server");
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  await requireMediaPipelineAccess(db, tenant, user);
  const deps = { db, now: () => Date.now(), newId: () => crypto.randomUUID(), scriptVersion: env.PIPELINE_SCRIPT_VERSION ?? "" };
  return collectionsAction(deps, tenant, user, await request.formData());
}

const SMALL = "inline-flex h-9 items-center rounded-md border border-stone-200 bg-white px-3 text-[13px] font-semibold text-indigo hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50";

export default function CollectionsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("capture");
  const { formatNumber } = useFormatters();
  const { cards, levels, unset, steward } = loaderData;
  const [dialog, setDialog] = useState<Omit<SettingsDialogProps, "onClose"> | null>(null);
  const [close] = useState(() => () => setDialog(null));
  const counts = (volumes: number, pages: number) =>
    `${t("collections.volumes", { count: volumes, n: formatNumber(volumes) })}, ${t("collections.pages", { count: pages, n: formatNumber(pages) })}`;

  return (
    <div className="mx-auto max-w-5xl px-2 py-6">
      <CapturePageHeader title={t("collections.title")} intro={t("collections.intro")} />
      {cards.length === 0 && unset.volumes === 0 ? <p className="mt-6 font-sans text-sm text-stone-600">{t("collections.empty")}</p> : null}
      <ul className="mt-6 space-y-4">
        {cards.map((c) => (
          <Card
            key={c.descriptionId}
            card={c}
            counts={counts(c.volumes, c.pages)}
            steward={steward}
            onChange={() =>
              setDialog({
                provenance: c.code,
                present: { bound: c.bound, background: c.background },
                choices: [{ id: c.descriptionId, title: c.title, code: c.code, ...c.affected }, ...levels.filter((l) => l.under === c.descriptionId)],
              })
            }
          />
        ))}
        {unset.volumes > 0 ? (
          <li className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border border-stone-200 bg-white px-5 py-4 font-sans text-sm text-stone-700">
            <div className="min-w-0 flex-1">
              <h2 className="font-semibold text-indigo">{t("collections.none")}</h2>
              <p className="mt-0.5">{counts(unset.volumes, unset.pages)}</p>
              <p className="mt-1 text-[13px] text-stone-600">
                {t("collections.none_hint")}{" "}
                <Link to="/admin/capture/volumes?collection=none" className="font-semibold text-indigo hover:underline">
                  {t("collections.see_volumes")}
                </Link>
              </p>
            </div>
            {steward ? (
              <button
                type="button"
                className={SMALL}
                onClick={() =>
                  setDialog({
                    provenance: t("collections.volumes", { count: unset.volumes, n: formatNumber(unset.volumes) }),
                    present: null,
                    choices: levels.filter((l) => l.under === null),
                  })
                }
              >
                {t("collections.choose")}
              </button>
            ) : null}
          </li>
        ) : null}
      </ul>
      {dialog ? <SettingsDialog {...dialog} onClose={close} /> : null}
    </div>
  );
}

function Card({ card, counts, steward, onChange }: { card: CollectionCard; counts: string; steward: boolean; onChange: () => void }) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  const fetcher = useFetcher<CollectionsAnswer>();
  const busy = fetcher.state !== "idle";
  const checked = card.sample.filter((v) => v.checked).length;
  const send = (body: Record<string, string>) => void fetcher.submit({ ...body, declarationId: card.declarationId }, { method: "post", action: "/admin/capture/collections" });
  const refused = !busy && fetcher.data?.ok === false ? fetcher.data.reason ?? "" : null;
  const settings = [t(card.bound ? "collections.bound" : "collections.flat"), t(`collections.line.${card.background}`), t(`collections.line.${card.material}`)].join(" · ");
  let sample: string;
  if (card.passedAt !== null) sample = t("collections.passed", { date: formatDate(card.passedAt) });
  else if (card.sample.length === 0) sample = t("collections.sample_empty");
  else if (checked === card.sample.length) sample = t("collections.sample_checked", { count: checked });
  else sample = t("collections.sample_some", { count: card.sample.length, checked });
  return (
    <li className="rounded-lg border border-stone-200 bg-white px-5 py-4 font-sans text-sm text-stone-700">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-[13px] text-indigo">{card.code}</p>
          <h2 className="font-serif text-lg font-semibold text-indigo">{card.title}</h2>
          <p className="mt-0.5">
            <Link to={`/admin/capture/volumes?collection=${encodeURIComponent(card.descriptionId)}`} className="hover:underline">
              {counts}
            </Link>
          </p>
          <p className="mt-2">{settings}</p>
          <p className="mt-0.5 text-stone-600">{sample}</p>
          {card.newRunner ? <p className="mt-0.5 text-stone-600">{t("collections.new_runner")}</p> : null}
        </div>
        {steward ? (
          <div className="flex items-center gap-2">
            <button type="button" className={SMALL} onClick={onChange}>
              {t("collections.change")}
            </button>
            {card.passedAt === null && card.sample.length > 0 ? (
              <button
                type="button"
                disabled={busy || checked < card.sample.length}
                onClick={() => send({ _action: "pass" })}
                className="inline-flex h-9 items-center rounded-md bg-indigo px-3 text-[13px] font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("collections.pass")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {card.passedAt === null && card.sample.length > 0 ? (
        <details className="mt-3 border-t border-stone-100 pt-3">
          <summary className="cursor-pointer text-[13px] font-semibold text-indigo">{t("collections.sample_volumes")}</summary>
          <ul className="mt-2 space-y-1">
            {card.sample.map((v) => (
              <li key={v.id} className="flex items-center gap-3">
                <span className="font-mono text-[13px] text-indigo">{v.code}</span>
                <span className="text-[13px] text-stone-600">{t(v.checked ? "collections.checked" : "collections.not_checked")}</span>
                {steward && card.sample.length > 1 ? (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t("collections.remove_one", { code: v.code })}
                    onClick={() => send({ _action: "remove", volumeId: v.id })}
                    className="text-[13px] font-semibold text-indigo hover:underline disabled:opacity-50"
                  >
                    {t("collections.remove")}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {refused !== null ? (
        <p role="alert" className="mt-2 text-[13px] text-madder-deep">
          {t(`collections.refused.${["not_checked", "changed", "last_volume"].includes(refused) ? refused : "failed"}`)}
        </p>
      ) : null}
    </li>
  );
}

// @version v0.12.0
