/**
 * Work — choosing a person in the common home's dialogs
 *
 * This component is the radio list the new-task dialog and the backlog's
 * assign panel use to choose who does the work or who reviews it. The
 * first option is the "no one" choice the caller names (leave the task
 * in the backlog; name no reviewer). Each person shows with their name
 * and one pill: Lead when the list is of reviewers and they lead the
 * project (the Lead pill shows only in project context), else their
 * standing.
 *
 * @version v0.12.0
 */
import { PeoplePill } from "../people/people-pill";
import { PersonName } from "../people/person-name";
import type { Standing } from "../../lib/tasks/types";

export interface PickablePerson {
  id: string;
  name: string | null;
  email: string;
  pronouns: "she" | "he" | "they" | null;
  standing: Standing | null;
  lead: boolean;
}

export function PeoplePicker({
  name,
  legend,
  noneLabel,
  people,
  value,
  onChange,
  showLead,
  note,
}: {
  name: string;
  legend: string;
  noneLabel: string;
  people: readonly PickablePerson[];
  value: string;
  onChange: (id: string) => void;
  /** Show the Lead pill in place of the standing. */
  showLead?: boolean;
  note?: string | null;
}) {
  const option = (id: string, body: React.ReactNode) => (
    <label key={id || "none"} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-stone-50">
      <input
        type="radio"
        name={name}
        value={id}
        checked={value === id}
        onChange={() => onChange(id)}
        className="h-4 w-4 border-stone-300 text-indigo focus:ring-indigo"
      />
      {body}
    </label>
  );
  return (
    <fieldset className="mt-4">
      <legend className="font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500">{legend}</legend>
      <div className="mt-1 flex max-h-48 flex-col overflow-y-auto">
        {option("", <span className="font-sans text-sm text-stone-700">{noneLabel}</span>)}
        {people.map((p) =>
          option(
            p.id,
            <span className="flex items-center gap-2 font-sans text-sm text-stone-800">
              <PersonName name={p.name} email={p.email} pronouns={p.pronouns} />
              {showLead && p.lead ? (
                <PeoplePill kind="lead" pronouns={p.pronouns} size="house" />
              ) : p.standing ? (
                <PeoplePill kind={p.standing} pronouns={p.pronouns} size="house" />
              ) : null}
            </span>,
          ),
        )}
      </div>
      {note && <p className="mt-1 font-sans text-xs text-stone-500">{note}</p>}
    </fieldset>
  );
}

// @version v0.12.0
