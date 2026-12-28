/**
 * Duplicates
 *
 * This route shows the pairs of authority records that may be the same,
 * entities or places, switched by `?type=` (entities by default) and
 * filtered by `?status=` (open by default). It is an entry of the
 * Authorities section. Entity candidates are the pairs the scheduled
 * recheck stored in `duplicate_candidates`, read for the workspace in
 * weight order with the facts that support each
 * (`duplicate-stored.server`); place candidates are still computed on
 * every request by `computeDuplicateCandidates` over the federation's
 * active records. Each pair is shown as a `DuplicatePairCard`.
 *
 * A card is a question, not a form. The scan finds a pair but does not
 * recommend on identity, so the ask stays saffron and open; the
 * direction line below the panes states the mechanical consequence of
 * merging, the code that would survive, because the alternative orphans
 * the descriptions pointing at the other. Provenance sits above the pane
 * hairline as evidence of identity; the description load sits below it
 * as consequence. A place card shows as chips the signals the scan
 * computed: the same name or a near spelling, a shared external id. An
 * entity card shows the stored facts instead (`DuplicateFacts`): the
 * shared-document warning, offices, associates, documents, dates and
 * places. The chips and the facts inform; they are not evidence.
 *
 * No pair is ruled here: every pair is answered through a task. Whoever
 * may assign authority work ticks cards and makes tasks of them in the
 * new-task dialog (`PairTaskDialog`), filed by default in the
 * workspace's standing project; anyone who may take work takes a pair
 * with "Take", which files a task given to them and opens its page, where
 * the two records are compared field by field and an authorities admin
 * can finish the task alone. A card whose pair has an open task shows a
 * task line with a link to it in place of the button, and a card whose
 * last task was approved "can't tell yet" shows that task's note. Where
 * the work system is off nobody can answer a pair, and a line above the
 * list says so.
 *
 * A pair answered "keep both" leaves the list for good: the loader
 * leaves out the pairs with a `separate` or `split` operation in the
 * authority ledger and those a closed task kept apart. The
 * `?status=ruled` view lists the workspace's closed tasks that merged a
 * pair or kept it apart, the latest first, each with a link to its task.
 *
 * The count line above the list (`DuplicateCountLine`) gives the full
 * number of candidate pairs and, for several, says they are sorted by
 * match strength; one pair has no order, so its line says only that it
 * is a candidate pair.
 *
 * Gating is the authorities area plus the `authorities` capability, on
 * loader and action. Both live in `app/lib/duplicates-page.server.ts`,
 * which this module imports only inside them.
 *
 * @version v0.12.0
 */

import { useEffect, useState } from "react";
import { Link, useFetcher, useSearchParams } from "react-router";
import { Trans, useTranslation } from "react-i18next";
import { CheckCheck } from "lucide-react";
import {
  DuplicatePairCard,
  type PairPaneRecord,
} from "~/components/admin/duplicate-pair-card";
import { useFormatters } from "~/lib/use-formatters";
import { DuplicateFacts } from "~/components/admin/duplicate-facts";
// Type-only: the server module must never reach the client bundle, so
// only the shapes travel through this import.
import type {
  EntityType,
  PairSide,
  PairView,
  QueueStatus,
  RecordKind,
  RuledPairRow,
} from "~/lib/duplicates-page.server";
import type { Route } from "./+types/_auth.admin.decisions.duplicates";
import { pageMeta, heading } from "../lib/page-title";
import { PairTaskDialog, type PairFiled } from "~/components/work/pair-task-dialog";

export type { PairView };

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

/**
 * The count line above the queue: the FULL candidate count, with a
 * trailing "+" when the computation itself was capped, the words for
 * one pair or for several (`dupCountLine_one`, `dupCountLine_other`),
 * and a showing-of note when the render cap hides pairs.
 */
export function DuplicateCountLine({
  totalPairs,
  truncated,
  shown,
}: {
  totalPairs: number;
  truncated: boolean;
  shown: number;
}) {
  const { t: ta } = useTranslation("authorities");
  return (
    <p className="mt-6 text-13 nums text-stone-500">
      <span className="font-semibold text-indigo">
        {totalPairs}
        {truncated ? "+" : ""}
      </span>{" "}
      {ta("dupCountLine", { count: totalPairs })}
      {(shown < totalPairs || truncated) && (
        <span className="text-stone-400">
          {" · "}
          {ta("dupShowing", {
            shown,
            total: `${totalPairs}${truncated ? "+" : ""}`,
          })}
        </span>
      )}
    </p>
  );
}

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("sidebar:duplicates"),
  );
}

