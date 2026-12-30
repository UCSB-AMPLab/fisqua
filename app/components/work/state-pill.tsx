/**
 * Work — the pill naming a task's state
 *
 * This component shows the state a task is in, in the colours the
 * common home uses for them: a backlog task and a withdrawn one in
 * stone, an assigned one white with a stone ring, one in progress in a
 * saffron tint (partial progress), one in review in an indigo tint, a
 * sent-back one white with a saffron ring, and a done one in a
 * verdigris tint. Madder is never used, so a sent-back task does not
 * read as an error.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { TaskState } from "../../lib/tasks/types";

const STATE_CLASSES: Record<TaskState, string> = {
  backlog: "bg-stone-100 text-stone-600",
  assigned: "bg-white text-stone-700 ring-1 ring-inset ring-stone-300",
  in_progress: "bg-saffron-tint text-saffron-deep",
  in_review: "bg-indigo-tint text-indigo",
  sent_back: "bg-white text-saffron-deep ring-1 ring-inset ring-saffron",
  done: "bg-verdigris-tint text-verdigris-deep",
  withdrawn: "bg-stone-100 text-stone-500",
};

export function StatePill({ state }: { state: TaskState }) {
  const { t } = useTranslation("work");
  return (
    <span
      data-state={state}
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-px font-sans text-xs font-semibold ${STATE_CLASSES[state]}`}
    >
      {t(`state.${state}`)}
    </span>
  );
}

// @version v0.12.0
