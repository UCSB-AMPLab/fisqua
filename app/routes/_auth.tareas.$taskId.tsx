/**
 * A query task's page
 *
 * This route is the page of a reading or name-form query, the task the
 * query's card links to. From top to bottom it shows the kind and
 * state, the passage asked about (or the record) and the question; the
 * record and field, with the value as it stands and the doubtful
 * passage tinted indigo; the evidence: the crops in the page, each of
 * which opens the page viewer beside it at its box
 * (`../components/viewer/canvas-viewer.tsx`), and the HTR lines; the
 * filer's reading; and, after the evidence and labelled as not part of
 * it, the filer's recommendation.
 *
 * Under them is what the person may do, as the loader says:
 *
 *   - take a task from the backlog;
 *   - rule on a task given to them: the ruling form for the kind, an
 *     optional note, and the submit button. A Reviewer whose ruling is
 *     applied without review confirms first, in the house dialog in
 *     neutral indigo. When other open queries share the task's group,
 *     the same ruling can be submitted for all of them at once. The doer
 *     or whoever assigned it may release it to the backlog, with a note;
 *   - review a proposed ruling: the field now and after the change, side
 *     by side, then Approve, Edit and approve (the form, prefilled, and a
 *     required note) and Send back (a required note); and, in a group,
 *     approve every query in review at once.
 *
 * A passage selected in a target's value raises another query on the
 * same record (`RaiseQueryArea`), so a volunteer working on a query can
 * raise one on the record their task covers.
 *
 * The notes the moves carried are listed under it: a query has no
 * comment thread, so they carry the exchange. Every page says how the
 * catalogue is changed: by a change that cites the task, and for an
 * approved name form also from the page itself (`ApplyRuling`), where an
 * administrator of the area reviews every change, starts the run and
 * reads how many records it changed.
 *
 * A possible duplicate's task has a page of its own on this address
 * (`PairTaskPageView`), as has a record proposal, where the stewards
 * review it (`ProposalTaskPageView`), and the follow-up of a comment
 * thread on a record (`FollowUpTaskPageView`), and a heading from a
 * subject index (`HeadingTaskPageView`); a split task's is the split page, and a
 * description creation task's is the Create descriptions page; the
 * loader sends the person to either. The loader and the action dispatch by kind
 * in `app/lib/tasks/authority-task-page.server.ts`; a query's live in
 * `app/lib/queries/page.server.ts`.
 *
 * @version v0.12.0
 */
import { useCallback, useState } from "react";
import { useFetcher } from "react-router";
import { ChangeReviewer } from "../components/work/change-reviewer";
import { useTranslation } from "react-i18next";
import type { Route } from "./+types/_auth.tareas.$taskId";
import { pageMeta, heading } from "../lib/page-title";
import { accessRefusalKey } from "../lib/access-refusal";
import type { QueryTaskPage } from "../lib/queries/page.server";
import { PassageValue } from "../components/queries/passage-value";
import { CropFigure } from "../components/queries/crop-figure";
import { BeforeAfter } from "../components/queries/before-after";
import { ApplyRuling } from "../components/queries/apply-ruling";
import { outcomeKey, type ReadingOutcome } from "../components/queries/outcome-rows";
import {
  NameFormRulingForm,
  ReadingRulingForm,
  rulingPreview,
  type NameFormRulingValue,
  type PageTarget,
  type ReadingRulingValue,
} from "../components/queries/ruling-form";
import { CanvasViewer } from "../components/viewer/canvas-viewer";
import { RaiseQueryArea, type RaiseRecord } from "../components/queries/raise-query";
import { DismissDialog } from "../components/admin/dismiss-dialog";
import type { PairTaskPage } from "../lib/tasks/authority-task-page.server";
import { PairTaskPageView } from "../components/work/pair-task-page";
import type { ProposalTaskPage } from "../lib/tasks/proposal-page.server";
import { ProposalTaskPageView } from "../components/work/proposal-task-page";
import type { FollowUpTaskPage } from "../lib/tasks/follow-up-page.server";
import { FollowUpTaskPageView } from "../components/work/follow-up-task-page";
import type { HeadingTaskPage } from "../lib/tasks/heading-page.server";
import { HeadingTaskPageView } from "../components/work/heading-task-page";