export async function loader(args: Route.LoaderArgs) {
  const { duplicatesLoader } = await import("~/lib/duplicates-page.server");
  return duplicatesLoader(args);
}

export async function action(args: Route.ActionArgs) {
  const { duplicatesAction } = await import("~/lib/duplicates-page.server");
  return duplicatesAction(args);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** Which question and type wording a pair takes. */
type PairFlavour = EntityType | "place" | "generic";

export default function DecisionDuplicatesPage({
  loaderData,
}: Route.ComponentProps) {
  const { t } = useTranslation("decisions");
  const { t: ta } = useTranslation("authorities");
  const { formatDate, formatNumber } = useFormatters();
  const { kind, status, pairs, ruled, totalPairs, truncated } = loaderData;
  const { tasks } = loaderData;
  const { t: tw } = useTranslation("work");
  const { t: tb } = useTranslation("sidebar");
  // Pairs become tasks: ticked and made into tasks by an admin, or taken
  // one at a time.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [making, setMaking] = useState(false);
  const [filedNote, setFiledNote] = useState<PairFiled | null>(null);
  const takeFetcher = useFetcher();
  useEffect(() => {
    setSelected(new Set());
  }, [kind, status]);
  const [searchParams] = useSearchParams();
  // Static key maps, one translated value per flavour. The pair's
  // flavour picks the entry; no key is ever assembled from data.
  const typeLabels: Record<EntityType | "place", string> = {
    person: t("typePerson"),
    family: t("typeFamily"),
    corporate: t("typeCorporate"),
    place: t("typePlace"),
  };
  const questions: Record<PairFlavour, string> = {
    person: t("pairQuestion_person"),
    family: t("pairQuestion_family"),
    corporate: t("pairQuestion_corporate"),
    place: t("pairQuestion_place"),
    generic: t("pairQuestion_generic"),
  };
  /** Places ask about a place; entities ask about their shared type. */
  const flavourOf = (pair: PairView): PairFlavour => {
    if (kind === "places") return "place";
    if (pair.a.entityType && pair.a.entityType === pair.b.entityType) {
      return pair.a.entityType;
    }
    return "generic";
  };

  /** The shared name, or both names when the two forms differ. */
  const objectOf = (pair: PairView): string => {
    const a = pair.a.name.trim();
    const b = pair.b.name.trim();
    return a === b ? a : `${pair.a.name} · ${pair.b.name}`;
  };

  const paneOf = (side: PairSide): PairPaneRecord => ({
    code: side.code,
    to: `/admin/${kind}/${side.id}`,
    typeLabel:
      kind === "places"
        ? typeLabels.place
        : side.entityType
          ? typeLabels[side.entityType]
          : "",
    provenance: side.provenance ?? t("pairProvNone"),
    descriptionCount: side.descriptionCount,
  });

  /**
   * The mechanical consequence of merging, never a recommendation:
   * the heavier side survives because the alternative orphans its
   * descriptions. An even load leaves the choice open and says so; an
   * even NON-zero load says nothing at all.
   */
  const directionNote = (pair: PairView): React.ReactNode | undefined => {
    const a = pair.a.descriptionCount;
    const b = pair.b.descriptionCount;
    if (a === 0 && b === 0) return t("dirEven");
    if (a === b) return undefined;
    const survivor = a > b ? pair.a : pair.b;
    const count = Math.max(a, b);
    return (
      <Trans
        i18nKey="dirUneven"
        ns="decisions"
        count={count}
        values={{ code: survivor.code, formattedCount: formatNumber(count) }}
        components={[
          <span key="code" className="font-mono text-11 text-indigo-soft" />,
        ]}
      />
    );
  };

  /** The card's chips: what the scan found, never evidence. */
  const signalsOf = (pair: PairView): string[] =>
    pair.signals.map((signal) =>
      signal === "dates"
        ? ta("duplicates.signal.dates", { a: pair.a.dates ?? "—", b: pair.b.dates ?? "—" })
        : ta(`duplicates.signal.${signal}`),
    );

  const kindLink = (next: RecordKind) => {
    const params = new URLSearchParams(searchParams);
    params.set("type", next);
    return `?${params.toString()}`;
  };

  const statusLink = (next: QueueStatus) => {
    const params = new URLSearchParams(searchParams);
    params.set("status", next);
    return `?${params.toString()}`;
  };

  const chipClass = (active: boolean) =>
    `rounded-full px-3 py-1 text-13 font-semibold transition-colors ${
      active
        ? "bg-indigo text-parchment"
        : "border border-stone-300 bg-white text-stone-700 hover:bg-stone-50"
    }`;

  return (
    <div className="mx-auto max-w-[1200px] px-6 py-7">
      <h1 className="font-serif text-[2rem] font-semibold leading-[1.2] tracking-[-0.005em] text-indigo">
        {tb("sidebar:duplicates")}
      </h1>
      <p className="mt-2 max-w-[60ch] font-serif text-base leading-[1.6] text-indigo-soft">
        {t("duplicatesIntro")}
      </p>

      <nav className="mt-6 flex gap-2">
        {(["entities", "places"] as const).map((value) => (
          <Link key={value} to={kindLink(value)} className={chipClass(kind === value)}>
            {value === "entities" ? t("dupTypeEntities") : t("dupTypePlaces")}
          </Link>
        ))}
      </nav>

      <nav className="mt-2 flex gap-2">
        {(["open", "ruled"] as const).map((value) => (
          <Link
            key={value}
            to={statusLink(value)}
            className={chipClass(status === value)}
          >
            {value === "open" ? t("filterOpen") : t("filterRuled")}
          </Link>
        ))}
      </nav>

      {status === "open" && (
        <p className="mt-3 text-13 text-stone-500">{t("dupDismissedNote")}</p>
      )}

      {!tasks.enabled && status === "open" && (
        <p className="mt-3 rounded-md bg-saffron-tint px-3.5 py-2.5 text-13 leading-[1.5] text-stone-700">{t("duplicatesTasksOff")}</p>
      )}

      {status === "ruled" ? (
        <RuledPairList
          rows={ruled}
          linked={tasks.enabled}
          t={t}
          formatDate={formatDate}
          emptyHeading={t("emptyRuledHeading")}
        />
      ) : pairs.length === 0 ? (
        <div className="mt-8 flex flex-col items-center gap-3 rounded-xl border border-stone-200 px-6 py-14 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-md bg-verdigris-tint">
            <CheckCheck className="h-5 w-5 text-verdigris-deep" strokeWidth={1.5} />
          </span>
          <p className="font-serif text-xl text-indigo">{ta("dupEmptyHeading")}</p>
          <p className="measure-36 text-13 text-stone-500">{ta("dupEmptyBody")}</p>
        </div>
      ) : (
        <>
          <DuplicateCountLine totalPairs={totalPairs} truncated={truncated} shown={pairs.length} />

          {filedNote && (
            <p role="status" className="mt-3 rounded-md bg-verdigris-tint px-3.5 py-2.5 font-sans text-sm text-stone-700">
              {filedNote.ok ? tw("result.filed", { count: filedNote.filed }) : tw("result.failed")}
              {filedNote.skipped.length > 0 && <> {tw("result.skipped", { count: filedNote.skipped.length })} {filedNote.skipped.map((label) => label ?? t("pairTask.notFound")).join("; ")}</>}
            </p>
          )}

          {tasks.mayMake && selected.size > 0 && (
            // Held at the top of the list area as you scroll, so you can act on the selection from any card.
            <div className="sticky top-0 z-10 mt-4 flex items-center gap-3 rounded-lg bg-indigo-wash px-3.5 py-2.5 shadow-sm">
              <b className="mr-auto font-sans text-sm font-semibold text-indigo">{t("selectedPairs", { count: selected.size })}</b>
              <button type="button" onClick={() => setSelected(new Set())} className="inline-flex h-[42px] items-center px-1.5 font-sans text-15 font-semibold text-indigo hover:underline">
                {t("clearSelection")}
              </button>
              <button type="button" onClick={() => setMaking(true)} className="inline-flex h-[42px] items-center rounded-lg bg-indigo px-4 font-sans text-15 font-semibold text-white hover:bg-indigo-deep">
                {t("makeTasks", { count: selected.size })}
              </button>
            </div>
          )}

          <div className="mt-3 flex flex-col gap-3">
            {pairs.map((pair) => (
              <DuplicatePairCard
                key={pair.key}
                object={objectOf(pair)}
                contextLine={t("pairContext")}
                left={paneOf(pair.a)}
                right={paneOf(pair.b)}
                question={questions[flavourOf(pair)]}
                directionNote={directionNote(pair)}
                signals={signalsOf(pair)}
                facts={pair.facts ? <DuplicateFacts facts={pair.facts} /> : undefined}
                pending={takeFetcher.state !== "idle"}
                selection={
                  tasks.mayMake && !pair.task
                    ? {
                        checked: selected.has(pair.key),
                        label: objectOf(pair),
                        onChange: (on: boolean) => {
                          const next = new Set(selected);
                          if (on) next.add(pair.key);
                          else next.delete(pair.key);
                          setSelected(next);
                        },
                      }
                    : undefined
                }
                taskLine={pair.task ? <PairTaskLine task={pair.task} shared={!!pair.shared} /> : undefined}
                onTakeIt={
                  tasks.mayTake
                    ? () => takeFetcher.submit({ _action: "takeIt", recordKind: kind, pair: pair.key }, { method: "post" })
                    : undefined
                }
                takeItLabel={tw("action.take")}
                note={
                  pair.unsureNote ? (
                    <>
                      <span className="font-semibold">{t("pairTask.outUnsure")}</span> — {pair.unsureNote}
                    </>
                  ) : undefined
                }
              />
            ))}
          </div>
        </>
      )}

      {making && (
        <PairTaskDialog
          recordKind={kind}
          pairs={pairs
            .filter((p) => selected.has(p.key))
            .map((p) => ({ key: p.key, name: objectOf(p), codes: `${p.a.code} · ${p.b.code}`, shared: !!p.shared }))}
          projects={tasks.projects}
          people={tasks.people}
          onClose={() => setMaking(false)}
          onDone={(result) => {
            setMaking(false);
            setSelected(new Set());
            setFiledNote(result);
          }}
        />
      )}

    </div>
  );
}

/**
 * A card's open task, in place of its button: the kind, the state, who
 * reviews (the federation's stewards for shared records), and a link to
 * the task.
 */
function PairTaskLine({ task, shared }: { task: NonNullable<PairView["task"]>; shared: boolean }) {
  const { t } = useTranslation(["work", "decisions"]);
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-sans text-13 text-stone-600">
      <span className="font-semibold text-indigo">{t("work:kind.authorities.duplicate-pair")}</span>
      <span aria-hidden="true">·</span>
      <span>{t(`work:state.${task.state}`)}</span>
      {(shared || task.reviewerPool) && (
        <>
          <span aria-hidden="true">·</span>
          <span>{t("work:card.reviewer_pool")}</span>
        </>
      )}
      <Link to={`/tareas/${task.id}`} className="ml-2 inline-flex h-[42px] items-center rounded-lg border border-stone-300 bg-white px-4 text-15 font-semibold text-indigo hover:bg-stone-50">
        {t("decisions:openTask")}
      </Link>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Answered rows
// ---------------------------------------------------------------------------

/**
 * The answered view: quiet rows. No controls, since an answer can be read
 * but not taken back: each row carries the two names and codes, the
 * answer, the note and, where tasks can be opened, a link to its task.
 */
function RuledPairList({
  rows,
  linked,
  t,
  formatDate,
  emptyHeading,
}: {
  rows: RuledPairRow[];
  linked: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
  formatDate: (timestamp: number) => string;
  emptyHeading: string;
}) {
  if (rows.length === 0) {
    return (
      <div className="mt-8 flex flex-col items-center gap-3 rounded-xl border border-stone-200 px-6 py-14 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-md bg-verdigris-tint">
          <CheckCheck className="h-5 w-5 text-verdigris-deep" strokeWidth={1.5} />
        </span>
        <p className="font-serif text-xl text-indigo">{emptyHeading}</p>
      </div>
    );
  }

  return (
    <>
      <p className="mt-5 text-13 nums text-stone-500">
        {t("countAnswered", { count: rows.length })}
      </p>
      <div className="mt-3 flex flex-col gap-3">
        {rows.map((row) => {
          const object =
            row.names[0].trim() === row.names[1].trim()
              ? row.names[0].trim()
              : `${row.names[0]} · ${row.names[1]}`;
          return (
            <div key={row.id} className="rounded-lg border border-stone-200 px-6 pb-4 pt-5">
              <h3 className="font-serif text-2xl font-semibold leading-tight tracking-[-0.01em] text-indigo">
                {object}
              </h3>
              <p className="mt-[3px] font-mono text-11 font-medium tracking-[0.04em] text-stone-500">
                {row.codes.filter(Boolean).join(" · ")}
              </p>
              <div className="mt-4 border-t border-stone-200 pt-3 text-13 text-stone-500">
                <span className="font-semibold text-stone-700">
                  {row.answer === "merge"
                    ? t("ruledPairMerged", { code: row.survivorCode ?? "" })
                    : t("ruledPairKeptBoth")}
                </span>
                {row.closedAt ? ` · ${t("ruledOn", { date: formatDate(row.closedAt) })}` : ""}
                {row.note ? ` — ${row.note}` : ""}
                {linked && (
                  <Link to={`/tareas/${row.id}`} className="ml-3 font-semibold text-indigo hover:underline">
                    {t("openTask")}
                  </Link>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

/* @version v0.12.0 */
