/**
 * Admin — The comments on a record
 *
 * This component is the body of the four Comments pages (descriptions,
 * repositories, entities, places): the record's name and code, a box to
 * start a thread, the open threads, and the resolved ones under a line
 * that opens them. The threads come in the order they are shown.
 *
 * A thread is a card with its comments, drawn as on a decision
 * (`DecisionThread`), which also has the author's edit and delete; a box
 * to reply; and the button that resolves or reopens it. A steward who
 * reads another workspace's thread is told whose it is, and may delete
 * only their own comments in it. An admin of the area turns an open
 * thread into a task, for someone or for the backlog. A thread's task is
 * linked under its comments, and while it is open the thread is neither
 * resolved nor deleted here.
 *
 * Each box (`CommentBox`, which the comments of a task use too) sends
 * its own form, so an error is given beside the box it is about, with
 * the text still in it; once the text is kept, the box is emptied. An
 * address that names a resolved thread (`#<id>`) opens the resolved
 * ones, which are closed otherwise.
 *
 * @version v0.12.0
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useFetcher, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { DecisionThread } from "./decision-comment";
import { COMMENT_MAX, mayTurnIntoTask, type RecordThread, type ThreadRefusal } from "../../lib/record-threads";
import { accessRefusalKey } from "../../lib/access-refusal";
import type { TaskCommentRefusal } from "../../lib/tasks/task-comments.server";
import { PeoplePicker, type PickablePerson } from "../work/people-picker";
import { StatePill } from "../work/state-pill";
import { useFormatters } from "../../lib/use-formatters";

const BUTTON = "rounded-lg border border-stone-300 bg-white px-3.5 py-2 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50";
const FIELD = "mt-1.5 block w-full rounded-lg border border-stone-300 bg-white p-3 font-sans text-sm leading-normal text-stone-700 focus:border-verdigris focus:outline-none focus:ring-1 focus:ring-verdigris";

type Answer = { ok: true } | { ok: false; error: ThreadRefusal | TaskCommentRefusal };

function Refusal({ answer }: { answer: Answer | undefined }) {
  const { t } = useTranslation("threads");
  if (!answer || answer.ok) return null;
  return (
    <p role="alert" className="mt-2 font-sans text-13 text-madder-deep">
      {t(accessRefusalKey(answer.error) ?? `error.${answer.error}`)}
    </p>
  );
}

/** A box to write a comment, sent on its own: a new thread, a reply when it is given a thread, or the act the page names. */
export function CommentBox({ action, threadId, label, submit, hint, children }: { action?: string; threadId?: string; label: string; submit: string; hint?: string; children?: ReactNode }) {
  const fetcher = useFetcher<Answer>();
  const form = useRef<HTMLFormElement>(null);
  const field = useId();
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) form.current?.reset();
  }, [fetcher.state, fetcher.data]);
  return (
    <fetcher.Form method="post" ref={form}>
      <input type="hidden" name="_action" value={action ?? (threadId ? "reply" : "startThread")} />
      {threadId && <input type="hidden" name="threadId" value={threadId} />}
      <label htmlFor={field} className="font-sans text-13 font-semibold text-stone-700">
        {label}
      </label>
      <textarea id={field} name="body" required maxLength={COMMENT_MAX} rows={threadId ? 2 : 3} className={FIELD} />
      {hint && <p className="mt-1.5 font-sans text-13 text-stone-500">{hint}</p>}
      <Refusal answer={fetcher.data} />
      <div className="mt-2.5 flex flex-wrap items-center gap-3">
        <button type="submit" disabled={fetcher.state !== "idle"} className={BUTTON}>
          {submit}
        </button>
        {children}
      </div>
    </fetcher.Form>
  );
}

/** The button that resolves or reopens a thread. It stands in the reply's form and sends nothing of it. */
function StateButton({ thread }: { thread: RecordThread }) {
  const { t } = useTranslation("threads");
  const fetcher = useFetcher<Answer>();
  const act = thread.resolved ? "reopen" : "resolve";
  return (
    <>
      <button
        type="button"
        disabled={fetcher.state !== "idle"}
        onClick={() => fetcher.submit({ _action: act, threadId: thread.id }, { method: "post" })}
        className="font-sans text-13 font-semibold text-indigo hover:underline disabled:opacity-50"
      >
        {t(act)}
      </button>
      <Refusal answer={fetcher.data} />
    </>
  );
}

/** The form that turns a thread into a task, behind a line that opens it. */
function TurnIntoTask({ threadId, assignees }: { threadId: string; assignees: readonly PickablePerson[] }) {
  const { t } = useTranslation(["threads", "work"]);
  const fetcher = useFetcher<Answer>();
  const [assigneeId, setAssigneeId] = useState("");
  const field = useId();
  return (
    <details className="mt-3 border-t border-stone-200 pt-3">
      <summary className="cursor-pointer font-sans text-13 font-semibold text-indigo">{t("threads:turnIntoTask")}</summary>
      <fetcher.Form method="post">
        <input type="hidden" name="_action" value="turnIntoTask" />
        <input type="hidden" name="threadId" value={threadId} />
        <PeoplePicker name="assigneeId" legend={t("work:new.assign_to")} noneLabel={t("threads:leaveInBacklog")} people={assignees} value={assigneeId} onChange={setAssigneeId} />
        <label htmlFor={field} className="mt-4 block font-sans text-13 font-semibold text-stone-700">
          {t("threads:instruction")}
        </label>
        <textarea id={field} name="instruction" maxLength={COMMENT_MAX} rows={2} className={FIELD} />
        <p className="mt-1.5 font-sans text-13 text-stone-500">{t("threads:instructionHint")}</p>
        <Refusal answer={fetcher.data} />
        <button type="submit" disabled={fetcher.state !== "idle"} className={`${BUTTON} mt-2.5`}>
          {t("threads:createTask")}
        </button>
      </fetcher.Form>
    </details>
  );
}