export function meta(args: Route.MetaArgs) {
  const page = (args.data as { page?: string } | undefined)?.page;
  return pageMeta(args, heading(page === "pair" ? "work:kind.authorities.duplicate-pair" : page === "proposal" ? "work:kind.authorities.proposal" : page === "follow-up" ? "work:kind.records.follow-up" : page === "heading" ? "work:kind.authorities.heading" : "queries:pageTitle"));
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { loadTaskPage } = await import("../lib/tasks/authority-task-page.server");
  return loadTaskPage(request, context as any, params.taskId);
}

export async function action({ request, context, params }: Route.ActionArgs) {
  const { taskPageAction } = await import("../lib/tasks/authority-task-page.server");
  return taskPageAction(request, context as any, params.taskId);
}

type Ruling = ReadingRulingValue | NameFormRulingValue;
type ActionResult = { ok: boolean; reason?: string; leftOut?: number; yourReview?: number };

const eyebrow = "font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500";
const buttonPrimary =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const buttonQuiet =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const textarea =
  "mt-1.5 h-20 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className={`${eyebrow} mb-2 flex items-center gap-3 after:h-px after:flex-1 after:bg-stone-200 after:content-['']`}>{title}</h2>
      {children}
    </section>
  );
}

function RulingSummary({ data, ruling }: { data: QueryTaskPage; ruling: Ruling }) {
  const { t } = useTranslation("queries");
  const targets = data.targets as PageTarget[];
  const shown = ruling.outcome === "name-form" ? targets : targets.slice(0, 1);
  return (
    <div>
      {ruling.outcome !== "name-form" && <p className="font-sans text-sm font-semibold text-indigo">{t(outcomeKey(ruling.outcome as ReadingOutcome))}</p>}
      {ruling.outcome === "not-settled" && <p className="mt-1 whitespace-pre-wrap font-serif text-15 text-stone-800">{ruling.note}</p>}
      {ruling.outcome !== "not-settled" &&
        shown.map((target) => {
          const { before, after, mark } = rulingPreview(target, ruling, data.applied);
          return (
            <div key={`${target.referenceCode} ${target.field} ${target.entityCode ?? ""}`} className="mt-3">
              <p className="font-sans text-13 text-stone-600">
                <span className="font-mono">{target.referenceCode}</span> · {t(target.labelKey)}
              </p>
              <BeforeAfter before={before} passage={target.passage} after={after} afterMark={mark} />
            </div>
          );
        })}
    </div>
  );
}

function RulingEditor({ data, initial, onRuling }: { data: QueryTaskPage; initial: Ruling | null; onRuling: (r: Ruling | null) => void }) {
  const targets = data.targets as PageTarget[];
  const recommendation = data.recommendation as { ruling: string; text?: string } | null;
  if (data.queryKind === "name-form") {
    return <NameFormRulingForm targets={targets} initial={initial as NameFormRulingValue | null} onRuling={onRuling} />;
  }
  return <ReadingRulingForm target={targets[0]} isDate={data.isDate} initial={initial as ReadingRulingValue | null} recommendation={recommendation} onRuling={onRuling} />;
}

function Refusal({ result }: { result: ActionResult | undefined }) {
  const { t } = useTranslation("queries");
  if (!result || result.ok) return null;
  const known = ["not_allowed", "note_required", "invalid_result", "changed", "steward_required"];
  return <p className="mt-3 font-sans text-sm text-stone-800">{t(accessRefusalKey(result.reason) ?? (known.includes(result.reason ?? "") ? `error_${result.reason}` : "error_failed"))}</p>;
}

