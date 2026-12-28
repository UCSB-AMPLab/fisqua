/**
 * Admin — Split workbench (full-page)
 *
 * This component is the full-page split surface, the same for every record
 * type, that entities and places share. Nothing is copied silently: a
 * unified assignment table gives every field an Original / Both / New
 * choice (external-ID rows go to exactly one side), both halves get
 * editable, distinct names, and the linked descriptions are divided card
 * by card, on the rich context card. Confirm stays disabled until every
 * row is assigned, the two names differ, and a reason is present; the
 * action writes the reason into the ledger row's `detail.reason`.
 *
 * A description is assigned AS ONE UNIT: one control routes all of that
 * description's junction rows to the new record together, so a
 * multi-role description never straddles the two halves. The ledger
 * still counts junction rows (`movedLinks`), unchanged by the grouping.
 *
 * The cards' role labels come from `roleLabel`, which a relation side
 * asks for its relation role's label.
 *
 * A split task's page is this page with `task`: the holder submits the
 * split for review in place of splitting it, and a reviewer sees the
 * doer's choices read-only, with the task's moves in place of the form.
 * The task bar sits above the page's notices. Every field, button and
 * select keeps a bottom scroll margin a little taller than the sticky
 * action bar, so the browser never scrolls a focused row under the bar.
 * The record's links from entries are listed a page at a time; the next
 * page is asked for at the page's own address with every search
 * parameter kept (`entryLinksPageUrl`), `task` included.
 *
 * @version v0.12.0
 */

import { useEffect, useState, useMemo } from "react";
import { Form, useFetcher, useLocation, useNavigate } from "react-router";
import { GitFork, CircleX, Info, AlertTriangle, RefreshCw } from "lucide-react";
import { LinkedDescriptionContextCard } from "./linked-description-context-card";
import {
  WorkbenchActionBar,
  ACTION_BAR_META_ROW_CLASSES,
} from "./workbench-action-bar";
import type { LinkedDescriptionCardList } from "~/lib/authority-linked-context.server";
import { useFormatters } from "~/lib/use-formatters";

export interface SplitFieldRow {
  key: string;
  label: string;
  value: string | null;
  /** three = Original/Both/New; twoSided = Original/New (external IDs). */
  mode: "three" | "twoSided";
}

type Choice = "" | "original" | "both" | "new";

/**
 * The page's column. Each field keeps clear of the sticky action bar
 * (about 150px tall) when the browser scrolls it into view, so a focused
 * row never sits under the bar.
 */
export const WORKBENCH_CLASSES =
  "mx-auto max-w-[1200px] px-6 py-7 [&_button]:scroll-mb-44 [&_input]:scroll-mb-44 [&_select]:scroll-mb-44 [&_textarea]:scroll-mb-44";

/**
 * The page's own address asking for the entry links from `offset`: every
 * search parameter the page has is kept, `task` included, so a task's
 * holder or reviewer asks under the task as the page itself did.
 */
export function entryLinksPageUrl(pathname: string, search: string, offset: number): string {
  const params = new URLSearchParams(search);
  params.set("entryLinksOffset", String(offset));
  return `${pathname}?${params.toString()}`;
}

