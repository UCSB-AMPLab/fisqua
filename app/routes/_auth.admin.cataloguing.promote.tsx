/**
 * Create Descriptions Page
 *
 * This page creates catalogue descriptions from a volume's approved
 * entries ("Create descriptions"; the code keeps the name "promote").
 * It has two forms, both served from `app/lib/promote/page.server.ts`,
 * which the loader and the action import when they run:
 *
 *   - With `?task=`, it is a description creation task's page, open to
 *     the task's doer and reviewer, whoever may assign it, and records
 *     admins and workspace admins. A task bar sits at the top. The doer
 *     sees the task's entries with the reference-code pattern and the
 *     code fields, and submits them for review; the reviewer sees the
 *     descriptions to be created, each with its new code and the number
 *     of fields carried over, under the parent description, and
 *     approves, edits the codes and approves, or sends the task back.
 *     Approving creates the descriptions; their manifests are written
 *     right after, and any that could not be written are counted on the
 *     page with a button to write them again.
 *   - Without a task, it is the workspace's view of description creation,
 *     for records admins and workspace admins: the open description
 *     creation tasks, the volumes with approved entries and a link to the
 *     Pendientes of a project holding each in which the person may assign
 *     cataloguing work, where the task is made, the approved entries with
 *     no type, per volume, with the reason, and the manifests still to
 *     be written, a page at a time with how many there are in all, each
 *     with the reason its last write was not made, and a button to create
 *     them all, whatever page is shown. With the work system off, only the
 *     manifests are shown.
 *     Descriptions are created only through a task.
 *
 * Every move is posted to this route's action as an `_action`.
 *
 * The route sits outside the cataloguing admin layout, whose gate
 * admits cataloguing admins only; the page server's own checks decide
 * who opens it, and each answers 404 to anyone else.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useFetcher } from "react-router";
import { PromotionTable } from "../components/promote/promotion-table";
import { Pager } from "../components/ui/pager";
import { RefCodePattern } from "../components/promote/ref-code-pattern";
import { PromotionTaskBar, PromotionReview, PendingManifests, PromoteRefused, RefusedLinkRoles, type MoveAnswer } from "../components/promote/promotion-task";
import type { Route } from "./+types/_auth.admin.cataloguing.promote";
import type { PromotionTaskView, PromoteWorkspaceView } from "../lib/promote/page.server";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("promote:heading.title"));
}

export async function loader({ context, request }: Route.LoaderArgs) {
  const { loadPromotionTask, loadPromotePage } = await import("../lib/promote/page.server");
  const taskId = new URL(request.url).searchParams.get("task");
  if (taskId) return { mode: "task" as const, ...(await loadPromotionTask(context as any, taskId)) };
  return { mode: "workspace" as const, ...(await loadPromotePage(request, context as any)) };
}

export async function action({ context, request }: Route.ActionArgs) {
  const { promotePageAction } = await import("../lib/promote/page.server");
  return promotePageAction(request, context as any);
}

/** Codes `prefix001`, `prefix002`, … for the entries given, in order, from `start`. */
function patternCodes(ids: readonly string[], prefix: string, start: number, current: Record<string, string>) {
  const out = { ...current };
  ids.forEach((id, i) => {
    out[id] = `${prefix}${String(start + i).padStart(3, "0")}`;
  });
  return out;
}

// ---------------------------------------------------------------------------
// A task's page
// ---------------------------------------------------------------------------