function DoerActions({ data }: { data: QueryTaskPage }) {
  const { t } = useTranslation("queries");
  const fetcher = useFetcher<ActionResult>();
  const [ruling, setRuling] = useState<Ruling | null>(null);
  const [note, setNote] = useState("");
  const [releaseNote, setReleaseNote] = useState("");
  const [confirm, setConfirm] = useState<null | "submit" | "group_rule">(null);
  const onRuling = useCallback((r: Ruling | null) => setRuling(r), []);
  const busy = fetcher.state !== "idle";
  const initial = data.task.state === "sent_back" ? (data.result as Ruling | null) : null;

  const send = (intent: "submit" | "group_rule") =>
    fetcher.submit({ intent, writeId: data.task.writeId, result: JSON.stringify(ruling), note }, { method: "post" });
  const ask = (intent: "submit" | "group_rule") => (data.reviewWaived ? setConfirm(intent) : send(intent));

  return (
    <Section title={t("rulingHeading")}>
      <RulingEditor data={data} initial={initial} onRuling={onRuling} />
      <label className="mt-4 block font-sans text-13 font-semibold text-stone-700" htmlFor="ruling-submit-note">
        {t("rulingNoteOptional")}
      </label>
      <textarea id="ruling-submit-note" className={textarea} placeholder={t("rulingNoteOptionalPlaceholder")} value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-xl font-sans text-13 text-stone-600">{data.reviewWaived ? null : t("rulingReviewed")}</p>
        <div className="flex flex-wrap gap-2">
          {data.group.open > 1 && (
            <button type="button" className={buttonQuiet} disabled={!ruling || busy} onClick={() => ask("group_rule")}>
              {t("groupRule", { count: data.group.open })}
            </button>
          )}
          <button type="button" className={buttonPrimary} disabled={!ruling || busy} onClick={() => ask("submit")}>
            {data.reviewWaived ? t("submitRuling") : t("submitForReview")}
          </button>
        </div>
      </div>
      {data.group.open > 1 && <p className="mt-2 font-sans text-13 text-stone-500">{t("groupHint")}</p>}
      {fetcher.data?.ok && (fetcher.data.leftOut ?? 0) > 0 && <p className="mt-2 font-sans text-sm text-stone-700">{t("groupLeftOut", { count: fetcher.data.leftOut })}</p>}
      {fetcher.data?.ok && (fetcher.data.yourReview ?? 0) > 0 && <p className="mt-2 font-sans text-sm text-stone-700">{t("groupLeftOutYourReview", { count: fetcher.data.yourReview })}</p>}
      <Refusal result={fetcher.data} />
      {data.may.release && (
        <div className="mt-6 border-t border-stone-200 pt-4">
          <label className="block font-sans text-13 font-semibold text-stone-700" htmlFor="release-note">
            {t("releaseNoteLabel")}
          </label>
          <textarea id="release-note" className={textarea} value={releaseNote} onChange={(e) => setReleaseNote(e.target.value)} />
          <p className="mt-1 font-sans text-13 text-stone-500">{t("releaseNoteHint")}</p>
          <button
            type="button"
            className={`${buttonQuiet} mt-2`}
            disabled={!releaseNote.trim() || busy}
            onClick={() => fetcher.submit({ intent: "release", writeId: data.task.writeId, note: releaseNote }, { method: "post" })}
          >
            {t("release")}
          </button>
        </div>
      )}
      {confirm && (
        <DismissDialog
          tone="neutral"
          title={t("reviewWaivedTitle")}
          body={t(data.queryKind === "name-form" ? "reviewWaivedBodyNameForm" : "reviewWaivedBody")}
          confirmLabel={t("reviewWaivedConfirm")}
          reasonPlaceholder={t("rulingNoteOptionalPlaceholder")}
          reasonLabel={t("rulingNoteOptional")}
          pending={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={(reason) => {
            const intent = confirm;
            setConfirm(null);
            fetcher.submit({ intent, writeId: data.task.writeId, result: JSON.stringify(ruling), note: reason || note }, { method: "post" });
          }}
        />
      )}
    </Section>
  );
}

function ReviewerActions({ data }: { data: QueryTaskPage }) {
  const { t } = useTranslation("queries");
  const fetcher = useFetcher<ActionResult>();
  const [mode, setMode] = useState<null | "edit" | "send_back">(null);
  const [ruling, setRuling] = useState<Ruling | null>(null);
  const [note, setNote] = useState("");
  const onRuling = useCallback((r: Ruling | null) => setRuling(r), []);
  const busy = fetcher.state !== "idle";
  const submit = (fields: Record<string, string>) => fetcher.submit({ writeId: data.task.writeId, ...fields }, { method: "post" });
  return (
    <div className="mt-5">
      {mode === "edit" && (
        <div className="rounded-lg border border-stone-200 bg-white p-4">
          <RulingEditor data={data} initial={data.result as Ruling} onRuling={onRuling} />
        </div>
      )}
      {mode && (
        <>
          <label className="mt-4 block font-sans text-13 font-semibold text-stone-700" htmlFor="review-note">
            {mode === "edit" ? t("editNoteLabel") : t("sendBackNoteLabel")}
          </label>
          <textarea id="review-note" className={textarea} value={note} onChange={(e) => setNote(e.target.value)} />
        </>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        {mode === null && (
          <>
            <button type="button" className={buttonPrimary} disabled={busy} onClick={() => submit({ intent: "approve" })}>
              {t("approve")}
            </button>
            <button type="button" className={buttonQuiet} disabled={busy} onClick={() => setMode("edit")}>
              {t("editApprove")}
            </button>
            <button type="button" className={buttonQuiet} disabled={busy} onClick={() => setMode("send_back")}>
              {t("sendBack")}
            </button>
            {data.group.inReview > 1 && (
              <button type="button" className={buttonQuiet} disabled={busy} onClick={() => submit({ intent: "group_approve", writeIds: JSON.stringify(Object.fromEntries(data.group.inReviewTasks.map((x) => [x.id, x.writeId]))) })}>
                {t("groupApprove", { count: data.group.inReview })}
              </button>
            )}
          </>
        )}
        {mode === "edit" && (
          <button
            type="button"
            className={buttonPrimary}
            disabled={busy || !ruling || !note.trim()}
            onClick={() => submit({ intent: "edit", result: JSON.stringify(ruling), note })}
          >
            {t("editApprove")}
          </button>
        )}
        {mode === "send_back" && (
          <button type="button" className={buttonPrimary} disabled={busy || !note.trim()} onClick={() => submit({ intent: "send_back", note })}>
            {t("sendBack")}
          </button>
        )}
        {mode && (
          <button type="button" className={buttonQuiet} disabled={busy} onClick={() => setMode(null)}>
            {t("cancel")}
          </button>
        )}
      </div>
      <Refusal result={fetcher.data} />
    </div>
  );
}

export default function TaskRoute({ loaderData }: Route.ComponentProps) {
  // A possible duplicate's page; a split task's page is the split page, which the loader sends the person to.
  if ((loaderData as { page: string }).page === "pair") return <PairTaskPageView data={loaderData as unknown as PairTaskPage} />;
  if ((loaderData as { page: string }).page === "proposal") return <ProposalTaskPageView data={loaderData as unknown as ProposalTaskPage} />;
  if ((loaderData as { page: string }).page === "heading") return <HeadingTaskPageView data={loaderData as unknown as HeadingTaskPage} />;
  if ((loaderData as { page: string }).page === "follow-up") return <FollowUpTaskPageView data={loaderData as unknown as FollowUpTaskPage} />;
  return <QueryTaskRoute data={loaderData as unknown as QueryTaskPage} />;
}

function QueryTaskRoute({ data }: { data: QueryTaskPage }) {
  const { t } = useTranslation(["queries", "work"]);
  const take = useFetcher<ActionResult>();
  const [open, setOpen] = useState<number | null>(null);
  const targets = data.targets as PageTarget[];
  const first = targets[0];
  const crops = data.evidence.crops as Array<Parameters<typeof CropFigure>[0]["crop"] & { canvasId: string; otherCode: string | null }>;
  const openCrop = open === null ? null : crops[open];
  const kindLabel = t(data.queryKind === "reading" ? "kind_reading" : "kind_nameForm");
  const ruling = data.result as Ruling | null;
  const { apply } = data;
  const showsApply = !!apply && (!!apply.run || apply.active || apply.offered || apply.nothingLeft || apply.nameTooLong);
  // The section that applies the ruling says how the records are changed; a name too long for it leaves only a change that cites the task.
  const foot = data.queryKind !== "name-form" || apply?.nameTooLong ? "rulingCarriedOut" : showsApply ? null : "rulingCarriedOutNameForm";

  return (
    <div className={`mx-auto grid gap-8 ${openCrop ? "max-w-7xl lg:grid-cols-[minmax(0,1fr)_28rem]" : "max-w-4xl"}`}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 font-sans text-13">
          <span className="rounded-full bg-indigo-wash px-2.5 py-0.5 font-semibold text-indigo">{kindLabel}</span>
          <span className={`rounded-full px-2.5 py-0.5 font-semibold ${data.task.state === "in_review" ? "bg-saffron-tint text-saffron-deep" : "bg-stone-100 text-stone-700"}`}>
            {t(`work:state.${data.task.state}`)}
          </span>
          <span className="text-stone-500">
            {data.assignee ? (data.assignee.id === data.me ? t("assignedToYou") : t("assignedTo", { name: data.assignee.name })) : t("notAssigned")}
            {data.reviewedByStewards ? ` · ${t("work:card.reviewer_pool")}` : ""}
          </span>
        </div>
        <ChangeReviewer change={data.reviewerChange} showReviewer />
        <h1 className="mt-3 font-serif text-3xl font-semibold text-indigo">{first.passage ?? first.now ?? first.currentValue}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-1.5 font-sans text-13 text-stone-600">
          <span className="font-mono">{first.referenceCode}</span>
          <span>·</span>
          <span>{t(first.labelKey)}</span>
          {data.filer && (
            <>
              <span>·</span>
              <span>{t("filedBy", { filer: data.filer })}</span>
            </>
          )}
          {data.project && (
            <>
              <span>·</span>
              <span>{data.project.name}</span>
            </>
          )}
        </p>
        <div className="mt-5 rounded-lg border border-stone-200 bg-white px-4 py-3">
          <p className={eyebrow}>{t("theQuestion")}</p>
          <p className="mt-1 font-serif text-xl text-indigo">{t(data.queryKind === "reading" ? "question_reading" : "question_nameForm")}</p>
        </div>

        <Section title={t("sectRecord")}>
          {targets.map((target) => (
            <div key={`${target.referenceCode} ${target.field} ${target.entityCode ?? ""} ${target.role ?? ""}`} className="mb-3">
              {targets.length > 1 && (
                <p className="mb-1 font-sans text-13 text-stone-600">
                  <span className="font-mono">{target.referenceCode}</span> · {t(target.labelKey)}
                </p>
              )}
              <p className="mb-1 font-sans text-13 font-semibold text-stone-700">{t("currentValue")}</p>
              <RaiseQueryArea record={{ type: target.recordType as RaiseRecord["type"], id: target.recordId ?? "" }} enabled={target.recordType !== "entity-link" && target.recordId !== null}>
                <div className="rounded-lg border border-stone-200 bg-parchment px-3.5 py-3">
                  <PassageValue value={target.now ?? target.currentValue} passage={target.passage} queryField={target.recordType === "entity-link" ? undefined : target.field} />
                </div>
              </RaiseQueryArea>
            </div>
          ))}
        </Section>

        {crops.length > 0 && (
          <Section title={t("sectImage")}>
            <div className="flex flex-wrap gap-3">
              {crops.map((crop, i) => (
                <CropFigure key={`${crop.canvasId} ${i}`} crop={crop} otherCode={crop.otherCode} open={open === i} onOpen={() => setOpen(i)} />
              ))}
            </div>
          </Section>
        )}

        {data.evidence.htr.length > 0 && (
          <Section title={t("sectHtr")}>
            <ul className="flex flex-col gap-2">
              {data.evidence.htr.map((h, i) => (
                <li key={i} className="flex flex-col gap-0.5">
                  <span className="font-sans text-13 text-stone-500">
                    {h.lines.from === h.lines.to
                      ? t("cropLine", { image: h.imageNumber, line: h.lines.from })
                      : t("cropLines", { image: h.imageNumber, from: h.lines.from, to: h.lines.to })}
                  </span>
                  <span className="whitespace-pre-wrap font-mono text-sm text-stone-800">{h.text}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {data.filerReading && (
          <Section title={t("sectFilerReading")}>
            <p className="whitespace-pre-wrap font-serif text-15 text-stone-800">{data.filerReading}</p>
          </Section>
        )}

        {data.recommendation && (
          <Section title={t("sectRecommendation")}>
            <div className="rounded-lg border border-dashed border-stone-300 px-4 py-3">
              <p className="font-sans text-sm font-semibold text-indigo">
                {data.recommendation.ruling === "name-form" ? t("kind_nameForm") : t(outcomeKey(data.recommendation.ruling as ReadingOutcome))}
              </p>
              {data.recommendation.text !== undefined && (
                <div className="mt-2 rounded-lg border border-stone-200 bg-parchment px-3.5 py-2.5">
                  <PassageValue value={data.recommendation.text} passage={data.recommendation.text} />
                </div>
              )}
              <p className="mt-2 whitespace-pre-wrap font-sans text-sm text-stone-700">{data.recommendation.note}</p>
              <p className="mt-2 font-sans text-13 text-stone-500">{t("recommendationFrom", { filer: data.filer ?? "" })}</p>
            </div>
          </Section>
        )}

        {data.may.take && (
          <div className="mt-7">
            <button type="button" className={buttonPrimary} disabled={take.state !== "idle"} onClick={() => take.submit({ intent: "take", writeId: data.task.writeId }, { method: "post" })}>
              {t("take")}
            </button>
            <Refusal result={take.data} />
          </div>
        )}

        {data.may.rule && <DoerActions data={data} />}

        {!data.may.rule && ruling && (data.task.state === "in_review" || data.task.state === "done") && (
          <Section title={data.task.state === "in_review" ? t("proposedRuling") : t("ruled")}>
            <RulingSummary data={data} ruling={ruling} />
            {data.may.review && <ReviewerActions data={data} />}
          </Section>
        )}

        {showsApply && (
          <Section title={t("applyHeading")}>
            <ApplyRuling apply={apply} />
          </Section>
        )}

        {data.notes.length > 0 && (
          <Section title={t("notesHeading")}>
            <ul className="flex flex-col gap-3">
              {data.notes.map((n, i) => (
                <li key={i} className="rounded-lg border border-stone-200 bg-white px-3.5 py-2.5">
                  <p className="font-sans text-13 text-stone-500">{t(`event_${n.event}`, { name: n.by })}</p>
                  <p className="mt-0.5 whitespace-pre-wrap font-sans text-sm text-stone-800">{n.note}</p>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {foot && <p className="mt-8 border-t border-stone-200 pt-4 font-sans text-13 text-stone-600">{t(foot)}</p>}
      </div>

      {openCrop && (
        <div className="lg:sticky lg:top-6 lg:self-start">
          <CanvasViewer
            image={openCrop}
            box={openCrop.region}
            title={openCrop.label}
            caption={null}
            onClose={() => setOpen(null)}
          />
        </div>
      )}
    </div>
  );
}

// @version v0.12.0
