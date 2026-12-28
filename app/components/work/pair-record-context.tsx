/**
 * PairRecordContext — what the two records of a pair keep company with
 *
 * This module deals with three cells of the comparison on a possible
 * duplicate's task page (`pair-task-page.tsx`), from the context
 * `loadPairContext` reads:
 *
 *   - `NeighbourList`, the people, families, bodies or places named in
 *     the same descriptions as a record, each with the number of
 *     descriptions it shares. A name both records keep company with is
 *     shown in indigo, one only this side has in gray;
 *   - `OriginLines`, where the record came from, as far as it is
 *     recorded: the import run or the person that created it, the
 *     automatic identification process, a split, the merges into it, and
 *     its identifiers in earlier systems. With none of those a line says
 *     so, and a record it was split from that the reader is not shown is
 *     not named; the date the row was created closes the list either way;
 *   - `PairDescriptions`, the descriptions that name the record, with the
 *     roles it holds in each and the name as the description records it.
 *
 * Names link to their records only for someone who opens those pages
 * (`linked`, `historyPath`): a volunteer reads the task and nothing else.
 *
 * @version v0.12.0
 */

import type { ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import type { PairNeighbour, PairOrigin } from "../../lib/pair-context.server";
import type { PairTaskDescription } from "../../lib/tasks/authority-task-page.server";
import { useFormatters } from "../../lib/use-formatters";

const subLine = "block text-xs leading-[1.5] text-stone-500";

export function NeighbourList({ items, other, basePath, linked }: { items: PairNeighbour[]; other: PairNeighbour[]; basePath: string; linked: boolean }) {
  const { formatNumber } = useFormatters();
  if (items.length === 0) return <>—</>;
  const shared = new Set(other.map((n) => n.id));
  return (
    <ul className="space-y-0.5">
      {items.map((n) => (
        <li key={n.id} className={shared.has(n.id) ? "text-indigo" : "text-stone-500"}>
          {linked ? (
            <Link to={`${basePath}/${n.id}`} className="hover:underline">
              {n.name}
            </Link>
          ) : (
            n.name
          )}{" "}
          <span className="font-mono text-11 text-stone-400">{formatNumber(n.count)}</span>
        </li>
      ))}
    </ul>
  );
}

export function PairDescriptions({ items, total }: { items: PairTaskDescription[]; total: number }) {
  const { t } = useTranslation("decisions");
  const { formatNumber } = useFormatters();
  const more = total - items.length;
  if (items.length === 0) return <>{t("pairLoadNone")}</>;
  return (
    <ul className="flex flex-col gap-1">
      {items.map((d) => (
        <li key={d.id} className="text-13">
          <span className="font-mono text-stone-600">{d.referenceCode}</span> · {d.title}
          {d.dateExpression ? <span className="text-stone-500"> · {d.dateExpression}</span> : null}
          {d.roleLabels.length > 0 ? <span className={subLine}>{d.roleLabels.join(", ")}</span> : null}
          {d.nameAsRecorded ? <span className={subLine}>{t("pairAsRecorded", { name: d.nameAsRecorded })}</span> : null}
        </li>
      ))}
      {more > 0 && <li className="text-13 text-stone-500">{t("pairMoreDescriptions", { count: more, formattedCount: formatNumber(more) })}</li>}
    </ul>
  );
}

export function OriginLines({ origin: o, historyPath }: { origin: PairOrigin; historyPath: string | null }) {
  const { t } = useTranslation(["decisions", "authorities", "history"]);
  const { formatDate, formatNumber } = useFormatters();
  const who = (name: string | null) => name || t("authorities:bandUnknownUser");
  const lines: ReactNode[] = [];
  if (o.journal?.run) {
    const run = o.journal.run;
    lines.push(
      run.visible
        ? t("decisions:pairOriginImport", {
            user: who(o.journal.userName),
            date: formatDate(run.createdAt ?? o.journal.createdAt),
            message: run.message ?? "",
          })
        : t("decisions:pairOriginImportOther", {
            date: formatDate(o.journal.createdAt),
          }),
    );
    if (run.visible && run.filename) {
      lines.push(
        <span className={subLine}>
          {t("decisions:pairOriginFile", { filename: run.filename })}
        </span>,
      );
    }
  } else if (o.journal) {
    lines.push(
      t("decisions:pairOriginCreatedBy", {
        user: who(o.journal.userName),
        date: formatDate(o.journal.createdAt),
      }),
    );
    if (o.journal.note) {
      lines.push(<span className={subLine}>{o.journal.note}</span>);
    }
  }
  if (o.pipeline) {
    const p = o.pipeline;
    lines.push(
      t("decisions:pairOriginPipeline", { date: formatDate(p.createdAt) }),
    );
    const decision = [p.decisionSource, p.decisionRule]
      .filter(Boolean)
      .join(" · ");
    if (decision) {
      lines.push(
        <span className={subLine}>
          {t("decisions:pairOriginPipelineDecision", { decision })}
        </span>,
      );
    }
    if (p.mentionCount != null) {
      lines.push(
        <span className={subLine}>
          {t("decisions:pairOriginPipelineMentions", {
            count: p.mentionCount,
            formattedCount: formatNumber(p.mentionCount),
          })}
        </span>,
      );
    }
    if (p.reasoning) {
      lines.push(
        <span className={`${subLine} line-clamp-4`} title={p.reasoning}>
          {p.reasoning}
        </span>,
      );
    }
  }
  for (const split of o.splitFrom) {
    lines.push(
      t("decisions:pairOriginSplitFrom", {
        name: split.sourceName
          ? `${split.sourceName} (${split.sourceCode ?? ""})`
          : t("history:unknownRecord"),
        user: who(split.userName),
        date: formatDate(split.createdAt),
      }),
    );
  }
  if (o.absorbed) {
    const text = t("decisions:pairOriginAbsorbed", {
      count: o.absorbed.count,
      formattedCount: formatNumber(o.absorbed.count),
    });
    lines.push(historyPath ? <Link to={historyPath} className="hover:underline">{text}</Link> : text);
  }
  if (o.legacyIds.length > 0) {
    lines.push(
      <span className={subLine}>
        {t("decisions:pairOriginLegacy")}:{" "}
        <span className="font-mono text-11">
          {o.legacyIds.map((l) => `${l.provider} ${l.id}`).join(", ")}
        </span>
      </span>,
    );
  }
  if (
    !o.journal &&
    !o.pipeline &&
    o.splitFrom.length === 0 &&
    o.legacyIds.length === 0
  ) {
    lines.unshift(t("decisions:pairOriginNone"));
  }
  lines.push(
    <span className={subLine}>
      {t("decisions:pairOriginRowCreated", { date: formatDate(o.createdAt) })}
    </span>,
  );
  return (
    <ul className="space-y-1">
      {lines.map((line, i) => (
        <li key={i}>{line}</li>
      ))}
    </ul>
  );
}

// @version v0.12.0
