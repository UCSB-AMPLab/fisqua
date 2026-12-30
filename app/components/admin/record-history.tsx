/**
 * Admin — The history of a record
 *
 * This component is the body of the four history pages (descriptions,
 * repositories, entities, places): the record's name and code, then one
 * list of everything that has happened to it, newest first, with "Show
 * earlier" under it while there is more. Nothing on it changes anything.
 *
 * Each entry has a title, the date and the people, and what it changed.
 * The title of a change is what was done; when a task caused it, the
 * title is the task's name and what was done goes under it. A field
 * change shows each field with its old and new value, a value longer
 * than `VALUE_CUT` cut, with the whole of it a click away. A change of a
 * list shows the items removed and added, with the two whole values a
 * click away. Values are
 * rendered as text, so markup typed into a field is read as typed.
 *
 * A field is named as its form names it, in the tenant's descriptive
 * standard for a description, and by its stored name when the locale
 * files have no label for it. A value whose content only the database
 * uses is replaced by one line that says it changed. Records, runs and
 * tasks the reader may not open come without a link, and without a name
 * when they may not know it (`app/lib/record-history.server.ts` decides).
 * A comment thread is a link to it on the record's Comments page; none of
 * its text is here.
 *
 * @version v0.12.0
 */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { CircleX, ClipboardList, FilePlus, FileText, GitFork, GitMerge, Link2, Link2Off, MessagesSquare, Pencil, Trash2, type LucideIcon } from "lucide-react";
import { StatePill } from "../work/state-pill";
import { cutValue, type FieldChange, type HistoryEntry, type HistoryRecordType, type HistoryRun, type HistoryValue, type NamedRecord, type OperationEntry, type RecordHistoryPage } from "../../lib/record-history";
import { tStd } from "../../lib/i18n/standard-aware";
import { useFormatters } from "../../lib/use-formatters";
import type { Standard } from "../../lib/standards/types";

const OPERATION_ICONS: Record<OperationEntry["operation"], LucideIcon> = {
  merge: GitMerge,
  split: GitFork,
  separate: CircleX,
  delete: Trash2,
  resolve: FileText,
};
const CHANGE_ICONS = { create: FilePlus, update: Pencil, delete: Trash2, link: Link2, unlink: Link2Off } as const;

/** The key of a field's label, by the type of record that has it. */
const FIELD_KEYS: Record<HistoryRecordType, string> = {
  description: "descriptions_admin:fields.",
  repository: "repositories:field.",
  entity: "entities:field.",
  place: "places:field.",
};

function iconOf(entry: HistoryEntry): LucideIcon {
  if (entry.type === "task") return ClipboardList;
  if (entry.type === "thread") return MessagesSquare;
  if (entry.type === "operation") return OPERATION_ICONS[entry.operation];
  return CHANGE_ICONS[entry.action];
}

function operationTitle(entry: OperationEntry, name: string, t: TFunction): string {
  switch (entry.operation) {
    case "merge":
      return entry.direction === "source" ? t("authorities:histMergedInto", { name }) : t("authorities:histMergedFrom", { name });
    case "split":
      return entry.direction === "source" ? t("authorities:histSplitInto", { name }) : t("authorities:histSplitFrom", { name });
    case "separate":
      return t("authorities:histSeparate", { name });
    case "delete":
      return t("authorities:histDeleted");
    case "resolve":
      return t("authorities:histResolved");
  }
}

/** What was done, and the page of the other record it names. */
function actionOf(entry: Exclude<HistoryEntry, { type: "task" }>, t: TFunction): { text: string; href: string | null } {
  if (entry.type === "change") return { text: t(`history:${entry.action}`), href: null };
  if (entry.type === "thread") return { text: t(entry.action === "start" ? "history:threadStart" : "history:threadResolve"), href: entry.href };
  const name = nameOf(entry.record, t);
  return { text: entry.type === "link" ? t(`history:${entry.action}`, { name }) : operationTitle(entry, name, t), href: entry.record.href };
}