export function SplitWorkbench({
  eyebrow,
  record,
  recordCode,
  cards,
  entryLinks = [],
  entryLinksTotal,
  entryLinksPageSize,
  showAsRecorded,
  roleLabel,
  placeRoleLabel,
  fieldRows,
  nameVariantRows,
  initialName,
  nameLabel,
  recordUpdatedAt,
  conflictModifiedAt,
  noCodePrefix = false,
  t,
  task,
}: {
  eyebrow: string;
  record: string;
  recordCode: string;
  cards: LinkedDescriptionCardList;
  /** The workspace's links to the record from entries in the project description editor; each can go to the new record. */
  /** A link on an entry the person may not open comes unnamed (`hidden`), with no title, role or code. */
  entryLinks?: Array<{ id: string; role: string | null; entryTitle: string | null; volumeCode: string | null; hidden?: boolean }>;
  /** How many entry links the record has in the workspace; the page lists them a page at a time. */
  entryLinksTotal?: number;
  entryLinksPageSize?: number;
  showAsRecorded: boolean;
  roleLabel: (role: string, relationSide?: boolean) => string;
  placeRoleLabel: (role: string) => string;
  fieldRows: SplitFieldRow[];
  nameVariantRows: SplitFieldRow[];
  initialName: string;
  nameLabel: string;
  recordUpdatedAt: number | string;
  conflictModifiedAt: number | null;
  /** The split was refused: the agency has no prefix for the new record's code. */
  noCodePrefix?: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
  /**
   * The split as a task's work: `answer`, the holder submits it for
   * review in place of splitting; `review` and `read`, the page shows the
   * doer's choices read-only, with `actions` in place of the form.
   */
  task?: SplitTaskMode;
}) {
  const navigate = useNavigate();
  const { formatDateTime } = useFormatters();
  const allRows = useMemo(
    () => [...fieldRows, ...nameVariantRows],
    [fieldRows, nameVariantRows],
  );

  const initial = task?.initial ?? null;
  const readOnly = !!task && task.mode !== "answer";
  const [choices, setChoices] = useState<Record<string, Choice>>(() => {
    const init: Record<string, Choice> = {};
    for (const r of allRows) init[r.key] = (initial?.choices[r.key] as Choice | undefined) ?? "";
    return init;
  });
  const [nameA, setNameA] = useState(initial?.nameA ?? initialName);
  const [nameB, setNameB] = useState(initial?.nameB ?? initialName);
  // Description ids routed to the new record. A whole description (all
  // its junction rows) moves as one unit — never split across halves.
  const [toNew, setToNew] = useState<Set<string>>(() =>
    initial ? new Set(cards.cards.filter((c) => c.linkIds.some((id) => initial.linkIds.includes(id))).map((c) => c.descriptionId)) : new Set(),
  );
  const [reason, setReason] = useState(initial?.reason ?? "");
  // Entry links routed to the new record, one by one.
  const [entryToNew, setEntryToNew] = useState<Set<string>>(() => new Set(initial?.entryLinkIds ?? []));
  // Later pages of the entry links, asked for one at a time and added after the first, so what was checked stays.
  const location = useLocation();
  const moreEntryLinks = useFetcher<{ entryLinks?: { links: NonNullable<typeof entryLinks> } }>();
  const [laterEntryLinks, setLaterEntryLinks] = useState<NonNullable<typeof entryLinks>>([]);
  useEffect(() => {
    const page = moreEntryLinks.data?.entryLinks?.links;
    if (!page) return;
    setLaterEntryLinks((held) => {
      const seen = new Set([...entryLinks, ...held].map((l) => l.id));
      return [...held, ...page.filter((l) => !seen.has(l.id))];
    });
  }, [moreEntryLinks.data]);
  const shownEntryLinks = useMemo(() => [...entryLinks, ...laterEntryLinks], [entryLinks, laterEntryLinks]);
  const toggleEntryLink = (id: string) =>
    setEntryToNew((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const setChoice = (key: string, choice: Choice) => {
    if (!readOnly) setChoices((prev) => ({ ...prev, [key]: choice }));
  };

  const toggleCard = (descriptionId: string) =>
    !readOnly &&
    setToNew((prev) => {
      const next = new Set(prev);
      if (next.has(descriptionId)) next.delete(descriptionId);
      else next.add(descriptionId);
      return next;
    });

  const unassignedCount = allRows.filter((r) => choices[r.key] === "").length;
  const namesIdentical =
    nameA.trim() === nameB.trim() || nameB.trim().length === 0;
  const reasonEmpty = reason.trim().length === 0;
  const confirmDisabled = unassignedCount > 0 || namesIdentical || reasonEmpty;

  const blocker =
    unassignedCount > 0
      ? t("splitBlockerUnassigned", { count: unassignedCount })
      : namesIdentical
        ? t("splitBlockerNames")
        : reasonEmpty
          ? t("splitBlockerReason")
          : "";

  const newCardCount = toNew.size;
  const originalCardCount = Math.max(0, cards.totalCards - newCardCount);

  // The junction-row ids to route to the new record — every link on a
  // routed description card, flattened (the action moves each one).
  const linkIdsToNew = useMemo(
    () =>
      cards.cards
        .filter((c) => toNew.has(c.descriptionId))
        .flatMap((c) => c.linkIds),
    [cards.cards, toNew],
  );

  const originalSummary = t("splitDescriptionsUnit", { count: originalCardCount });
  const newSummary = t("splitDescriptionsUnit", { count: newCardCount });

  return (
    <div className={WORKBENCH_CLASSES}>
      {/* Page head */}
      <p className="text-11 font-semibold uppercase tracking-[0.12em] text-stone-500">
        {eyebrow}
      </p>
      <h1 className="mt-1 font-serif text-[2rem] font-semibold leading-[1.2] tracking-[-0.005em] text-indigo">
        {t("splitHeading")}
      </h1>
      <p className="mt-2 max-w-[60ch] font-serif text-base leading-[1.6] text-indigo-soft">
        {t("splitIntro")}
      </p>

      {task?.bar}

      {/* Conflict notice */}
      {conflictModifiedAt != null && (
        <div className="mt-6 flex items-start gap-3 rounded-lg border border-madder-soft bg-madder-tint px-4 py-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 flex-shrink-0 text-madder-deep" strokeWidth={1.5} />
          <div className="flex-1">
            <p className="text-15 font-semibold text-madder-deep">
              {t("conflictTitle")}
            </p>
            <p className="mt-1 text-13 text-madder-deep">
              {t("conflictBody", {
                time: formatDateTime(conflictModifiedAt),
              })}
            </p>
            <button
              type="button"
              onClick={() => navigate(0)}
              className="mt-3 inline-flex items-center gap-2 rounded-md bg-indigo px-4 py-2 text-13 font-semibold text-parchment hover:bg-indigo-deep"
            >
              <RefreshCw className="h-4 w-4" strokeWidth={1.5} />
              {t("conflictReload")}
            </button>
          </div>
        </div>
      )}

      {noCodePrefix && (
        <p role="alert" className="mt-6 rounded-lg border border-madder-soft bg-madder-tint px-4 py-3 text-15 text-madder-deep">
          {t("noCodePrefix")}
        </p>
      )}

      {/* Record banner */}
      <div className="mt-6 flex items-center gap-3 rounded-lg border border-stone-200 bg-stone-50 px-4 py-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-md bg-indigo-tint">
          <GitFork className="h-4 w-4 text-indigo" strokeWidth={1.5} />
        </span>
        <div>
          <p className="font-serif text-lg text-indigo">{record}</p>
          <p className="font-mono text-13 nums text-stone-500">
            {recordCode} · {t("splitLinkedCount", { count: cards.totalLinks })}
          </p>
        </div>
      </div>

      {/* Assignment table */}
      <div className="mt-8 overflow-hidden rounded-lg border border-stone-200">
        <div className="grid grid-cols-[230px_1fr] bg-stone-50">
          <div className="px-4 py-2 text-11 font-semibold uppercase tracking-wide text-stone-500">
            {t("splitColField")}
          </div>
          <div className="px-4 py-2 text-11 font-semibold uppercase tracking-wide text-stone-500">
            {t("splitColGoesTo")}
          </div>
        </div>

        {/* Name row (special) */}
        <div className="grid grid-cols-[230px_1fr] border-t border-stone-200 px-4 py-3">
          <div className="text-15 font-semibold text-indigo">{nameLabel}</div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-11 text-stone-500">
                {t("splitNameOriginal")}
              </label>
              <input
                type="text"
                value={nameA}
                readOnly={readOnly}
                onChange={(e) => setNameA(e.target.value)}
                className="mt-1 w-full rounded-md border border-stone-300 px-3 py-1.5 text-13 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
              />
            </div>
            <div>
              <label className="text-11 text-stone-500">
                {t("splitNameNew")}
              </label>
              <input
                type="text"
                value={nameB}
                readOnly={readOnly}
                onChange={(e) => setNameB(e.target.value)}
                className={`mt-1 w-full rounded-md border px-3 py-1.5 text-13 focus:outline-none focus:ring-1 ${
                  namesIdentical
                    ? "border-madder ring-1 ring-madder"
                    : "border-stone-300 focus:border-indigo focus:ring-indigo"
                }`}
              />
              {namesIdentical && nameB.trim().length > 0 && (
                <p className="mt-1 flex items-center gap-1 text-11 text-madder-deep">
                  <CircleX className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {t("splitNamesIdentical")}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Field rows */}
        {allRows.map((r) => {
          const choice = choices[r.key];
          const unassigned = choice === "";
          return (
            <div
              key={r.key}
              className={`grid grid-cols-[230px_1fr] items-center border-t border-stone-200 px-4 py-3 ${
                unassigned ? "bg-madder-wash" : "bg-white"
              }`}
            >
              <div>
                <p className="text-15 font-semibold text-indigo">{r.label}</p>
                {r.value && (
                  <p className="font-mono text-13 text-stone-500">{r.value}</p>
                )}
                {unassigned && (
                  <p className="text-11 font-semibold text-madder-deep">
                    {t("splitUnassigned")}
                  </p>
                )}
              </div>
              <div className="flex gap-1.5">
                <SegButton
                  active={choice === "original"}
                  onClick={() => setChoice(r.key, "original")}
                  label={t("splitOriginal")}
                />
                {r.mode === "three" && (
                  <SegButton
                    active={choice === "both"}
                    onClick={() => setChoice(r.key, "both")}
                    label={t("splitBoth")}
                  />
                )}
                <SegButton
                  active={choice === "new"}
                  onClick={() => setChoice(r.key, "new")}
                  label={t("splitNew")}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Divide linked descriptions */}
      <div className="mt-8">
        <div className="flex items-baseline justify-between">
          <h2 className="font-serif text-xl text-indigo">
            {t("splitDivideHeading")}
          </h2>
          <p className="text-13 nums text-stone-500">
            {t("ctxShowing", {
              shown: cards.cards.length,
              cards: cards.totalCards,
              links: cards.totalLinks,
            })}
          </p>
        </div>
        <p className="text-13 text-stone-500">{t("splitDivideNote")}</p>
        <div className="mt-3 overflow-hidden rounded-lg border border-stone-200">
          {cards.cards.length === 0 && (
            <p className="px-4 py-6 text-center text-13 text-stone-500">
              {t("ctxNoLinks")}
            </p>
          )}
          {cards.cards.map((card) => {
            const routed = toNew.has(card.descriptionId);
            return (
              <LinkedDescriptionContextCard
                key={card.descriptionId}
                card={card}
                showAsRecorded={showAsRecorded}
                selectable
                selected={routed}
                onToggle={() => toggleCard(card.descriptionId)}
                destinationLabel={
                  routed ? t("splitDestNew") : t("splitDestOriginal")
                }
                destinationActive={routed}
                roleLabel={roleLabel}
                placeRoleLabel={placeRoleLabel}
                t={t}
              />
            );
          })}
          {cards.hiddenCards > 0 && (
            <p className="border-t border-stone-100 px-4 py-2 text-13 text-stone-400">
              {t("ctxAndMore", { count: cards.hiddenCards })}
            </p>
          )}
        </div>
      </div>

      {shownEntryLinks.length > 0 && (
        <div className="mt-8">
          <h2 className="font-serif text-xl text-indigo">{t("splitEntriesHeading")}</h2>
          <p className="text-13 text-stone-500">{t("splitEntriesNote")}</p>
          <ul className="mt-3 divide-y divide-stone-100 overflow-hidden rounded-lg border border-stone-200">
            {shownEntryLinks.map((l) => {
              const routed = entryToNew.has(l.id);
              return (
                <li key={l.id} className="flex items-center gap-3 px-4 py-2 text-13">
                  <input
                    type="checkbox"
                    checked={routed}
                    disabled={readOnly}
                    onChange={() => toggleEntryLink(l.id)}
                    aria-label={l.hidden ? t("splitEntryHidden") : (l.entryTitle ?? l.volumeCode ?? "")}
                    className="h-4 w-4 accent-indigo"
                  />
                  {l.hidden ? (
                    <span className="min-w-0 flex-1 truncate italic text-stone-500">{t("splitEntryHidden")}</span>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate font-serif text-indigo">{l.entryTitle ?? ""}</span>
                      <span className="font-mono text-xs text-stone-500">{l.volumeCode}</span>
                      <span className="text-stone-600">{l.role ? roleLabel(l.role) : ""}</span>
                    </>
                  )}
                  <span className={routed ? "font-semibold text-indigo" : "text-stone-500"}>{routed ? t("splitDestNew") : t("splitDestOriginal")}</span>
                </li>
              );
            })}
          </ul>
          {(entryLinksTotal ?? 0) > shownEntryLinks.length && (
            <button
              type="button"
              disabled={moreEntryLinks.state !== "idle"}
              onClick={() => moreEntryLinks.load(entryLinksPageUrl(location.pathname, location.search, shownEntryLinks.length))}
              className="mt-2 text-13 font-semibold text-indigo hover:underline disabled:opacity-50"
            >
              {t("splitEntriesMore", { count: Math.min(entryLinksPageSize ?? 100, (entryLinksTotal ?? 0) - shownEntryLinks.length) })}
            </button>
          )}
        </div>
      )}

      {/* Sticky action bar — positioning contract (sticky-in-column,
          opaque bg, z-20) lives in workbench-action-bar.tsx. */}
      <WorkbenchActionBar>
        <div className="flex items-end gap-6">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="split-reason"
              className="text-11 font-semibold uppercase tracking-wide text-stone-500"
            >
              {t("reasonLabel")}{" "}
              <span className="text-madder-deep">{t("reasonRequired")}</span>
            </label>
            <input
              id="split-reason"
              type="text"
              value={reason}
              readOnly={readOnly}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t("reasonPlaceholder")}
              className="mt-1.5 w-full rounded-md border border-stone-300 px-3 py-2 text-13 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>
          {readOnly ? (
            <div className="shrink-0">{task?.actions}</div>
          ) : (
          <Form method="post" className="shrink-0">
            <input type="hidden" name="_action" value={task ? "task_submit" : "split"} />
            {task && Object.entries(task.hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
            <input type="hidden" name="_updatedAt" value={String(recordUpdatedAt)} />
            <input type="hidden" name="nameA" value={nameA} />
            <input type="hidden" name="nameB" value={nameB} />
            <input type="hidden" name="reason" value={reason} />
            <input type="hidden" name="choices" value={JSON.stringify(choices)} />
            <input
              type="hidden"
              name="linkIds"
              value={JSON.stringify(linkIdsToNew)}
            />
            <input type="hidden" name="entryLinkIds" value={JSON.stringify([...entryToNew])} />
            <button
              type="submit"
              disabled={confirmDisabled}
              className={`inline-flex items-center gap-2 rounded-md bg-indigo px-4 py-2.5 text-13 font-semibold text-parchment ${
                confirmDisabled
                  ? "cursor-not-allowed opacity-30"
                  : "hover:bg-indigo-deep"
              }`}
            >
              <GitFork className="h-4 w-4" strokeWidth={1.5} />
              {task ? task.submitLabel : t("splitConfirm")}
            </button>
          </Form>
          )}
        </div>
        <div className={ACTION_BAR_META_ROW_CLASSES}>
          <p className="text-13 text-stone-500">
            {t("splitSummaryOriginal", { summary: originalSummary })}
            {" · "}
            <span className="text-verdigris-deep">
              {t("splitSummaryNew", { summary: newSummary })}
            </span>
          </p>
          {blocker && (
            <p className="flex items-center gap-1 text-13 text-madder-deep">
              <Info className="h-4 w-4" strokeWidth={1.5} />
              {blocker}
            </p>
          )}
        </div>
      </WorkbenchActionBar>
    </div>
  );
}

/** A split page showing a task's work (`SplitWorkbench`'s `task`). */
export interface SplitTaskMode {
  mode: "answer" | "review" | "read";
  /** The doer's split, as their result holds it; null before they submit. */
  initial: { nameA: string; nameB: string; reason: string; choices: Record<string, string>; linkIds: string[]; entryLinkIds?: string[] } | null;
  /** Hidden fields the task's submission carries (`taskId`, `writeId`). */
  hidden: Record<string, string>;
  /** The task bar, above the page's notices. */
  bar: React.ReactNode;
  /** In place of the form, when the page is read-only. */
  actions?: React.ReactNode;
  submitLabel: string;
}

function SegButton({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`h-[30px] rounded-md border px-3 text-13 ${
        active
          ? "border-indigo bg-indigo font-semibold text-parchment"
          : "border-stone-300 bg-white text-stone-500 hover:bg-stone-50"
      }`}
    >
      {label}
    </button>
  );
}

/* @version v0.12.0 */
