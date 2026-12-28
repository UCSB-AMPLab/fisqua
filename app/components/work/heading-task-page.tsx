/**
 * HeadingTaskPageView — the page of a heading from a subject index
 *
 * This component is the page of a heading's task (`/tareas/:taskId`).
 * From top to bottom it shows the heading with what the index suggests
 * it is, and whether that is uncertain; the task's state and people,
 * with "Change reviewer" (`ChangeReviewer`) for whoever may;
 * what the index says of it; the manuscript it cites; the records with a
 * similar name; and the descriptions whose text mentions it.
 *
 * Under them is what the person may do, as the loader says: take the
 * task from the backlog; answer it, by one of four answers, each with
 * its own fields (`AnswerForm`); approve an answer, change it before
 * approving or send it back; release the task or withdraw it, each with
 * a note. The answer given, the notes of the moves and the comments
 * (`TaskComments`) close the page.
 *
 * The form starts from what the index suggests, or from the answer held
 * when the task was sent back or is being reviewed. A new record's
 * fields are those of every new record (`NewRecordFields`,
 * `CitedDescriptionFields`); the suggested outside matches can be ticked
 * and are saved with it. When a record of the name exists, the refusal
 * offers to confirm that the new one is another. An answer opened to be
 * changed keeps the citation submitted, by the description's id while its
 * code is left as it was.
 *
 * A description or an authority record is named without a link to
 * someone whose access does not open its page (`Named`).
 *
 * @version v0.12.0
 */
import { useId, useState, type ReactNode } from "react";
import { Link, useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import type { HeadingAnswer, HeadingTaskPage } from "../../lib/tasks/heading-page.server";
import { accessRefusalKey } from "../../lib/access-refusal";
import { COMMENT_MAX } from "../../lib/record-threads";
import { entityRoleLabel, placeRoleLabel } from "../../lib/role-options";
import { DecisionThread } from "../admin/decision-comment";
import { CitedDescriptionFields } from "../authorities/cited-description-fields";
import { NewRecordFields, type NewRecordType } from "../authorities/new-record-fields";
import { SearchPopover } from "../descriptions/search-popover";
import { ChangeReviewer } from "./change-reviewer";
import { TaskComments } from "./task-comments";

type Answer = { ok: boolean; reason?: string; detail?: string; errors?: Record<string, string[]> };

const EYEBROW = "font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500";
const PRIMARY =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const QUIET =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const FIELD = "mt-1.5 block w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const LABEL = "font-sans text-sm font-medium text-stone-700";
const LINK = "font-serif text-15 text-indigo hover:underline";
const CODE = "font-mono text-13 text-stone-500";

const OPTIONS = ["create", "link", "topic", "not_needed"] as const satisfies readonly HeadingAnswer[];
const RECORD_TYPES = ["person", "family", "corporate", "place"] as const satisfies readonly NewRecordType[];
const recordPath = (r: { type: "entity" | "place"; id: string }) => `/admin/${r.type === "place" ? "places" : "entities"}/${r.id}`;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className={`${EYEBROW} mb-2 flex items-center gap-3 after:h-px after:flex-1 after:bg-stone-200 after:content-['']`}>{title}</h2>
      {children}
    </section>
  );
}

/** A record's name, linked when its page opens for the person. */
function Named({ to, opens, children }: { to: string; opens: boolean; children: ReactNode }) {
  return opens ? (
    <Link to={to} className={LINK}>
      {children}
    </Link>
  ) : (
    <span className="font-serif text-15 text-stone-800">{children}</span>
  );
}

function Refusal({ answer }: { answer: Answer | undefined }) {
  const { t } = useTranslation("headings");
  if (!answer || answer.ok) return null;
  return (
    <p role="alert" className="mt-3 font-sans text-sm text-madder-deep">
      {t(accessRefusalKey(answer.reason) ?? `refused.${answer.reason}`, { defaultValue: t("refused.generic") })}
    </p>
  );
}