const nameOf = (record: NamedRecord, t: TFunction) => record.name ?? t("history:unknownRecord");

/** A text with records named inside it, as plain text. */
export const partsText = (parts: (string | NamedRecord)[], t: TFunction) =>
  parts.map((p) => (typeof p === "string" ? p : `${nameOf(p, t)}${p.code ? ` (${p.code})` : ""}`)).join("");

function runText(run: HistoryRun, t: TFunction): string {
  const keys = {
    import: ["history:byImport", "history:import"],
    revert: ["history:byReversal", "history:reversal"],
    ruling: ["history:byRuling", "history:ruling"],
    "ruling-revert": ["history:byRulingReversal", "history:rulingReversal"],
  }[run.kind ?? "import"];
  return run.message === null ? t(keys[0]) : t(keys[1], { message: run.message });
}

const LINK = "font-semibold text-indigo hover:underline";

function MaybeLink({ href, className, children }: { href: string | null; className?: string; children: string }) {
  if (href === null) return <span className={className}>{children}</span>;
  return (
    <Link to={href} className={`${className ?? ""} ${LINK}`}>
      {children}
    </Link>
  );
}

function RecordName({ record }: { record: NamedRecord }) {
  const { t } = useTranslation("history");
  return (
    <span>
      <MaybeLink href={record.href}>{nameOf(record, t)}</MaybeLink>
      {record.code && <span className="ml-2 font-mono text-11 text-stone-500">{record.code}</span>}
    </span>
  );
}

/** A long value cut, with the whole of it on request; a short one whole. */
function LongText({ text, children }: { text: string; children: ReactNode }) {
  const { t } = useTranslation("history");
  const cut = cutValue(text);
  const whole = <span className="whitespace-pre-wrap break-words">{children}</span>;
  if (cut === null) return whole;
  return (
    <details className="group">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="whitespace-pre-wrap break-words group-open:hidden">{`${cut}…`} </span>
        <span className={`font-sans text-13 ${LINK} group-open:hidden`}>{t("showWhole")}</span>
        <span className={`hidden font-sans text-13 ${LINK} group-open:inline`}>{t("showLess")}</span>
      </summary>
      {whole}
    </details>
  );
}

function Value({ value, field }: { value: HistoryValue; field: string }) {
  const { t } = useTranslation(["history", "common", "descriptions_admin"]);
  switch (value.is) {
    case "empty":
      return <span className="font-sans text-stone-500">{t("history:emptyValue")}</span>;
    case "flag":
      return <span>{value.value ? t("common:label.yes") : t("common:label.no")}</span>;
    case "record":
      return <RecordName record={value.record} />;
    case "records":
      return (
        <ul>
          {value.records.map((r, i) => (
            <li key={i}>
              <RecordName record={r} />
            </li>
          ))}
        </ul>
      );
    case "parts":
      return (
        <LongText text={partsText(value.parts, t)}>
          {value.parts.map((p, i) => (typeof p === "string" ? p : <RecordName key={i} record={p} />))}
        </LongText>
      );
    case "changed":
      return <span className="font-sans text-13 text-stone-500">{t("history:changedValue")}</span>;
    case "text": {
      const text = field === "descriptionLevel" ? t(`descriptions_admin:level_${value.text}`, { defaultValue: value.text }) : value.text;
      return <LongText text={text}>{text}</LongText>;
    }
  }
}

const COLUMNS = "grid gap-x-6 gap-y-2 font-serif text-15 text-stone-700 sm:grid-cols-2";

function Side({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 whitespace-pre-wrap break-words">
      <p className="font-sans text-11 text-stone-500">{label}</p>
      {children}
    </div>
  );
}

const Items = ({ label, items }: { label: string; items: string[] }) => (
  <Side label={label}>
    <ul>
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  </Side>
);

/** The value of a field that holds a list, which is always text. */
const textOf = (value: HistoryValue) => (value.is === "text" ? value.text : "");

