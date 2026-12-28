/**
 * Queries — a proposed ruling, before and after
 *
 * This component deals with what a reviewer sees of a proposed ruling:
 * two copies of the field side by side, the field as it stands now and
 * the field after the change, as the design settled. On the left the
 * doubtful passage is tinted in the value as it stands; on the right the
 * ruling's text is tinted where it replaces it. For a whole-field
 * target the right is the ruling's text alone. The doer's ruling form
 * shows the same pair as they type, so the doer and the reviewer read
 * the change the same way.
 *
 * `afterOf` gives the after copy from a value: a reading's
 * `replacePassage`, or the text itself for a whole field; a name form's
 * `nameFormResult`. When the passage no longer occurs exactly once in the
 * value as it stands, there is no after copy, and the right column says
 * nothing.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { PassageValue } from "./passage-value";

export function BeforeAfter({
  before,
  passage,
  after,
  afterMark,
}: {
  before: string;
  passage?: string | null;
  after: string | null;
  /** The text tinted in the after copy: the ruling's text where it replaced the passage. */
  afterMark?: string | null;
}) {
  const { t } = useTranslation("queries");
  return (
    <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2" data-testid="before-after">
      <div data-side="before">
        <p className="mb-1 font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">{t("fieldNow")}</p>
        <div className="rounded-lg border border-stone-200 bg-parchment px-3.5 py-3">
          <PassageValue value={before} passage={passage} />
        </div>
      </div>
      <div data-side="after">
        <p className="mb-1 font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">{t("rulingResultLabel")}</p>
        <div className="rounded-lg border border-stone-200 bg-parchment px-3.5 py-3">
          {after === null ? <p className="font-sans text-13 text-stone-500">—</p> : <PassageValue value={after} passage={afterMark} />}
        </div>
      </div>
    </div>
  );
}

// @version v0.12.0
