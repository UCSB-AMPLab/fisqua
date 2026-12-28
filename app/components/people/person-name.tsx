/**
 * Person Name
 *
 * This component shows a person as every list, header, thread and
 * picker shows them: their name, or their email when they have no
 * name, followed by the pronouns they chose, in a quieter stone, in the
 * interface's language (`she/her` in English, `ella` in Spanish).
 * Nothing follows the name when the person chose none: "Not set" is a
 * settings label, never shown beside a name.
 *
 * `personLabel` (kept in `app/lib/people.ts` so the emails can use it, and
 * re-exported here) gives the same text as one plain string, `Name
 * (she/her)`, for places that take text only, such as the `<option>`s
 * of a select.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { Pronouns } from "../../lib/people";

export function PersonName({
  name,
  email,
  pronouns,
}: {
  name: string | null;
  email: string;
  pronouns: Pronouns | null;
}) {
  const { t } = useTranslation("people");
  return (
    <span>
      {name || email}
      {pronouns && (
        <>
          {" "}
          <span className="text-stone-500">{t(`people:pronouns.${pronouns}`)}</span>
        </>
      )}
    </span>
  );
}

export { personLabel } from "../../lib/people";

// @version v0.12.0
