/**
 * Preservation Pages — Shared Parts
 *
 * This module holds the pieces the federation's preservation page and
 * the page of one OCFL object share: the fixity status badge, the
 * section label with its hairline, and the formatters for the values the
 * registry stores (a size, a day, the label keys of a location type, a
 * method or an event kind), and the error state both pages show when the
 * federation's stored policy does not parse.
 *
 * The badge keeps the design system's one badge shape (`BADGE_SHAPE`)
 * and gives each status its colour pair: verdigris for verified, stone
 * with a clock for a check due, saffron with a clock for overdue, white
 * with a stone ring for never checked, madder with an alert for failing
 * (as the capture badges draw failure), and parchment with a history
 * icon for out of date.
 *
 * Sizes are decimal, in GB from one gigabyte and in MB below it, with
 * the language's separators; days are ISO dates, shown in mono.
 *
 * @version v0.11.0
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Clock, History, TriangleAlert } from "lucide-react";
import { BADGE_SHAPE } from "../workflow/status-badge";
import type { CopyStatusName } from "../../lib/preservation/ledger";

const STATUS_STYLES: Record<CopyStatusName, string> = {
  ok: "bg-verdigris-tint text-verdigris-deep",
  due: "bg-stone-100 text-stone-700",
  overdue: "bg-saffron-tint text-saffron-deep",
  "never-checked": "bg-white text-stone-600 ring-1 ring-inset ring-stone-300",
  failing: "bg-madder-tint text-madder-deep",
  stale: "bg-parchment-deep text-stone-700",
};

const STATUS_ICONS: Partial<Record<CopyStatusName, typeof Clock>> = {
  due: Clock,
  overdue: Clock,
  failing: TriangleAlert,
  stale: History,
};

/** A registry value with hyphens, as a locale key. */
export const keyOf = (value: string) => value.replace(/-/g, "_");

export function FixityBadge({ status }: { status: CopyStatusName }) {
  const { t } = useTranslation("preservation");
  const Icon = STATUS_ICONS[status];
  return (
    <span className={`${BADGE_SHAPE} gap-1 whitespace-nowrap ${STATUS_STYLES[status]}`} data-status={status}>
      {Icon && <Icon className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />}
      {t(`status.${keyOf(status)}`)}
    </span>
  );
}

/**
 * What both pages show when the federation's stored policy does not
 * parse: no status can be computed without it, so neither page lists
 * anything.
 */
export function PolicyError() {
  const { t } = useTranslation("preservation");
  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <h1 className="font-serif text-3xl font-semibold text-indigo">{t("federation.title")}</h1>
      <p className="mt-4 max-w-[72ch] rounded-md border border-stone-300 bg-stone-50 px-3.5 py-2.5 font-sans text-sm text-stone-700" role="alert">
        {t("federation.policy_error")}
      </p>
    </div>
  );
}

/** The uppercase section label with a hairline after it. */
export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <h2 className="mt-7 flex items-center gap-2.5 font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500 after:h-px after:flex-1 after:bg-stone-200">
      {children}
    </h2>
  );
}

/** A size in decimal GB or MB, in the language's notation. */
export function formatSize(bytes: number, language: string): string {
  const gb = bytes >= 1e9;
  return new Intl.NumberFormat(language === "es" ? "es-CO" : "en-US", {
    style: "unit",
    unit: gb ? "gigabyte" : "megabyte",
    unitDisplay: "short",
    minimumFractionDigits: gb ? 2 : 1,
    maximumFractionDigits: gb ? 2 : 1,
  }).format(bytes / (gb ? 1e9 : 1e6));
}

/** A count with the language's separators. */
export function formatCount(n: number, language: string): string {
  return new Intl.NumberFormat(language === "es" ? "es-CO" : "en-US").format(n);
}

/** The ISO date of a time in epoch milliseconds. */
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// @version v0.11.0