export function HeadingTaskPageView({ data }: { data: HeadingTaskPage }) {
  const { t } = useTranslation(["headings", "decisions", "proposals", "threads", "queries", "work"]);
  const move = useFetcher<Answer>();
  const [editing, setEditing] = useState(false);
  const busy = move.state !== "idle";
  const { task, heading, cited, answer, may } = data;
  const post = (intent: string, fields: Record<string, string> = {}) => move.submit({ intent, writeId: task.writeId, ...fields }, { method: "post" });
  const box = (intent: string, label: string, button: string, hint?: string) => <NoteBox key={intent} label={label} button={button} hint={hint} busy={busy} onSend={(note) => post(intent, { note })} />;
  const mentions = data.mentions.phrase.length > 0 ? data.mentions.phrase : data.mentions.related;

  return (
    <div className="mx-auto max-w-3xl px-6 py-7">
      <p className={EYEBROW}>{t(`work:kind.${task.kind}`)}</p>
      <h1 className="mt-1 font-serif text-[1.75rem] font-semibold leading-tight text-indigo">{heading.heading}</h1>
      <p className="mt-2 flex flex-wrap items-center gap-2 font-sans text-sm text-stone-700">
        {t("headings:proposed", { type: t(`headings:type.${heading.proposedType}`) })}
        {heading.uncertain && <span className="rounded-full border border-saffron bg-saffron-tint px-2 py-0.5 text-11 font-semibold text-stone-700">{t("headings:uncertain")}</span>}
      </p>
      {heading.sortName && heading.sortName !== heading.heading && (
        <p className="mt-1 font-sans text-13 text-stone-600">
          {t("headings:filingName")} <span className="font-serif text-15 text-stone-800">{heading.sortName}</span>
        </p>
      )}
      <p className="mt-2 font-sans text-13 text-stone-600">
        {[
          t(`work:state.${task.state}`),
          data.project,
          data.filer && t("headings:filedBy", { name: data.filer }),
          data.assignee && t("queries:assignedTo", { name: data.assignee }),
          data.reviewedByStewards ? t("work:card.reviewer_pool") : data.reviewer && t("threads:task.reviewer", { name: data.reviewer }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {/* A change of reviewer is a new version of the task, which starts the form again. */}
      <ChangeReviewer change={data.reviewerChange} disabledFor={may.review && editing ? t("headings:reviewerWhileEditing") : null} />
      <Refusal answer={move.data} />

      {data.quotations.length > 0 && (
        <Section title={t("headings:indexSays")}>
          <DecisionThread comments={data.quotations} quoteRefIds={data.comments.refIds} />
        </Section>
      )}

      <Section title={t("headings:manuscript")}>
        {cited ? (
          <>
            <p className={CODE}>{cited.referenceCode}</p>
            <Named to={`/admin/descriptions/${cited.id}`} opens={data.opens.records}>
              {cited.title}
            </Named>
            {cited.dateExpression && <p className="font-sans text-13 text-stone-500">{cited.dateExpression}</p>}
            {cited.scopeContent && <p className="mt-1 whitespace-pre-wrap font-serif text-15 text-stone-700">{cited.scopeContent}</p>}
          </>
        ) : (
          <p className="font-sans text-sm text-stone-600">{heading.citedRef ? t("headings:manuscriptUnknown", { code: heading.citedRef }) : t("headings:noManuscript")}</p>
        )}
      </Section>

      <Section title={t("headings:similar")}>
        {data.similar.length === 0 ? (
          <p className="font-sans text-sm text-stone-600">{t("headings:noSimilar")}</p>
        ) : (
          <ul className="space-y-1">
            {data.similar.map((r) => (
              <li key={r.id}>
                <Named to={recordPath(r)} opens={data.opens.authorities}>
                  {r.name}
                </Named>
                {r.code && <span className={`ml-2 ${CODE}`}>{r.code}</span>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title={data.mentions.phrase.length === 0 && mentions.length > 0 ? t("headings:mentionsRelated") : t("headings:mentions")}>
        {mentions.length === 0 ? (
          <p className="font-sans text-sm text-stone-600">{t("headings:noMentions")}</p>
        ) : (
          <ul className="space-y-1">
            {mentions.map((d) => (
              <li key={d.id}>
                <span className={CODE}>{d.referenceCode}</span>{" "}
                <Named to={`/admin/descriptions/${d.id}`} opens={data.opens.records}>
                  {d.title}
                </Named>
              </li>
            ))}
          </ul>
        )}
        {data.mentions.count > data.mentions.phrase.length && data.mentions.phrase.length > 0 && (
          <Link to={`/search?q=${encodeURIComponent(`"${heading.heading}"`)}`} className="mt-2 inline-block font-sans text-13 font-semibold text-indigo hover:underline">
            {t("decisions:evidenceSeeAll")}
          </Link>
        )}
      </Section>

      {answer && !may.answer && (
        <Section title={t("headings:answerGiven")}>
          <GivenAnswer data={data} answer={answer} />
        </Section>
      )}

      {may.take && (
        <button type="button" className={`${PRIMARY} mt-7`} disabled={busy} onClick={() => post("take")}>
          {t("queries:take")}
        </button>
      )}
      {may.answer && (
        <Section title={t("headings:answerTitle")}>
          <AnswerForm key={task.writeId} data={data} intent="submit" />
        </Section>
      )}
      {may.review && (
        <Section title={t("work:action.review")}>
          {editing ? (
            <AnswerForm key={task.writeId} data={data} intent="edit" onCancel={() => setEditing(false)} />
          ) : (
            <>
              {may.approve ? (
                <>
                  <div className="flex flex-wrap gap-3">
                    <button type="button" className={PRIMARY} disabled={busy} onClick={() => post("approve")}>
                      {t("queries:approve")}
                    </button>
                    <button type="button" className={QUIET} onClick={() => setEditing(true)}>
                      {t("proposals:editFirst")}
                    </button>
                  </div>
                  <p className="mb-5 mt-1.5 font-sans text-13 text-stone-500">{t("headings:approveHint")}</p>
                </>
              ) : (
                <p className="mb-4 font-sans text-13 text-stone-600">{t("headings:approveNotYours")}</p>
              )}
              {box("send_back", t("queries:sendBackNoteLabel"), t("queries:sendBack"))}
            </>
          )}
        </Section>
      )}
      {may.release && <Section title={t("queries:release")}>{box("release", t("queries:releaseNoteLabel"), t("queries:release"), t("queries:releaseNoteHint"))}</Section>}
      {may.withdraw && <Section title={t("threads:task.withdraw")}>{box("withdraw", t("threads:task.withdrawLabel"), t("threads:task.withdraw"))}</Section>}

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

      <Section title={t("threads:title")}>
        <TaskComments comments={data.comments} />
      </Section>
    </div>
  );
}

/** The answer the task holds: what it is, and the record, the name or the reason it gives. */
function GivenAnswer({ data, answer }: { data: HeadingTaskPage; answer: NonNullable<HeadingTaskPage["answer"]> }) {
  const { t } = useTranslation(["headings", "proposals", "places"]);
  const { record } = data;
  const made = answer.record;
  const isPlace = (record?.type ?? answer.recordType) === "place" || made?.type === "place";
  const row = (label: string, value: unknown) =>
    value == null || value === "" ? null : (
      <div key={label} className="grid grid-cols-[12rem_1fr] gap-3 border-b border-stone-100 py-1.5 last:border-0">
        <dt className="font-sans text-13 text-stone-500">{label}</dt>
        <dd className="whitespace-pre-wrap font-serif text-15 text-stone-800">{value as ReactNode}</dd>
      </div>
    );
  const outside = data.heading.candidates.filter((c) => answer.external.includes(`${c.scheme}:${c.id}`));
  const role = answer.cited.role && (isPlace ? placeRoleLabel(data.roles.labels, answer.cited.role) : entityRoleLabel(data.roles.labels, answer.cited.role));
  return (
    <>
      <p className="font-sans text-sm font-semibold text-indigo">{t(`headings:option.${answer.answer}`)}</p>
      <dl className="mt-2">
        {record &&
          row(
            t(answer.answer === "create" ? "headings:recordMade" : "headings:recordLinked"),
            <>
              <Named to={recordPath(record)} opens={data.opens.authorities}>
                {record.name}
              </Named>
              {record.code && <span className={`ml-2 ${CODE}`}>{record.code}</span>}
            </>,
          )}
        {made && [
          row(t("proposals:type"), t(`headings:type.${made.type}`)),
          row(t("proposals:name"), made.name),
          row(t("proposals:sortName"), made.sortName),
          row(t("proposals:surname"), made.surname),
          row(t("proposals:givenName"), made.givenName),
          row(t("proposals:office"), made.office),
          row(t("proposals:placeType"), made.placeType ? t(`places:${made.placeType}`) : null),
          row(t("proposals:coordinates"), made.latitude != null ? `${made.latitude}, ${made.longitude}` : null),
          row(t("proposals:locationText"), made.locationText),
        ]}
        {row(t("headings:manuscript"), answer.cited.missing ? t("headings:citedMissing") : answer.cited.referenceCode && [answer.cited.referenceCode, answer.cited.title].filter(Boolean).join(" · "))}
        {row(t("headings:role"), role ?? answer.cited.role)}
        {row(t("proposals:nameAsWritten"), answer.cited.nameAsWritten)}
        {row(t("decisions:externalHeading"), outside.length > 0 ? outside.map((c) => c.label).join("; ") : null)}
        {row(t("headings:topicName"), answer.name)}
        {row(t("headings:reason"), answer.reason)}
      </dl>
      {answer.link && <p className="mt-2 font-sans text-13 text-stone-600">{t(`headings:link.${answer.link}`)}</p>}
    </>
  );
}

/** The name and its parts a new record starts with: "Surname, Given names" is taken apart for a person. */
function startOf(heading: HeadingTaskPage["heading"]): Record<string, unknown> {
  const parts = /^([^,]+),\s*([^,]+)$/.exec((heading.sortName ?? heading.heading).trim());
  return heading.proposedType === "person" && parts ? { surname: parts[1].trim(), givenName: parts[2].trim() } : {};
}

function AnswerForm({ data, intent, onCancel }: { data: HeadingTaskPage; intent: "submit" | "edit"; onCancel?: () => void }) {
  const { t } = useTranslation(["headings", "decisions", "queries", "proposals", "work"]);
  const fetcher = useFetcher<Answer>();
  const id = useId();
  const { heading, answer: held, cited, roles, task } = data;
  const [answer, setAnswer] = useState<HeadingAnswer | null>(held?.answer ?? null);
  const [type, setType] = useState<string>(held?.record?.type ?? (heading.proposedType === "topic" ? "person" : heading.proposedType));
  const heldRecord = data.record && held?.answer === "link" ? data.record : null;
  const [chosen, setChosen] = useState<{ type: "entity" | "place"; id: string; name: string; code: string | null } | null>(heldRecord);
  const [searching, setSearching] = useState<"entity" | "place" | null>(null);
  // The citation is one for both answers that carry it: the one submitted, else the index's, with what is typed since.
  const submitted = held?.answer === "create" || held?.answer === "link" ? held.cited : null;
  const [citation, setCitation] = useState({
    citedReference: (submitted ? submitted.referenceCode : cited?.referenceCode) ?? "",
    citedNameAsWritten: submitted ? (submitted.nameAsWritten ?? "") : heading.heading,
    citedRole: (submitted ? submitted.role : heading.proposedRole) ?? "",
  });
  // The description the code named when the form was opened; the code of a description can change while it is open.
  const [first] = useState(() => {
    const code = submitted ? submitted.referenceCode : cited?.referenceCode;
    return code ? { id: submitted ? submitted.descriptionId : cited!.id, code } : null;
  });
  const typed = ({ name, value }: { name: string; value: string }) => setCitation((c) => (name in c ? { ...c, [name]: value } : c));
  // The manuscript submitted no longer exists, and the person has not removed it.
  const [gone, setGone] = useState(submitted?.missing ?? false);
  const [sawExisting, setSawExisting] = useState(held?.confirmNew ?? false);
  const errors = fetcher.data?.errors;
  if (fetcher.data?.reason === "record_exists" && !sawExisting) setSawExisting(true);
  const missing = (key: string) => errors?.[key] && <p className="mt-1 text-xs text-madder">{t("headings:required")}</p>;

  const fixed = cited && data.citedFixed ? { id: cited.id, label: [cited.referenceCode, cited.title].filter(Boolean).join(" · ") } : null;
  const isPlace = answer === "link" ? chosen?.type === "place" : type === "place";
  // The suggested role is kept only where the federation's list for the type has it.
  const offered = isPlace ? roles.placeOptions : roles.entityGroups.flatMap((g) => g.options);
  const missingId = gone && citation.citedReference.trim() === "" ? submitted!.descriptionId : null;
  const keptId = first && citation.citedReference.trim() === first.code ? first.id : null;
  const citationFields = (forLink: boolean) => (
    <div onInput={(e) => typed(e.target as HTMLInputElement)}>
      <CitedDescriptionFields
        key={`${answer}-${isPlace ? "place" : "entity"}`}
        fixed={fixed}
        forLink={forLink}
        missing={missingId ? { id: missingId, onRemove: forLink ? () => setGone(false) : undefined } : null}
        kept={keptId}
        defaultNameAsWritten={citation.citedNameAsWritten}
        defaultReference={citation.citedReference}
        defaultRole={offered.some((o) => o.value === citation.citedRole) ? citation.citedRole : undefined}
        roleGroups={isPlace ? undefined : roles.entityGroups}
        roleOptions={isPlace ? roles.placeOptions : undefined}
        errors={errors}
      />
    </div>
  );
  const waived = answer === "create" ? data.waived.create : data.waived.other;

  return (
    <fetcher.Form method="post">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="writeId" value={task.writeId} />
      <fieldset>
        <legend className="sr-only">{t("headings:answerTitle")}</legend>
        {OPTIONS.map((o) => (
          <label key={o} className="flex cursor-pointer items-start gap-3 border-b border-stone-100 py-2.5 last:border-0">
            <input type="radio" name="answer" value={o} checked={answer === o} onChange={() => setAnswer(o)} className="mt-1 accent-indigo" />
            <span>
              <span className="block font-sans text-sm font-semibold text-indigo">{t(`headings:option.${o}`)}</span>
              <span className="block font-sans text-13 text-stone-500">{t(`headings:optionHint.${o}`)}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {answer === "create" && (
        <div className="mt-5 space-y-4">
          <NewRecordFields types={RECORD_TYPES} type={type} onType={setType} initialName={heading.proposedName} initial={held?.record ?? startOf(heading)} sortName={heading.sortName ?? ""} errors={errors} maptilerKey={data.maptilerKey} />
          {citationFields(false)}
          {heading.candidates.length > 0 && (
            <fieldset>
              <legend className={LABEL}>{t("headings:outside")}</legend>
              {heading.candidates.map((c) => (
                <div key={`${c.scheme}:${c.id}`} className="mt-1.5 flex items-baseline gap-2 font-sans text-sm text-stone-700">
                  <input type="checkbox" id={`${id}-${c.scheme}-${c.id}`} name="external" value={`${c.scheme}:${c.id}`} defaultChecked={held?.external.includes(`${c.scheme}:${c.id}`)} className="accent-indigo" />
                  <label htmlFor={`${id}-${c.scheme}-${c.id}`}>{c.label}</label>
                  {c.href ? (
                    <a href={c.href} target="_blank" rel="noreferrer" className={`${CODE} hover:underline`}>
                      {c.scheme} {c.id}
                    </a>
                  ) : (
                    <span className={CODE}>
                      {c.scheme} {c.id}
                    </span>
                  )}
                </div>
              ))}
            </fieldset>
          )}
          {sawExisting && (
            <label className="flex items-start gap-2 font-sans text-sm text-stone-700">
              <input type="checkbox" name="confirmNew" value="1" defaultChecked={held?.confirmNew} className="mt-1 accent-indigo" />
              {t("headings:confirmNew")}
            </label>
          )}
        </div>
      )}

      {answer === "link" && (
        <div className="mt-5 space-y-4">
          <input type="hidden" name="recordType" value={chosen?.type ?? ""} />
          <input type="hidden" name="recordId" value={chosen?.id ?? ""} />
          <fieldset>
            <legend className={LABEL}>{t("headings:chooseRecord")}</legend>
            {data.similar.map((r) => (
              <label key={r.id} className="mt-1.5 flex items-baseline gap-2 font-serif text-15 text-stone-800">
                <input type="radio" name="similar" checked={chosen?.id === r.id} onChange={() => setChosen(r)} className="accent-indigo" />
                {r.name}
                {r.code && <span className={CODE}>{r.code}</span>}
              </label>
            ))}
            {chosen && !data.similar.some((r) => r.id === chosen.id) && (
              <p className="mt-2 font-serif text-15 text-stone-800">
                {t("headings:chosen", { name: chosen.name })} {chosen.code && <span className={CODE}>{chosen.code}</span>}
              </p>
            )}
            <div className="relative mt-3 flex flex-wrap gap-3">
              {(["entity", "place"] as const).map((k) => (
                <button key={k} type="button" className="font-sans text-13 font-semibold text-indigo hover:underline" onClick={() => setSearching(k)}>
                  {t(k === "entity" ? "headings:searchEntity" : "headings:searchPlace")}
                </button>
              ))}
              {searching && (
                <SearchPopover
                  type={searching}
                  taskId={task.id}
                  onClose={() => setSearching(null)}
                  onSelect={(r) => {
                    setChosen({ type: searching, ...r });
                    setSearching(null);
                  }}
                />
              )}
            </div>
            {missing("recordId")}
          </fieldset>
          {citationFields(true)}
        </div>
      )}

      {answer === "topic" && (
        <div className="mt-5">
          <label htmlFor={`${id}-topic`} className={LABEL}>
            {t("headings:topicName")}
            <span className="text-madder"> *</span>
          </label>
          <input id={`${id}-topic`} name="topicName" aria-required maxLength={500} defaultValue={held?.name ?? heading.proposedName} className={FIELD} />
          {missing("topicName")}
        </div>
      )}
      {answer === "not_needed" && (
        <div className="mt-5">
          <label htmlFor={`${id}-reason`} className={LABEL}>
            {t("headings:reason")}
            <span className="text-madder"> *</span>
          </label>
          <textarea id={`${id}-reason`} name="reason" aria-required rows={3} maxLength={COMMENT_MAX} defaultValue={held?.reason ?? ""} className={FIELD} />
          {missing("reason")}
        </div>
      )}

      {intent === "edit" && (
        <div className="mt-5">
          <label htmlFor={`${id}-note`} className={LABEL}>
            {t("headings:editNote")}
          </label>
          <textarea id={`${id}-note`} name="note" required rows={2} maxLength={COMMENT_MAX} className={FIELD} />
        </div>
      )}
      <Refusal answer={fetcher.data} />
      {answer && intent === "submit" && (
        <p className="mt-4 font-sans text-13 text-stone-500">{waived ? t("headings:finishHint") : answer === "create" && data.shares ? t("headings:stewardsHint") : t("headings:reviewHint")}</p>
      )}
      <div className="mt-3 flex gap-3">
        <button type="submit" className={PRIMARY} disabled={answer === null || fetcher.state !== "idle"}>
          {intent === "edit" ? t("queries:editApprove") : waived ? t("headings:submit") : t("queries:submitForReview")}
        </button>
        {onCancel && (
          <button type="button" className={QUIET} onClick={onCancel}>
            {t("headings:cancel")}
          </button>
        )}
      </div>
    </fetcher.Form>
  );
}

function NoteBox({ label, button, hint, busy, onSend }: { label: string; button: string; hint?: string; busy: boolean; onSend: (note: string) => void }) {
  const [note, setNote] = useState("");
  const id = useId();
  return (
    <>
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <textarea id={id} rows={3} maxLength={COMMENT_MAX} value={note} onChange={(e) => setNote(e.target.value)} className={FIELD} />
      {hint && <p className="mt-1 font-sans text-13 text-stone-500">{hint}</p>}
      <button type="button" className={`${QUIET} mt-2`} disabled={busy || note.trim() === ""} onClick={() => onSend(note)}>
        {button}
      </button>
    </>
  );
}

// @version v0.12.0