function TaskPage({ data }: { data: PromotionTaskView }) {
  const { t } = useTranslation(["promote", "queries"]);
  const { task, entries } = data;
  const move = useFetcher<MoveAnswer>();
  const held = new Map((task.result?.entries ?? []).map((e) => [e.id, e.referenceCode]));
  const [selected, setSelected] = useState<Set<string>>(new Set(task.result ? task.result.entries.map((e) => e.id) : entries.map((e) => e.id)));
  const [codes, setCodes] = useState<Record<string, string>>(Object.fromEntries(held));
  const [pattern, setPattern] = useState<string>(task.result?.pattern ?? "");
  const ready = entries.filter((e) => e.status === "approved" && !e.promotedDescriptionId);
  const rows = (list: typeof entries) =>
    list.map((e) => ({ id: e.id, title: e.title, startPage: e.startPage, endPage: e.endPage, parentId: e.parentId, promotedDescriptionId: e.promotedDescriptionId }));
  const chosen = ready.filter((e) => selected.has(e.id));
  const complete = chosen.length > 0 && chosen.every((e) => (codes[e.id] ?? "").trim() !== "");

  const submit = () =>
    move.submit(
      {
        _action: "task_submit",
        taskId: task.id,
        writeId: task.writeId,
        pattern,
        entries: JSON.stringify(chosen.map((e) => ({ id: e.id, referenceCode: codes[e.id] ?? "" }))),
      },
      { method: "post" },
    );

  return (
    <div className="space-y-6">
      <PromotionTaskBar data={data} />
      <div>
        <h1 className="font-display text-4xl font-semibold text-stone-700">{t("promote:heading.title")}</h1>
        {data.volume && (
          <p className="mt-1 font-serif text-lg text-indigo">
            {data.volume.name} <span className="ml-2 font-mono text-xs text-stone-500">{data.volume.referenceCode}</span>
          </p>
        )}
      </div>
      <PendingManifests count={data.pendingManifests} taskId={task.id} mayRetry={task.may.retry} />
      <RefusedLinkRoles entries={entries} />

      {task.may.answer ? (
        <div>
          <RefCodePattern
            onApply={(prefix, start) => {
              setPattern(prefix);
              setCodes((c) => patternCodes(chosen.map((e) => e.id), prefix, start, c));
            }}
          />
          <PromotionTable
            entries={rows(ready)}
            alreadyPromoted={rows(entries.filter((e) => !!e.promotedDescriptionId))}
            selectedIds={selected}
            referenceCodes={codes}
            onToggle={(id) =>
              setSelected((s) => {
                const next = new Set(s);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            onToggleAll={() => setSelected((s) => (ready.every((e) => s.has(e.id)) ? new Set() : new Set(ready.map((e) => e.id))))}
            onRefCodeChange={(id, code) => setCodes((c) => ({ ...c, [id]: code }))}
          />
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-stone-200 pt-4">
            <p className="mr-auto font-sans text-13 text-stone-600">{task.may.appliesOnSubmit ? t("promote:submitApplies") : t("promote:reviewFirstLine")}</p>
            <button
              type="button"
              disabled={move.state !== "idle" || !complete}
              onClick={submit}
              className="inline-flex h-11 items-center rounded-lg bg-indigo px-5 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:opacity-40"
            >
              {t("queries:submitForReview")}
            </button>
          </div>
          <PromoteRefused answer={move.data} titleOf={(id) => entries.find((e) => e.id === id)?.title ?? id} />
        </div>
      ) : (
        <PromotionReview data={data} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The workspace's view
// ---------------------------------------------------------------------------

type WorkspaceData = PromoteWorkspaceView;

function WorkspacePage({ data }: { data: WorkspaceData }) {
  const { t } = useTranslation(["promote", "work"]);
  const section = "font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500";
  return (
    <div className="space-y-8">
      <h1 className="font-display text-4xl font-semibold text-stone-700">{t("promote:heading.title")}</h1>

      {data.workSystem && (
        <>
      <section>
        <h2 className={section}>{t("promote:workspace.tasks")}</h2>
        {data.tasks.length === 0 ? (
          <p className="mt-2 font-sans text-sm text-stone-500">{t("promote:workspace.noTasks")}</p>
        ) : (
          <ul className="mt-2 divide-y divide-stone-100 rounded-md border border-stone-200">
            {data.tasks.map((task) => (
              <li key={task.id} className="flex items-center gap-3 px-3 py-2">
                <Link to={`/admin/cataloguing/promote?task=${task.id}`} className="min-w-0 flex-1 truncate font-serif text-indigo hover:underline">
                  {task.volume ?? t("work:kind.cataloguing.promotion")}
                </Link>
                <span className="font-sans text-xs text-stone-600">{t(`work:state.${task.state}`)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className={section}>{t("promote:workspace.volumes")}</h2>
        {data.volumes.length === 0 ? (
          <p className="mt-2 font-sans text-sm text-stone-500">{t("promote:volume.empty")}</p>
        ) : (
          <ul className="mt-2 divide-y divide-stone-100 rounded-md border border-stone-200">
            {data.volumes.map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1 font-serif text-indigo">
                  {v.name} <span className="ml-1 font-mono text-xs text-stone-500">{v.referenceCode}</span>
                </span>
                <span className="font-mono text-xs text-stone-600">{t("promote:approved_entries", { count: v.promotableCount })}</span>
                {v.projectId && (
                  <Link to={`/projects/${v.projectId}/pendientes?promote=${encodeURIComponent(v.id)}`} className="font-sans text-sm font-semibold text-indigo hover:underline">
                    {t("promote:makeTask")}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {data.untyped.length > 0 && (
        <section>
          <h2 className={section}>{t("promote:untyped.heading")}</h2>
          <p className="mt-1 font-sans text-13 text-stone-600">{t("promote:untyped.line")}</p>
          <ul className="mt-2 divide-y divide-stone-100 rounded-md border border-stone-200">
            {data.untyped.map((v) => (
              <li key={v.volumeId} className="px-3 py-2">
                <p className="font-serif text-indigo">
                  {v.name} <span className="ml-1 font-mono text-xs text-stone-500">{v.referenceCode}</span>
                </p>
                <ul className="mt-1 space-y-0.5">
                  {v.entries.map((e) => (
                    <li key={e.id} className="flex items-center gap-3 font-sans text-13 text-stone-700">
                      <span className="font-mono text-xs text-stone-500">{t("promote:untyped.page", { page: e.startPage })}</span>
                      <span className="min-w-0 flex-1 truncate font-serif">{e.title ?? ""}</span>
                      <span className="text-xs text-stone-600">{t("promote:untyped.reason")}</span>
                    </li>
                  ))}
                </ul>
                {v.total > v.pageSize && (
                  <Pager page={v.page} pageSize={v.pageSize} total={v.total} makeHref={(p) => `?untypedVolume=${encodeURIComponent(v.volumeId)}&untypedPage=${p}`} />
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

        </>
      )}

      <section>
        <h2 className={section}>{t("promote:workspace.toWrite")}</h2>
        {data.pendingTotal === 0 ? (
          <p className="mt-2 font-sans text-sm text-stone-500">{t("promote:workspace.noneToWrite")}</p>
        ) : (
          <>
            <ul className="mt-2 divide-y divide-stone-100 rounded-md border border-stone-200">
              {data.pending.map((p) => (
                <li key={p.descriptionId} className="flex items-center gap-3 px-3 py-2">
                  <span className="font-mono text-13 text-stone-700">{p.referenceCode}</span>
                  <span className="min-w-0 flex-1 truncate font-serif text-indigo">{p.title}</span>
                  {p.lastError && <span className="font-sans text-xs text-saffron-deep">{t(`promote:pendingReason.${p.lastError}`)}</span>}
                  {data.workSystem && p.taskId && (
                    <Link to={`/admin/cataloguing/promote?task=${p.taskId}`} className="font-sans text-xs text-indigo hover:underline">
                      {t("work:kind.cataloguing.promotion")}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
            {data.pendingTotal > data.pendingPageSize && (
              <Pager page={data.pendingPage} pageSize={data.pendingPageSize} total={data.pendingTotal} makeHref={(p) => `?page=${p}`} />
            )}
            <div className="mt-3">
              <PendingManifests count={data.pendingTotal} mayRetry />
            </div>
          </>
        )}
      </section>
    </div>
  );
}

export default function PromotePage({ loaderData }: Route.ComponentProps) {
  return (
    <div className="mx-auto max-w-7xl px-8 py-8">
      {loaderData.mode === "task" ? <TaskPage data={loaderData as PromotionTaskView & { mode: "task" }} /> : <WorkspacePage data={loaderData as WorkspaceData} />}
    </div>
  );
}

// @version v0.12.0
