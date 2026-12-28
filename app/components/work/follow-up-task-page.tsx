/**
 * FollowUpTaskPageView — the page of a comment thread's follow-up
 *
 * This component is the page of a task made from a comment thread on a
 * record (`/tareas/:taskId`). From top to bottom it shows the record,
 * linked to its own page; the task's state and people; the thread, to
 * read, with a link to it on the Comments page, where it is answered;
 * and what was done, once the doer has submitted it.
 *
 * Under them is what the person may do, as the loader says: take the
 * task from the backlog; write what was done and submit it; approve it
 * or send it back with a note; release it to the backlog, or withdraw
 * it, each with a note. The notes the moves carried close the page.
 *
 * @version v0.12.0
 */
import { useId, useState, type ReactNode } from "react";
import { Link, useFetcher } from "react-router";
import { ChangeReviewer } from "./change-reviewer";
import { useTranslation } from "react-i18next";
import type { FollowUpTaskPage } from "../../lib/tasks/follow-up-page.server";
import { accessRefusalKey } from "../../lib/access-refusal";
import { COMMENT_MAX } from "../../lib/record-threads";
import { DecisionThread } from "../admin/decision-comment";

type Answer = { ok: boolean; reason?: string };

const EYEBROW = "font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500";
const PRIMARY =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const QUIET =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const FIELD = "mt-1.5 block w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className={`${EYEBROW} mb-2 flex items-center gap-3 after:h-px after:flex-1 after:bg-stone-200 after:content-['']`}>{title}</h2>
      {children}
    </section>
  );
}

export function FollowUpTaskPageView({ data }: { data: FollowUpTaskPage }) {
  const { t } = useTranslation(["threads", "queries", "work"]);
  const move = useFetcher<Answer>();
  const busy = move.state !== "idle";
  const { task, record, thread, may } = data;
  const post = (intent: string, fields: Record<string, string> = {}) => move.submit({ intent, writeId: task.writeId, ...fields }, { method: "post" });

  /** A box with the button that sends what is written in it. */
  const box = (intent: string, field: "text" | "note", label: string, button: string, opts: { hint?: string; initial?: string; primary?: boolean } = {}) => (
    <WriteBox key={intent} label={label} button={button} hint={opts.hint} initial={opts.initial ?? ""} primary={opts.primary} busy={busy} onSend={(text) => post(intent, { [field]: text })} />
  );
  const refused = move.data && !move.data.ok ? accessRefusalKey(move.data.reason) ?? (["note_required", "changed", "not_allowed"].includes(move.data.reason ?? "") ? `queries:error_${move.data.reason}` : "queries:error_failed") : null;

  return (
    <div className="mx-auto max-w-3xl px-6 py-7">
      <p className={EYEBROW}>{t(`work:kind.${task.kind}`)}</p>
      <h1 className="mt-1 font-serif text-[1.75rem] font-semibold leading-tight text-indigo">
        <Link to={record.href} className="hover:underline">
          {record.name}
        </Link>
      </h1>
      {record.code && <p className="mt-1 font-mono text-13 text-stone-600">{record.code}</p>}
      <p className="mt-2 font-sans text-13 text-stone-600">
        {[
          t(`work:state.${task.state}`),
          data.project,
          data.filer && t("threads:task.madeBy", { name: data.filer }),
          data.assignee && t("queries:assignedTo", { name: data.assignee }),
          data.reviewedByStewards && t("work:card.reviewer_pool"),
          data.reviewer && t("threads:task.reviewer", { name: data.reviewer }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <ChangeReviewer change={data.reviewerChange} />
      {refused && (
        <p role="alert" className="mt-3 font-sans text-sm text-madder-deep">
          {t(refused)}
        </p>
      )}

      {thread && (
        <Section title={t("threads:task.thread")}>
          <div className="rounded-lg border border-stone-200 px-4 py-3">
            <DecisionThread comments={thread.comments} />
          </div>
          <Link to={data.threadHref} className="mt-2 inline-block font-sans text-13 font-semibold text-indigo hover:underline">
            {t("threads:task.openThread")}
          </Link>
        </Section>
      )}

      {data.result !== null && !may.answer && (
        <Section title={t("threads:task.done")}>
          <p className="whitespace-pre-wrap font-serif text-15 text-stone-800">{data.result}</p>
        </Section>
      )}

      {may.take && (
        <button type="button" className={`${PRIMARY} mt-7`} disabled={busy} onClick={() => post("take")}>
          {t("queries:take")}
        </button>
      )}
      {may.answer && (
        <Section title={t("threads:task.done")}>
          {box("submit", "text", t("threads:task.doneLabel"), data.reviewWaived ? t("threads:task.finish") : t("queries:submitForReview"), {
            hint: data.reviewWaived ? t("threads:task.finishHint") : t("threads:task.reviewHint"),
            initial: data.result ?? "",
            primary: true,
          })}
        </Section>
      )}
      {may.review && (
        <Section title={t("work:action.review")}>
          <button type="button" className={PRIMARY} disabled={busy} onClick={() => post("approve")}>
            {t("queries:approve")}
          </button>
          <p className="mb-5 mt-1.5 font-sans text-13 text-stone-500">{t("threads:task.approveHint")}</p>
          {box("send_back", "note", t("queries:sendBackNoteLabel"), t("queries:sendBack"))}
        </Section>
      )}
      {may.release && <Section title={t("queries:release")}>{box("release", "note", t("queries:releaseNoteLabel"), t("queries:release"), { hint: t("queries:releaseNoteHint") })}</Section>}
      {may.withdraw && (
        <Section title={t("threads:task.withdraw")}>{box("withdraw", "note", t("threads:task.withdrawLabel"), t("threads:task.withdraw"), { hint: t("threads:task.withdrawHint") })}</Section>
      )}

      {data.notes.length > 0 && (
        <Section title={t("queries:notesHeading")}>
          <ul className="flex flex-col gap-3">
            {data.notes.map((n) => (
              <li key={`${n.event}-${n.at}`} className="font-sans text-sm text-stone-700">
                <p className="text-13 text-stone-500">{n.event === "withdrawn" ? t("threads:task.withdrawnBy", { name: n.by }) : t(`queries:event_${n.event}`, { name: n.by })}</p>
                <p className="whitespace-pre-wrap font-serif text-15 text-stone-800">{n.note}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

function WriteBox({ label, button, hint, initial, primary, busy, onSend }: { label: string; button: string; hint?: string; initial: string; primary?: boolean; busy: boolean; onSend: (text: string) => void }) {
  const [text, setText] = useState(initial);
  const id = useId();
  return (
    <>
      <label htmlFor={id} className="font-sans text-sm font-medium text-stone-700">
        {label}
      </label>
      <textarea id={id} rows={3} maxLength={COMMENT_MAX} value={text} onChange={(e) => setText(e.target.value)} className={FIELD} />
      {hint && <p className="mt-1 font-sans text-13 text-stone-500">{hint}</p>}
      <button type="button" className={`${primary ? PRIMARY : QUIET} mt-2`} disabled={busy || text.trim() === ""} onClick={() => onSend(text)}>
        {button}
      </button>
    </>
  );
}

// @version v0.12.0
