/**
 * PairTaskPageView — a possible duplicate's task page
 *
 * This component is the page of a possible-duplicate task
 * (`/tareas/:taskId`). From top to bottom it shows the kind, the two
 * names and codes, with a line for a record merged away or deleted
 * since, the task's state and who made it; for a reviewer, the
 * whole proposal (the answer, the survivor, the facts and the cited
 * description of each side, and the doer's note); the facts the duplicate
 * check stored for the pair; and the two records side by side in the
 * comparison table (`RecordCollation`): their own fields, their outside
 * identifiers where either has one, the descriptions that name each, the
 * people and places those descriptions also name, and where each record
 * came from (`pair-record-context.tsx`).
 *
 * Under them is what the person may do, as the loader says:
 *
 *   - take the task from the backlog;
 *   - answer: three option rows (the same person or place: merge;
 *     different people or places: keep both; can't tell yet), with the
 *     chosen row's form under it. A merge names the survivor and, for
 *     people, gives the facts and one cited description on each side
 *     (`MergeEvidencePanel`); "can't tell yet" needs a note. Submitting
 *     sends the answer for review, or applies it at once when the
 *     person's own say suffices. Each record offers a split task to the
 *     holder;
 *   - release the task to the backlog, with a note;
 *   - review: Approve on a merge opens the merge window with the doer's
 *     survivor and evidence chosen, where the reviewer confirms; changing
 *     either there approves with changes, and the window's note is then
 *     required. Approve on "keep both" or "can't tell yet" confirms in
 *     the house window, in neutral indigo. Send back needs a note.
 *
 * Madder appears only inside the merge window. The notes the moves
 * carried and the comments on the task (`TaskComments`) close the page. A merge
 * refused for the entries linked to the two records shows the refusal
 * the merge workbenches show (`entryLinkRefusalMessage`).
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher } from "react-router";
import { ChangeReviewer } from "./change-reviewer";
import { useTranslation } from "react-i18next";
import { partsText } from "../admin/record-history";
import type { PairTaskPage } from "../../lib/tasks/authority-task-page.server";
import { accessRefusalKey } from "../../lib/access-refusal";
import { RecordCollation, type CollationField } from "../admin/record-collation";
import { NeighbourList, OriginLines, PairDescriptions } from "./pair-record-context";
import { DuplicateFacts } from "../admin/duplicate-facts";
import { TaskComments } from "./task-comments";
import { PairMergeDialog } from "../admin/pair-merge-dialog";
import { DismissDialog } from "../admin/dismiss-dialog";
import { EMPTY_EVIDENCE, MergeEvidencePanel, evidenceReady, evidenceShape, type EvidenceSide, type EvidenceValue } from "../admin/merge-evidence-panel";
import type { MergeFact } from "../../lib/merge-facts";
import { entryLinkRefusalFromDetail, entryLinkRefusalMessage } from "../../lib/entry-link-merge-refusal";

type Answer = "merge" | "apart" | "unsure";
type ActionResult = { ok: boolean; reason?: string; detail?: string };
interface HeldAnswer {
  answer: Answer;
  survivorId?: string;
  evidence?: { facts: string[]; cited: Array<{ entityId: string; descriptionId: string }> };
  note: string;
}

const eyebrow = "font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500";
const buttonPrimary =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const buttonQuiet =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const textarea =
  "mt-1.5 h-20 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";

/** The panel's value as the task's result carries it. */
function toInput(v: EvidenceValue): NonNullable<HeldAnswer["evidence"]> {
  return { facts: v.facts, cited: Object.entries(v.cited).flatMap(([entityId, ids]) => ids.map((descriptionId) => ({ entityId, descriptionId }))) };
}

/** The task's evidence as the panel holds it. */
function toValue(e: HeldAnswer["evidence"]): EvidenceValue {
  if (!e) return EMPTY_EVIDENCE;
  const cited: Record<string, string[]> = {};
  for (const c of e.cited) cited[c.entityId] = [...(cited[c.entityId] ?? []), c.descriptionId];
  return { facts: e.facts as MergeFact[], cited };
}

const sameEvidence = (a: HeldAnswer["evidence"], b: HeldAnswer["evidence"]) => JSON.stringify(toValue(a)) === JSON.stringify(toValue(b));

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className={`${eyebrow} mb-2 flex items-center gap-3 after:h-px after:flex-1 after:bg-stone-200 after:content-['']`}>{title}</h2>
      {children}
    </section>
  );
}

