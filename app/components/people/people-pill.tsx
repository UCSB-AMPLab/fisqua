/**
 * People Pill
 *
 * This component is the one pill Fisqua shows for a person's standing
 * in a workspace (Volunteer, Cataloguer, Reviewer), for Lead, the only
 * project role, and, in tables, for a person with no standing. Every
 * screen that marks a person this way uses it, so the colours and the
 * words agree everywhere: Volunteer parchment with a parchment-deep
 * ring, Cataloguer indigo tint, Reviewer white with a sage ring, Lead
 * verdigris tint, and "No standing" stone (`PILL_CLASSES` in
 * `app/lib/people.ts`).
 *
 * It comes in two sizes. `house` is the 10 px uppercase pill that sits
 * beside a name in threads and pickers; `table` is the 12 px sentence-
 * case pill of tables and legends. The label is read from the `people`
 * namespace with the person's pronouns as the i18next context, so in
 * Spanish the pill names a person who chose ella «Revisora» and one who
 * chose none «Revisor/a»; English labels do not change. `title` sets a
 * tooltip, such as the one on a comment's historical pill.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { PILL_CLASSES, pronounContext, type PillKind, type Pronouns } from "../../lib/people";

const SIZE_CLASSES = {
  house: "text-[10px] font-semibold uppercase tracking-[0.06em] px-[7px] py-px rounded-full",
  table: "text-xs px-2 py-0.5 rounded-full",
} as const;

/** The `people` key that labels a pill kind. */
export function pillLabelKey(kind: PillKind | "none"): string {
  return kind === "lead" ? "people:lead" : `people:standing.${kind}`;
}

export function PeoplePill({
  kind,
  pronouns,
  size,
  title,
}: {
  kind: PillKind | "none";
  pronouns: Pronouns | null;
  size: "house" | "table";
  title?: string;
}) {
  const { t } = useTranslation("people");
  return (
    <span
      data-pill={kind}
      title={title}
      className={`inline-flex items-center whitespace-nowrap font-sans ${SIZE_CLASSES[size]} ${PILL_CLASSES[kind]}`}
    >
      {t(pillLabelKey(kind), { context: pronounContext(pronouns) })}
    </span>
  );
}

// @version v0.12.0
