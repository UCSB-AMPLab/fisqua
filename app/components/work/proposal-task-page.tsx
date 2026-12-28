/**
 * A record proposal's page, as the steward reviews it
 *
 * This component renders `/tareas/:taskId` for a record proposal
 * (`loadProposalTask`). From top to bottom: the kind, the state and who
 * proposed it from which workspace; for a new record, the record as it
 * would be created (type, name, sort form, variants, the person's
 * surname, given names and office, a place's type and where it is), and
 * where it is kept; for a change, each changed field before and after
 * (`BeforeAfter` for text, values for lists and numbers), with a line
 * when the record has moved since the proposer read it; the cited
 * description, with the name as written there and the role; the
 * proposer's note; the existing records whose name holds the proposed
 * name, and descriptions that mention it.
 *
 * Under them, for a steward who may review it: Approve, Edit before
 * approving (the fields of the proposal, prefilled, and a required
 * note; after an approval refused because a record of the name was made
 * since, a checkbox that confirms a new record all the same), Send back and Decline, each of the last two with a required
 * note. Approving says that Fisqua creates the record and links the
 * cited description, or the cited entry for a proposal filed from the
 * project description editor. The notes the moves carried close the page.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import type { ProposalTaskPage } from "~/lib/tasks/proposal-page.server";
import { accessRefusalKey } from "~/lib/access-refusal";
import { BeforeAfter } from "~/components/queries/before-after";
import { entityRoleLabel, placeRoleLabel } from "~/lib/role-options";
import { radiusDisplay } from "~/lib/radius";
import { RadiusKmInput } from "~/components/authorities/radius-km-input";

const eyebrow = "font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500";
const buttonPrimary = "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const buttonQuiet =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const textarea = "mt-1.5 h-20 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const input = "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className={`${eyebrow} mb-2 flex items-center gap-3 after:h-px after:flex-1 after:bg-stone-200 after:content-['']`}>{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[12rem_1fr] gap-3 border-b border-stone-100 py-1.5 last:border-0">
      <dt className="font-sans text-13 text-stone-500">{label}</dt>
      <dd className="font-serif text-15 text-stone-800">{children}</dd>
    </div>
  );
}

const shown = (v: unknown): string => (v == null || v === "" ? "—" : Array.isArray(v) ? (v.length ? v.join("; ") : "—") : String(v));

type Answer = { ok: boolean; reason?: string; detail?: string };

export function ProposalTaskPageView({ data }: { data: ProposalTaskPage }) {
  const { t, i18n } = useTranslation(["proposals", "work", "entities", "places", "queries"]);
  const radiusText = (metres: number) => {
    const shown = radiusDisplay(metres, i18n.language);
    return shown.key === "radiusWithinOne" ? t("radiusWithinOne") : t("radiusValue", { km: shown.km });
  };
  const move = useFetcher<Answer>();
  const [mode, setMode] = useState<null | "edit" | "decline" | "send_back">(null);
  const [note, setNote] = useState("");
  const [confirmNew, setConfirmNew] = useState(false);
  // Shown once an approval was refused because a record of the name was made since.
  const [sawExisting, setSawExisting] = useState(false);
  const p = data.proposal;
  const [draft, setDraft] = useState<Record<string, unknown>>(p.action === "new" ? { ...p.record } : { ...p.changes });
  // A radius typed that is not one holds the edited approval (`RadiusKmInput`).
  const [radiusInvalid, setRadiusInvalid] = useState(false);
  const post = (intent: string, fields: Record<string, string> = {}) => move.submit({ intent, writeId: data.task.writeId, note, ...fields }, { method: "post" });
  const roleLabel = (code: string) => (data.recordType === "place" ? placeRoleLabel(data.roles.labels, code) : entityRoleLabel(data.roles.labels, code));
  // An approval refused because the new record would not be available in the cited entry's workspace has a message of its own.
  const refused = move.data && !move.data.ok ? (["record_not_visible", "workspace_left"].includes(move.data.detail ?? "") ? move.data.detail! : move.data.reason) : null;
  const open = data.task.state === "in_review";

  if (refused === "record_exists" && !sawExisting) setSawExisting(true);
  const editedResult = () => (p.action === "new" ? { ...p, record: { ...p.record, ...draft }, ...(confirmNew ? { confirmNew: true } : {}) } : { ...p, changes: draft });

  return (
    <div className="mx-auto max-w-3xl px-8 py-10">
      <p className={eyebrow}>{t("work:kind.authorities.proposal")}</p>
      <h1 className="mt-1 font-serif text-2xl font-semibold text-indigo">{p.action === "new" ? p.record.name : (data.change?.current.name as string | undefined) ?? ""}</h1>
      <p className="mt-1 flex flex-wrap items-center gap-2 font-sans text-13 text-stone-600">
        <span className="rounded-full border border-saffron bg-saffron-tint px-2 py-0.5 text-11 font-semibold text-stone-700">{open ? t("inReview") : t(`work:state.${data.task.state}`, { defaultValue: data.task.state })}</span>
        {data.fromWorkspace && <span>{t("fromWs", { workspace: data.fromWorkspace })}</span>}
        {data.proposer && <span>· {data.proposer}</span>}
      </p>

      {p.action === "new" ? (
        <Section title={t("asCreated")}>
          <dl>
            <Row label={t("type")}>{t(p.record.type === "corporate" ? "body" : p.record.type)}</Row>
            <Row label={t("name")}>{p.record.name}</Row>
            {p.record.type !== "place" && <Row label={t("sortName")}>{shown(p.record.sortName || (p.record.type === "person" && p.record.surname && p.record.givenName ? `${p.record.surname}, ${p.record.givenName}` : p.record.name))}</Row>}
            {p.record.type === "person" && (
              <>
                <Row label={t("surname")}>{shown(p.record.surname)}</Row>
                <Row label={t("givenName")}>{shown(p.record.givenName)}</Row>
                <Row label={t("office")}>{shown(p.record.office)}</Row>
              </>
            )}
            {p.record.type === "place" && (
              <>
                <Row label={t("placeType")}>{t(`places:${p.record.placeType}`)}</Row>
                {p.record.coordinatesUnknown ? (
                  <Row label={t("locationText")}>{shown(p.record.locationText)}</Row>
                ) : (
                  <Row label={t("coordinates")}>
                    <span className="font-mono text-13">
                      {shown(p.record.latitude)}, {shown(p.record.longitude)} · {shown(p.record.precision)}
                      {p.record.uncertaintyM ? ` · ${radiusText(p.record.uncertaintyM)}` : ""}
                    </span>
                  </Row>
                )}
              </>
            )}
            <Row label={t("variants")}>{shown(p.record.variants)}</Row>
            <Row label={t("roleCited")}>{roleLabel(p.record.cited.role)}</Row>
            <Row label={t("nameAsWritten")}>{p.record.cited.nameAsWritten}</Row>
            <Row label={t("shared")}>{t("sharedValue")}</Row>
          </dl>
        </Section>
      ) : (
        <Section title={t("theChange")}>
          {data.change?.moved && <p className="mb-2 font-sans text-13 text-stone-600">{t("recordMoved")}</p>}
          {data.change?.fields.map((f) => (
            <div key={f.field} className="mt-3">
              <p className="font-sans text-13 text-stone-600">{t(`${data.recordType === "entity" ? "entities" : "places"}:field.${f.field}`, { defaultValue: f.field })}</p>
              {f.field === "uncertaintyM" ? (
                <p className="font-serif text-15 text-stone-800">
                  {typeof f.before === "number" ? radiusText(f.before) : "—"} → {typeof f.after === "number" ? radiusText(f.after) : "—"}
                </p>
              ) : typeof f.before === "string" || typeof f.after === "string" ? (
                <BeforeAfter before={(f.before as string | null) ?? ""} after={(f.after as string | null) ?? ""} />
              ) : (
                <p className="font-serif text-15 text-stone-800">
                  {shown(f.before)} → {shown(f.after)}
                </p>
              )}
            </div>
          ))}
        </Section>
      )}

      <Section title={data.citesEntry ? t("citedEntry") : t("cited")}>
        {data.cited ? (
          <div>
            <p className="font-mono text-13 text-stone-600">{data.cited.referenceCode}</p>
            <p className="font-serif text-15 text-stone-800">{data.cited.title}</p>
            {data.cited.dateExpression && <p className="font-sans text-13 text-stone-500">{data.cited.dateExpression}</p>}
            {data.citedEntryGone && <p className="mt-1 font-sans text-13 text-stone-500">{t("citedEntryGone")}</p>}
          </div>
        ) : (
          <p className="font-sans text-sm text-stone-500">—</p>
        )}
      </Section>

      {data.notes.length > 0 && (
        <Section title={t("theCase")}>
          <ul className="space-y-2">
            {data.notes.map((n, i) => (
              <li key={i} className="font-serif text-15 text-stone-800">
                <span className="font-sans text-13 text-stone-500">{n.by} · </span>
                {n.note}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {p.action === "new" && (
        <>
          <Section title={t("similarRecords")}>
            {data.similar.length === 0 ? (
              <p className="font-sans text-sm text-stone-500">{t("noSimilar")}</p>
            ) : (
              <ul className="space-y-1">
                {data.similar.map((r) => (
                  <li key={r.id} className="font-serif text-15 text-stone-800">
                    <a href={`/admin/${data.recordType === "place" ? "places" : "entities"}/${r.id}`} className="text-indigo hover:underline">
                      {r.name}
                    </a>
                    {r.code && <span className="ml-2 font-mono text-13 text-stone-500">{r.code}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title={t("similar")}>
            {data.mentions.length === 0 ? (
              <p className="font-sans text-sm text-stone-500">—</p>
            ) : (
              <ul className="space-y-1">
                {data.mentions.map((d) => (
                  <li key={d.id} className="font-serif text-15 text-stone-800">
                    <span className="font-mono text-13 text-stone-500">{d.referenceCode}</span> · {d.title}
                    <span className="ml-2 font-sans text-13 text-stone-500">{d.workspace}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </>
      )}

      {data.may.review && open && (
        <section className="mt-8 rounded-lg border border-stone-200 bg-stone-50 p-5">
          {mode === null && (
            <>
              <p className="font-serif text-15 text-stone-700">{p.action === "new" ? (data.citesEntry ? t("approveLineEntry") : t("approveLine")) : t("approveChangeLine")}</p>
              <div className="mt-4 flex flex-wrap gap-3">
                <button type="button" className={buttonPrimary} disabled={!data.may.approve || move.state !== "idle"} onClick={() => post("approve")}>
                  {t("approve")}
                </button>
                <button type="button" className={buttonQuiet} disabled={!data.may.approve} onClick={() => setMode("edit")}>
                  {t("editFirst")}
                </button>
                <button type="button" className={buttonQuiet} onClick={() => setMode("send_back")}>
                  {t("sendBack")}
                </button>
                <button type="button" className={buttonQuiet} disabled={!data.may.approve} onClick={() => setMode("decline")}>
                  {t("decline")}
                </button>
              </div>
            </>
          )}

          {mode === "edit" && (
            <div className="space-y-3">
              {Object.entries(draft)
                .filter(([k, v]) => k !== "cited" && k !== "type" && k !== "coordinatesUnknown" && (typeof v === "string" || typeof v === "number" || v == null))
                .map(([k, v]) => (
                  <label key={k} className="block font-sans text-xs font-medium text-indigo">
                    {t(k, { defaultValue: t(`${data.recordType === "entity" ? "entities" : "places"}:field.${k}`, { defaultValue: k }) })}
                    {k === "uncertaintyM" ? (
                      <RadiusKmInput metres={typeof v === "number" ? v : null} onChange={(m) => setDraft((d) => ({ ...d, uncertaintyM: m }))} onInvalidChange={setRadiusInvalid} className={`${input} mt-1`} />
                    ) : (
                      <input
                        className={`${input} mt-1`}
                        defaultValue={v == null ? "" : String(v)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const next = typeof v === "number" || k === "latitude" || k === "longitude" ? (raw === "" ? null : Number(raw)) : raw;
                          setDraft((d) => ({ ...d, [k]: next }));
                        }}
                      />
                    )}
                  </label>
                ))}
              {p.action === "new" && sawExisting && (
                <label className="flex items-start gap-2 font-sans text-sm text-stone-700">
                  <input type="checkbox" className="mt-1 accent-indigo" checked={confirmNew} onChange={(e) => setConfirmNew(e.target.checked)} />
                  {t("confirmNew")}
                </label>
              )}
              <label className="block font-sans text-xs font-medium text-indigo">
                {t("noteRequired")}
                <textarea className={textarea} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <div className="flex gap-3">
                <button type="button" className={buttonPrimary} disabled={!note.trim() || radiusInvalid || move.state !== "idle"} onClick={() => post("edit", { result: JSON.stringify(editedResult()) })}>
                  {t("approve")}
                </button>
                <button type="button" className={buttonQuiet} onClick={() => setMode(null)}>
                  {t("cancel")}
                </button>
              </div>
            </div>
          )}

          {(mode === "decline" || mode === "send_back") && (
            <div className="space-y-3">
              <label className="block font-sans text-xs font-medium text-indigo">
                {mode === "decline" ? t("declineNote") : t("sendBackNote")}
                <textarea className={textarea} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <div className="flex gap-3">
                <button type="button" className={buttonPrimary} disabled={!note.trim() || move.state !== "idle"} onClick={() => post(mode)}>
                  {mode === "decline" ? t("decline") : t("sendBack")}
                </button>
                <button type="button" className={buttonQuiet} onClick={() => setMode(null)}>
                  {t("cancel")}
                </button>
              </div>
            </div>
          )}

          {refused && <p className="mt-3 font-sans text-sm text-madder">{t(accessRefusalKey(refused) ?? `refused.${refused}`, { defaultValue: t("refused.generic") })}</p>}
        </section>
      )}

      {data.declined && <p className="mt-6 font-serif text-15 text-stone-700">{t("declinedWith", { note: data.declined })}</p>}
    </div>
  );
}

// @version v0.12.0
