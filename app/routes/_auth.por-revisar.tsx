/**
 * To Review («Por revisar»)
 *
 * This route lists the tasks in review that the person may review: the
 * work named to them first («Para ti»), then the work open to them,
 * with no reviewer named, which anyone with the Reviewer standing, and
 * the project's Lead, may review. Each list puts the longest in review
 * first. A row names the kind of task, the record and its volume, who
 * did the work and the days it has waited, and its "Review" button
 * opens the volume or the entry on its own screen, where the review is
 * done: this page lists and links, it approves nothing.
 *
 * Volunteers never review and are refused with 403. The loader lives in
 * `app/lib/work-pages.server.ts`.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { Route } from "./+types/_auth.por-revisar";
import { pageMeta, heading } from "../lib/page-title";
import { personName, type TaskCardRow } from "../lib/tasks/cards";
import { DaysInState, TaskListRow } from "../components/work/task-list-row";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("work:review.title"));
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { loadToReview } = await import("../lib/work-pages.server");
  return loadToReview(request, context as any);
}

function ReviewList({ title, cards }: { title: string; cards: readonly TaskCardRow[] }) {
  const { t } = useTranslation("work");
  return (
    <section className="mt-6">
      <h2 className="mb-1.5 flex items-center gap-2 font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">
        {title}
        <span className="font-mono text-xs normal-case tracking-normal">{cards.length}</span>
      </h2>
      {cards.length === 0 ? (
        <p className="rounded-lg border border-stone-200 px-3 py-4 font-sans text-sm text-stone-500">{t("review.none")}</p>
      ) : (
        <ul className="rounded-lg border border-stone-200">
          {cards.map((card) => (
            <TaskListRow
              key={card.task.id}
              card={card}
              right={
                <div className="flex items-center gap-3">
                  <div className="flex flex-col items-end gap-0.5">
                    {card.assignee && <span className="font-sans text-[13px] font-semibold text-stone-800">{personName(card.assignee)}</span>}
                    <DaysInState days={card.daysInState} />
                  </div>
                  {card.href && (
                    <a
                      href={card.href}
                      className="inline-flex h-8 items-center rounded-md bg-indigo px-3 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep"
                    >
                      {t("action.review")}
                    </a>
                  )}
                </div>
              }
            />
          ))}
        </ul>
      )}
    </section>
  );
}

export default function ToReviewPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("work");
  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="font-serif text-3xl font-semibold text-stone-700">{t("review.title")}</h1>
      <ReviewList title={t("review.named")} cards={loaderData.named} />
      <ReviewList title={t("review.pool")} cards={loaderData.open} />
    </div>
  );
}

// @version v0.12.0