export function PairTaskPageView({ data }: { data: PairTaskPage }) {
  const { t } = useTranslation(["decisions", "queries", "work", "entities", "places", "authorities", "threads", "history"]);
  const move = useFetcher<ActionResult>();
  const split = useFetcher<ActionResult>();
  const { a, b } = data;
  const places = data.recordKind === "places";
  const flavour = places ? "place" : a.entityType === "person" && b.entityType === "person" ? "person" : "generic";
  const held = data.result as HeldAnswer | null;
  const [answer, setAnswer] = useState<Answer | null>(held?.answer ?? null);
  const [survivorId, setSurvivorId] = useState<string>(held?.survivorId ?? "");
  const [evidence, setEvidence] = useState<EvidenceValue>(toValue(held?.evidence));
  const [note, setNote] = useState(held?.note ?? "");
  const [releaseNote, setReleaseNote] = useState("");
  const [sendBackNote, setSendBackNote] = useState("");
  const [confirming, setConfirming] = useState<"merge" | "other" | null>(null);
  const busy = move.state !== "idle";
  const codeOf = (id: string | undefined) => (id === a.id ? a.code : id === b.id ? b.code : "");

  const sides: [EvidenceSide, EvidenceSide] = [a, b].map((r) => ({
    entityId: r.id,
    name: r.name,
    code: r.code,
    descriptions: r.descriptions.map((d) => ({ id: d.id, code: d.referenceCode, date: d.dateExpression, title: d.title })),
  })) as [EvidenceSide, EvidenceSide];

  const post = (intent: string, fields: Record<string, string> = {}) =>
    move.submit({ intent, writeId: data.task.writeId, ...fields }, { method: "post" });

  const result = (): HeldAnswer | null => {
    if (answer === "merge") return { answer, survivorId, ...(places ? {} : { evidence: toInput(evidence) }), note };
    if (answer === "apart" || answer === "unsure") return { answer, note };
    return null;
  };
  const ready =
    answer === "merge" ? !!survivorId && (places || evidenceReady(evidence, sides)) : answer === "unsure" ? note.trim() !== "" : answer === "apart";

  const typeLabel = (type: string | null) =>
    type === "person" ? t("decisions:typePerson") : type === "family" ? t("decisions:typeFamily") : type === "corporate" ? t("decisions:typeCorporate") : "—";
  // The comparison rows: the records' own fields, then what the
  // descriptions and the record's history say of each.
  const recordKindPath = places ? "/admin/places" : "/admin/entities";
  const identifiers = (places ? (["tgnId"] as const) : (["wikidataId", "viafId", "dbeId"] as const))
    .filter((key) => a[key] || b[key])
    .map((key) => ({ label: t(`${places ? "places" : "entities"}:field.${key}`), a: a[key] ?? "—", b: b[key] ?? "—" }));
  // Nothing is claimed of a deleted record.
  const named = (r: typeof a) => (r.gone === "deleted" ? "—" : <PairDescriptions items={r.descriptions} total={r.descriptionTotal} />);
  const originOf = (r: typeof a) => (r.origin ? <OriginLines origin={r.origin} historyPath={data.may.openRecords ? `${recordKindPath}/${r.id}/history` : null} /> : "—");
  const sourcesOf = (r: typeof a) =>
    r.sources?.is === "text"
      ? r.sources.text
      : r.sources?.is === "parts"
        ? partsText(r.sources.parts, t)
        : r.sources
          ? t("decisions:pairTask.sourcesWithheld")
          : r.gone === "deleted"
            ? "—"
            : t("decisions:pairProvNone");
  const context: CollationField[] = [
    { label: t("decisions:pairRowNamedIn"), a: named(a), b: named(b), same: false },
    ...(["entities", "places"] as const).map((kind) => ({
      label: t(kind === "entities" ? "decisions:pairRowEntities" : "decisions:pairRowPlaces"),
      a: <NeighbourList items={a[kind]} other={b[kind]} basePath={`/admin/${kind}`} linked={data.may.openRecords} />,
      b: <NeighbourList items={b[kind]} other={a[kind]} basePath={`/admin/${kind}`} linked={data.may.openRecords} />,
      same: false,
    })),
    {
      label: t("decisions:pairRowOrigin"),
      a: originOf(a),
      b: originOf(b),
      same: false,
    },
  ];
  const fields: CollationField[] = places
    ? [
        { label: t("places:field.label"), a: a.name, b: b.name },
        { label: t("places:field.placeType"), a: a.placeType ?? "—", b: b.placeType ?? "—" },
        { label: t("places:field.nameVariants"), a: a.nameVariants.join("; ") || "—", b: b.nameVariants.join("; ") || "—" },
        ...identifiers,
        ...context,
      ]
    : [
        { label: t("entities:field.displayName"), a: a.name, b: b.name },
        { label: t("entities:field.entityType"), a: typeLabel(a.entityType), b: typeLabel(b.entityType) },
        { label: t("entities:field.datesOfExistence"), a: a.dates ?? "—", b: b.dates ?? "—" },
        { label: t("entities:field.nameVariants"), a: a.nameVariants.join("; ") || "—", b: b.nameVariants.join("; ") || "—" },
        { label: t("entities:field.sources"), a: sourcesOf(a), b: sourcesOf(b) },
        ...identifiers,
        ...context,
      ];

  const answerLabel = (x: Answer) =>
    x === "merge" ? t(`decisions:pairTask.outMerge_${flavour}`) : x === "apart" ? t(`decisions:pairTask.outApart_${flavour}`) : t("decisions:pairTask.outUnsure");
  const answerHelp = (x: Answer) =>
    x === "merge" ? t(places ? "decisions:pairTask.outMergeHelpPlace" : "decisions:pairTask.outMergeHelp") : x === "apart" ? t("decisions:pairTask.outApartHelp") : t("decisions:pairTask.outUnsureHelp");

  const refusal = (r: ActionResult | undefined) => {
    if (!r || r.ok) return null;
    const own = ["already_merged", "already_ruled", "evidence_refused", "link_collision", "record_changed", "not_allowed"];
    const known = ["note_required", "invalid_result", "changed", "steward_required"];
    const entryLinks = r.reason === "link_collision" ? entryLinkRefusalFromDetail(r.detail) : null;
    const text = entryLinks
      ? entryLinkRefusalMessage(t, entryLinks)
      : own.includes(r.reason ?? "")
      ? t(`decisions:pairTask.refused_${r.reason}`)
      : t(accessRefusalKey(r.reason) ?? (known.includes(r.reason ?? "") ? `queries:error_${r.reason}` : "queries:error_failed"));
    return <p className="mt-3 font-sans text-sm text-stone-800">{text}</p>;
  };

  return (
    <div className="mx-auto max-w-[980px] px-6 py-7">
      <p className={eyebrow}>{t("work:kind.authorities.duplicate-pair")}</p>
      <h1 className="mt-1 font-serif text-[1.75rem] font-semibold leading-tight text-indigo">
        {a.name.trim() === b.name.trim() ? a.name : `${a.name} · ${b.name}`}
      </h1>
      <p className="mt-1 font-mono text-13 text-stone-600">
        {a.code} · {b.code}
      </p>
      {[a, b].map((r) =>
        r.gone ? (
          <p key={r.id} className="mt-1 font-sans text-sm text-stone-800">
            {r.gone === "deleted"
              ? t("decisions:pairTask.goneDeleted", { code: r.code })
              : r.goneInto
                ? t("decisions:pairTask.goneMergedInto", { code: r.code, survivor: r.goneInto })
                : t("decisions:pairTask.goneMerged", { code: r.code })}
          </p>
        ) : null,
      )}
      <p className="mt-2 font-sans text-13 text-stone-600">
        {t(`work:state.${data.task.state}`)}
        {data.project ? ` · ${data.project.name}` : ""}
        {data.filer ? ` · ${t("decisions:pairTask.madeBy")} ${data.filer}` : ""}
        {data.assignee ? ` · ${t("queries:assignedTo", { name: data.assignee.name })}` : ""}
      </p>
      <ChangeReviewer change={data.reviewerChange} showReviewer />

      {held && (data.may.review || data.task.state === "done") && (
        <Section title={t("decisions:pairTask.proposed")}>
          <div className="rounded-lg border border-stone-200 px-5 py-4">
            <p className="font-sans text-sm font-semibold text-indigo">{answerLabel(held.answer)}</p>
            {held.answer === "merge" && (
              <p className="mt-1 font-sans text-13 text-stone-700">
                {t("decisions:pairTask.survivor")}: <span className="font-mono text-verdigris-deep">{codeOf(held.survivorId)}</span>
              </p>
            )}
            {held.evidence && (
              <div className="mt-2 font-sans text-13 text-stone-700">
                <p>
                  <span className="font-semibold">{t("decisions:pairTask.evidence")}:</span>{" "}
                  {held.evidence.facts.map((f) => t(`authorities:merge_evidence.fact.${f}`)).join(", ")}
                </p>
                {held.evidence.cited.map((c) => {
                  const side = c.entityId === a.id ? a : b;
                  const d = side.descriptions.find((x) => x.id === c.descriptionId);
                  return (
                    <p key={`${c.entityId}-${c.descriptionId}`} className="mt-0.5">
                      <span className="font-mono">{side.code}</span> · {d ? `${d.referenceCode} · ${d.title}` : c.descriptionId}
                    </p>
                  );
                })}
              </div>
            )}
            {held.note && <p className="mt-2 whitespace-pre-wrap font-serif text-15 text-stone-800">{held.note}</p>}
          </div>
        </Section>
      )}

      {data.facts && (
        <Section title={t("decisions:pairTask.sectFacts")}>
          <DuplicateFacts facts={data.facts} />
        </Section>
      )}

      <Section title={t("decisions:pairTask.sectRecords")}>
        <RecordCollation fields={fields} leftCode={a.code} rightCode={b.code} />
        {data.may.fileSplit && (
          <div className="mt-3 flex flex-wrap gap-2">
            {[a, b].map((r) => (
              <button key={r.id} type="button" className={buttonQuiet} disabled={split.state !== "idle"} onClick={() => split.submit({ intent: "file_split", recordId: r.id }, { method: "post" })}>
                {t("decisions:pairTask.makeSplitTask")} · <span className="ml-1 font-mono">{r.code}</span>
              </button>
            ))}
          </div>
        )}
        {split.data?.ok && <p className="mt-2 font-sans text-sm text-stone-700">{t("work:result.filed", { count: 1 })}</p>}
        {refusal(split.data)}
      </Section>

      {data.may.take && (
        <div className="mt-7">
          <button type="button" className={buttonPrimary} disabled={busy} onClick={() => post("take")}>
            {t("queries:take")}
          </button>
          {refusal(move.data)}
        </div>
      )}

      {data.may.answer && (
        <Section title={t("decisions:pairTask.sectAnswer")}>
          {/* A fieldset is as wide as its content's longest line unless told otherwise (min-w-0), and the evidence lists hold long titles. */}
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="sr-only">{t("decisions:pairTask.sectAnswer")}</legend>
            {(["merge", "apart", "unsure"] as const).map((x) => {
              const on = answer === x;
              return (
                <div key={x} className={`min-w-0 max-w-full rounded-lg border px-3.5 py-3 ${on ? "border-indigo bg-indigo-wash" : "border-stone-200 bg-white"}`}>
                  <label className="flex cursor-pointer items-start gap-3">
                    <input type="radio" name="pair-answer" checked={on} onChange={() => setAnswer(x)} className="mt-1 flex-none accent-indigo" />
                    <span className="flex min-w-0 flex-col gap-0.5 break-words">
                      <span className="font-sans text-sm font-semibold text-indigo">{answerLabel(x)}</span>
                      <span className="font-sans text-13 text-stone-600">{answerHelp(x)}</span>
                    </span>
                  </label>
                  {on && x === "merge" && (
                    <div className="mt-3 min-w-0 border-t border-stone-200 pt-3">
                      <p className="font-sans text-sm font-medium text-stone-700">{t("decisions:pairTask.survivor")}</p>
                      <div className="mt-1 flex flex-wrap gap-2">
                        {[a, b].map((r) => (
                          <label key={r.id} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 ${survivorId === r.id ? "border-verdigris bg-verdigris-wash" : "border-stone-300 bg-white"}`}>
                            <input type="radio" name="pair-survivor" checked={survivorId === r.id} onChange={() => setSurvivorId(r.id)} className="accent-verdigris" />
                            <span className="font-mono text-13 text-indigo">{r.code}</span>
                          </label>
                        ))}
                      </div>
                      {!places && (
                        <div className="mt-4 min-w-0">
                          <MergeEvidencePanel
                            sides={sides.map((s) => ({ ...s, role: survivorId ? (s.entityId === survivorId ? "survivor" : "retired") : null }))}
                            shape={evidenceShape(a.entityType, b.entityType)}
                            value={evidence}
                            onChange={setEvidence}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </fieldset>
          <label className="mt-4 block font-sans text-sm font-medium text-stone-700">
            {t("decisions:pairTask.noteLabel")}
            <textarea value={note} onChange={(e) => setNote(e.target.value)} className={textarea} />
          </label>
          <p className="mt-2 font-sans text-13 text-stone-600">
            {data.shared ? t("decisions:pairTask.reviewFirst") : t("decisions:pairTask.reviewFirstWorkspace")}
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" className={buttonPrimary} disabled={busy || !ready} onClick={() => post("submit", { result: JSON.stringify(result()) })}>
              {answer && data.reviewWaived[answer] ? t("queries:submitRuling") : t("queries:submitForReview")}
            </button>
          </div>
          {refusal(move.data)}
        </Section>
      )}

      {data.may.release && (
        <Section title={t("queries:release")}>
          <label className="block font-sans text-sm font-medium text-stone-700">
            {t("queries:releaseNoteLabel")}
            <textarea value={releaseNote} onChange={(e) => setReleaseNote(e.target.value)} className={textarea} />
          </label>
          <p className="mt-1 font-sans text-13 text-stone-500">{t("queries:releaseNoteHint")}</p>
          <button type="button" className={`${buttonQuiet} mt-2`} disabled={busy || releaseNote.trim() === ""} onClick={() => post("release", { note: releaseNote })}>
            {t("queries:release")}
          </button>
        </Section>
      )}

      {data.may.review && held && (
        <Section title={t("queries:approve")}>
          {held.answer === "merge" && <p className="font-sans text-13 text-stone-600">{t("decisions:pairTask.approveLine")}</p>}
          {data.may.approve ? (
            <button type="button" className={`${buttonPrimary} mt-2`} disabled={busy} onClick={() => setConfirming(held.answer === "merge" ? "merge" : "other")}>
              {t("queries:approve")}
            </button>
          ) : (
            <p className="mt-2 font-sans text-sm text-stone-800">{t("decisions:pairTask.refused_not_allowed")}</p>
          )}
          <label className="mt-5 block font-sans text-sm font-medium text-stone-700">
            {t("queries:sendBackNoteLabel")}
            <textarea value={sendBackNote} onChange={(e) => setSendBackNote(e.target.value)} className={textarea} />
          </label>
          <button type="button" className={`${buttonQuiet} mt-2`} disabled={busy || sendBackNote.trim() === ""} onClick={() => post("send_back", { note: sendBackNote })}>
            {t("queries:sendBack")}
          </button>
          {refusal(move.data)}
        </Section>
      )}

      {data.notes.length > 0 && (
        <Section title={t("queries:notesHeading")}>
          <ul className="flex flex-col gap-3">
            {data.notes.map((n, i) => (
              <li key={i} className="font-sans text-sm text-stone-700">
                <p className="text-13 text-stone-500">{t(`queries:event_${n.event}`, { name: n.by })}</p>
                <p className="whitespace-pre-wrap font-serif text-15 text-stone-800">{n.note}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={t("threads:title")}>
        <TaskComments comments={data.comments} />
      </Section>

      {confirming === "merge" && held && (
        <PairMergeDialog
          title={t("decisions:mergeModalTitle", { name: a.name.trim() === b.name.trim() ? a.name : `${a.name} · ${b.name}` })}
          options={[
            { code: a.code, loadLine: t("decisions:pairLoad", { count: a.descriptionTotal, formattedCount: String(a.descriptionTotal) }) },
            { code: b.code, loadLine: t("decisions:pairLoad", { count: b.descriptionTotal, formattedCount: String(b.descriptionTotal) }) },
          ]}
          defaultSurvivorCode={codeOf(held.survivorId) || null}
          initialEvidence={toValue(held.evidence)}
          reasonPlaceholder={t("queries:editNoteLabel")}
          pending={busy}
          evidence={places ? undefined : { sides, shape: evidenceShape(a.entityType, b.entityType) }}
          onCancel={() => setConfirming(null)}
          onConfirm={(survivorCode, reason, chosen) => {
            const survivor = survivorCode === a.code ? a.id : b.id;
            const edited: HeldAnswer = { ...held, survivorId: survivor, ...(chosen ? { evidence: toInput(chosen) } : {}) };
            const changed = survivor !== held.survivorId || (!!chosen && !sameEvidence(edited.evidence, held.evidence));
            setConfirming(null);
            if (changed) post("edit", { result: JSON.stringify(edited), note: reason });
            else post("approve", reason.trim() ? { note: reason } : {});
          }}
        />
      )}
      {confirming === "other" && held && (
        <DismissDialog
          tone="neutral"
          title={answerLabel(held.answer)}
          body={answerHelp(held.answer)}
          confirmLabel={t("queries:approve")}
          pending={busy}
          onCancel={() => setConfirming(null)}
          onConfirm={(reason) => {
            setConfirming(null);
            post("approve", reason.trim() ? { note: reason } : {});
          }}
        />
      )}
    </div>
  );
}

// @version v0.12.0