/** The task made from the thread, with its state. */
function ThreadTask({ task }: { task: NonNullable<RecordThread["task"]> }) {
  const { t } = useTranslation(["threads", "work"]);
  const label = t("work:kind.records.follow-up");
  return (
    <div className="mt-3 border-t border-stone-200 pt-3 font-sans text-13">
      <p className="flex flex-wrap items-center gap-2">
        {task.href ? (
          <Link to={task.href} className="font-semibold text-indigo hover:underline">
            {label}
          </Link>
        ) : (
          <span className="font-semibold text-stone-700">{label}</span>
        )}
        <StatePill state={task.state} />
      </p>
      {task.open && <p className="mt-1 text-stone-500">{t("threads:taskOpenHint")}</p>}
    </div>
  );
}

function ThreadCard({ thread, userId, assignees }: { thread: RecordThread; userId: string; assignees: readonly PickablePerson[] }) {
  const { t } = useTranslation("threads");
  const { formatIsoDateTime } = useFormatters();
  const { resolved } = thread;
  const date = resolved && formatIsoDateTime(resolved.at).slice(0, 10);
  return (
    <li id={thread.id} className="scroll-mt-6 rounded-lg border border-stone-200 px-4 py-3">
      {thread.workspace && <p className="mb-2 font-sans text-13 font-semibold text-stone-600">{t("workspace", { name: thread.workspace })}</p>}
      <DecisionThread comments={thread.comments} viewer={{ userId, isAdmin: thread.moderated }} deleteFirstLabel={thread.task?.open ? null : thread.comments.length > 1 ? t("deleteThread") : undefined} />
      {thread.task && <ThreadTask task={thread.task} />}
      {resolved && (
        <p className="mt-3 font-sans text-13 text-stone-500">{resolved.by ? t("resolvedBy", { name: resolved.by, date }) : t("resolvedOn", { date })}</p>
      )}
      <div className="mt-3 border-t border-stone-200 pt-3">
        <CommentBox threadId={thread.id} label={t("replyLabel")} submit={t("reply")} hint={resolved ? t("replyReopens") : undefined}>
          {!thread.task?.open && <StateButton thread={thread} />}
        </CommentBox>
      </div>
      {mayTurnIntoTask(thread) && <TurnIntoTask threadId={thread.id} assignees={assignees} />}
    </li>
  );
}

export function RecordComments({
  eyebrow,
  record,
  recordTo,
  threads,
  userId,
  assignees,
}: {
  eyebrow: string;
  record: { name: string; code: string | null };
  /** The record's own page. */
  recordTo: string;
  threads: RecordThread[];
  /** The reader. */
  userId: string;
  /** The people a task can be given to, for an admin of the area. */
  assignees: readonly PickablePerson[];
}) {
  const { t } = useTranslation(["threads", "history"]);
  const { hash } = useLocation();
  const closed = useRef<HTMLDetailsElement>(null);
  const open = threads.filter((th) => th.resolved === null);
  const resolved = threads.filter((th) => th.resolved !== null);
  useEffect(() => {
    const named = hash === "" ? null : document.getElementById(hash.slice(1));
    if (!named || !closed.current?.contains(named)) return;
    closed.current.open = true;
    named.scrollIntoView();
  }, [hash]);
  const cards = (list: RecordThread[]) => (
    <ol className="mt-4 flex flex-col gap-4">
      {list.map((th) => (
        <ThreadCard key={th.id} thread={th} userId={userId} assignees={assignees} />
      ))}
    </ol>
  );
  return (
    <div className="mx-auto max-w-3xl px-8 py-12">
      <p className="font-sans text-11 font-semibold uppercase tracking-[0.12em] text-stone-500">{eyebrow}</p>
      <h1 className="mt-1 font-serif text-[2rem] font-semibold leading-[1.2] tracking-[-0.005em] text-indigo">{t("threads:title")}</h1>
      <p className="mt-2 font-serif text-base text-indigo-soft">
        {record.name} {record.code && <span className="font-mono text-13 text-stone-500">{record.code}</span>}
      </p>
      <Link to={recordTo} className="mt-2 inline-block font-sans text-13 font-semibold text-indigo hover:underline">
        {t("history:backToRecord")}
      </Link>
      <p className="mt-4 font-serif text-15 text-stone-600">{t("threads:intro")}</p>
      <div className="mt-6">
        <CommentBox label={t("threads:startLabel")} submit={t("threads:start")} />
      </div>
      <div className="mt-8">
        {open.length > 0 ? cards(open) : <p className="rounded-lg border border-stone-200 px-4 py-8 text-center font-sans text-13 text-stone-500">{t("threads:noOpen")}</p>}
      </div>
      {resolved.length > 0 && (
        <details ref={closed} className="mt-8">
          <summary className="cursor-pointer font-sans text-15 font-semibold text-indigo">{t("threads:resolved", { n: resolved.length })}</summary>
          {cards(resolved)}
        </details>
      )}
    </div>
  );
}

// @version v0.12.0