function Fields({ fields, recordType, standard }: { fields: FieldChange[]; recordType: HistoryRecordType; standard: Standard }) {
  const { t } = useTranslation(["history", "descriptions_admin", "repositories", "entities", "places"]);
  return (
    <dl className="mt-3 flex flex-col gap-3 border-t border-stone-200 pt-3">
      {fields.map((f) => (
        <div key={f.field}>
          <dt className="font-sans text-13 font-semibold text-stone-700">{tStd(t, `${FIELD_KEYS[recordType]}${f.field}`, standard, { defaultValue: f.field })}</dt>
          {f.after.is === "changed" ? (
            <dd className="mt-1">
              <Value value={f.after} field={f.field} />
            </dd>
          ) : f.items ? (
            <dd className="mt-1">
              <div className={COLUMNS}>
                {(["removed", "added"] as const).map((side) => f.items![side].length > 0 && <Items key={side} label={t(`history:${side}`)} items={f.items![side]} />)}
              </div>
              <details className="group mt-2">
                <summary className={`cursor-pointer list-none font-sans text-13 ${LINK} [&::-webkit-details-marker]:hidden`}>
                  <span className="group-open:hidden">{t("history:showWhole")}</span>
                  <span className="hidden group-open:inline">{t("history:showLess")}</span>
                </summary>
                <div className={`mt-2 ${COLUMNS}`}>
                  <Side label={t("history:before")}>{textOf(f.before)}</Side>
                  <Side label={t("history:after")}>{textOf(f.after)}</Side>
                </div>
              </details>
            </dd>
          ) : (
            <dd className={`mt-1 ${COLUMNS}`}>
              <Side label={t("history:before")}>
                <Value value={f.before} field={f.field} />
              </Side>
              <Side label={t("history:after")}>
                <Value value={f.after} field={f.field} />
              </Side>
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

function People({ entry }: { entry: HistoryEntry }) {
  const { t } = useTranslation(["history", "authorities", "work"]);
  const { formatIsoDateTime } = useFormatters();
  const when = <span className="font-mono">{formatIsoDateTime(entry.at).slice(0, 16)}</span>;
  if (entry.type === "task") {
    const reviewer = entry.reviewedByStewards ? t("work:card.reviewer_pool") : entry.reviewer && t("history:reviewer", { name: entry.reviewer });
    return (
      <p className="mt-1 font-sans text-13 text-stone-500">
        {t("history:filed")} {when} · {entry.person ? t("history:assignedTo", { name: entry.person }) : t("history:unassigned")}
        {reviewer && ` · ${reviewer}`}
      </p>
    );
  }
  return (
    <p className="mt-1 font-sans text-13 text-stone-500">
      {when} · {entry.person ?? t("authorities:bandUnknownUser")}
      {entry.reviewer && ` · ${t("history:reviewedBy", { name: entry.reviewer })}`}
    </p>
  );
}

function Entry({ entry, recordType, standard }: { entry: HistoryEntry; recordType: HistoryRecordType; standard: Standard }) {
  const { t } = useTranslation(["history", "authorities", "work", "descriptions_admin"]);
  const Icon = iconOf(entry);
  const action = entry.type === "task" ? null : actionOf(entry, t);
  const task = entry.type === "thread" ? null : entry.task;
  const title = task ? { text: t("history:task", { kind: t(task.kindLabelKey) }), href: task.href } : action!;
  const details =
    entry.type === "operation"
      ? [
          entry.movedLinks ? t("authorities:histDetailMoved", { count: entry.movedLinks }) : null,
          entry.droppedLinks ? t("authorities:histDetailDropped", { count: entry.droppedLinks }) : null,
          entry.leftBehind ? t("authorities:histDetailLeft", { count: entry.leftBehind }) : null,
        ].filter((d) => d !== null)
      : [];
  const run = entry.type === "change" || entry.type === "link" ? entry.run : null;
  const note = entry.type === "operation" ? entry.reason : entry.type === "task" || entry.type === "thread" ? null : entry.note;
  return (
    <li data-entry={entry.type} className="flex gap-3 rounded-lg border border-stone-200 px-4 py-3">
      <span className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-indigo-tint">
        <Icon className="h-4 w-4 text-indigo" strokeWidth={1.5} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 font-sans text-15 font-semibold text-indigo">
          <MaybeLink href={title.href}>{title.text}</MaybeLink>
          {entry.type === "task" && <StatePill state={entry.state} />}
        </p>
        {task && action && (
          <p className="mt-0.5 font-sans text-13 text-stone-700">
            <MaybeLink href={action.href}>{action.text}</MaybeLink>
          </p>
        )}
        <People entry={entry} />
        {entry.type === "link" && entry.role && (
          <p className="mt-1 font-sans text-13 text-stone-700">{t("history:role", { role: t(`descriptions_admin:role_${entry.role}`, { defaultValue: entry.role }) })}</p>
        )}
        {run && (
          <p className="mt-1 font-sans text-13 text-stone-700">
            <MaybeLink href={run.href}>{runText(run, t)}</MaybeLink>
          </p>
        )}
        {note && <p className="mt-1.5 font-serif text-15 italic text-indigo-soft">{note}</p>}
        {details.length > 0 && <p className="mt-1 font-sans text-13 text-stone-500">{details.join(" · ")}</p>}
        {entry.type === "change" && entry.fields.length > 0 && <Fields fields={entry.fields} recordType={recordType} standard={standard} />}
      </div>
    </li>
  );
}

export function RecordHistory({
  eyebrow,
  recordType,
  record,
  recordTo,
  standard,
  history,
}: {
  eyebrow: string;
  recordType: HistoryRecordType;
  record: { name: string; code: string | null };
  /** The record's own page. */
  recordTo: string;
  /** The tenant's descriptive standard, which names some description fields its own way; ISAD(G) when it has none. */
  standard: Standard | null;
  history: RecordHistoryPage;
}) {
  const { t } = useTranslation("history");
  const { entries, earlier, latest } = history;
  return (
    <div className="mx-auto max-w-3xl px-8 py-12">
      <p className="font-sans text-11 font-semibold uppercase tracking-[0.12em] text-stone-500">{eyebrow}</p>
      <h1 className="mt-1 font-serif text-[2rem] font-semibold leading-[1.2] tracking-[-0.005em] text-indigo">{t("title")}</h1>
      <p className="mt-2 font-serif text-base text-indigo-soft">
        {record.name} {record.code && <span className="font-mono text-13 text-stone-500">{record.code}</span>}
      </p>
      <Link to={recordTo} className={`mt-2 inline-block font-sans text-13 ${LINK}`}>
        {t("backToRecord")}
      </Link>
      {!latest && (
        <p className="mt-6 font-sans text-13">
          <Link to="?" className={LINK}>
            {t("backToLatest")}
          </Link>
        </p>
      )}
      {entries.length === 0 ? (
        <p className="mt-10 rounded-lg border border-stone-200 px-4 py-8 text-center font-sans text-13 text-stone-500">{latest ? t("empty") : t("noEarlier")}</p>
      ) : (
        <ol className="mt-8 flex flex-col gap-3">
          {entries.map((e) => (
            <Entry key={`${e.type} ${e.id}`} entry={e} recordType={recordType} standard={standard ?? "isadg"} />
          ))}
        </ol>
      )}
      {earlier !== null && (
        <Link
          to={`?before=${encodeURIComponent(earlier)}`}
          className="mt-6 inline-flex items-center rounded-lg border border-stone-300 bg-white px-4 py-2 font-sans text-13 font-semibold text-indigo hover:bg-stone-50"
        >
          {t("showEarlier")}
        </Link>
      )}
    </div>
  );
}

// @version v0.12.0
