/**
 * Open Threads
 *
 * This route lists the comment threads on records that nobody has
 * resolved yet: one row a thread, with its record, the words it opens
 * with, who started it, its replies and its last comment. It changes
 * nothing; the thread is answered on its record's Comments page.
 *
 * Who sees what: staff see the threads of the workspace on the types of
 * record whose pages they can open, and a federation's stewards also
 * those of its other workspaces on the records it shares. Volunteers are
 * refused (403), and the page does not exist in a workspace without the
 * work system. The loader lives in `app/lib/open-threads.server.ts`.
 *
 * @version v0.12.0
 */
import { Form, Link, useSubmit } from "react-router";
import { useTranslation } from "react-i18next";
import { Pager } from "../components/ui/pager";
import { heading, pageMeta } from "../lib/page-title";
import { useFormatters } from "../lib/use-formatters";
import type { Route } from "./+types/_auth.comentarios";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("threads:list.title"));
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { loadOpenThreads } = await import("../lib/open-threads.server");
  return loadOpenThreads(request, context as any);
}

const COLUMNS = ["record", "thread", "author", "replies", "last"] as const;

export default function OpenThreadsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("threads");
  const { formatIsoDateTime } = useFormatters();
  const submit = useSubmit();
  const { rows, total, page, pageSize, types, type } = loaderData;
  return (
    <div className="mx-auto max-w-[96rem]">
      <h1 className="font-serif text-3xl font-semibold text-stone-700">{t("list.title")}</h1>
      <p className="mt-1 max-w-3xl font-serif text-15 text-stone-600">{t("list.intro")}</p>
      {/* Keyed on the filter in the address, so going back shows it as it was. */}
      <Form method="get" key={type} className="mb-4 mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-1.5 font-sans text-sm text-stone-600">
          {t("list.type")}
          <select
            name="type"
            defaultValue={type}
            onChange={(e) => submit(e.currentTarget.form)}
            className="rounded-md border border-stone-300 bg-white py-1 pl-2 pr-7 font-sans text-sm text-stone-800 focus:border-indigo focus:ring-indigo"
          >
            <option value="">{t("list.all_types")}</option>
            {types.map((k) => (
              <option key={k} value={k}>
                {t(`type.${k}`)}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="rounded-lg border border-stone-300 bg-white px-3 py-1 font-sans text-sm font-semibold text-indigo hover:bg-stone-50">
          {t("list.apply")}
        </button>
      </Form>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-stone-200 px-4 py-8 text-center font-sans text-sm text-stone-500">{type === "" ? t("list.empty") : t("list.empty_filtered")}</p>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-stone-200">
            <table className="w-full min-w-[56rem] text-left font-sans text-sm">
              <thead>
                <tr className="border-b border-stone-200 bg-stone-50 text-xs font-semibold text-stone-600">
                  {COLUMNS.map((c) => (
                    <th key={c} scope="col" className="px-4 py-3">
                      {t(`column.${c}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-stone-200 align-top last:border-b-0">
                    <th scope="row" className="max-w-xs px-4 py-3 font-normal">
                      <Link to={r.href} className="font-serif text-15 font-semibold text-indigo hover:underline">
                        {r.name}
                      </Link>
                      <span className="mt-0.5 block text-xs text-stone-500">
                        {t(`type.${r.type}`)} {r.code && <span className="break-all font-mono text-11">{r.code}</span>}
                      </span>
                    </th>
                    <td className="max-w-md px-4 py-3 text-stone-700">
                      {r.opening}
                      {r.workspace && <span className="mt-0.5 block text-xs text-stone-500">{t("workspace", { name: r.workspace })}</span>}
                    </td>
                    <td className="px-4 py-3 text-stone-700">{r.author ?? "—"}</td>
                    <td className="px-4 py-3 text-stone-700">{r.replies}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-13 text-stone-600">{formatIsoDateTime(r.lastAt).slice(0, 16)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={page} pageSize={pageSize} total={total} makeHref={(p) => `?${new URLSearchParams({ ...(type === "" ? {} : { type }), page: String(p) })}`} />
        </>
      )}
    </div>
  );
}

// @version v0.12.0
