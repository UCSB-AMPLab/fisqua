/**
 * Change reviewer API
 *
 * This endpoint is behind the "Change reviewer" window
 * (`../components/work/change-reviewer.tsx`) of a task that waits for
 * review. GET gives the people who can review the task now and the one
 * named. POST names one of them (`reviewerId`), or no one when it is
 * empty, at the write id the page showed (`writeId`), and answers
 * `{ ok: true }`, or `{ ok: false, reason }`: `changed` (409) when the
 * task was moved meanwhile, `not_allowed` (403) for someone who cannot
 * review it.
 *
 * Both are for whoever may assign the task, and answer 403 to anyone
 * else and on work the federation's stewards review. They live in
 * `app/lib/tasks/reviewer-change.server.ts`.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/api.tasks.$taskId.reviewer";

export async function loader({ context, params }: Route.LoaderArgs) {
  const { loadReviewers } = await import("../lib/tasks/reviewer-change.server");
  return loadReviewers(context as any, params.taskId);
}

export async function action({ request, context, params }: Route.ActionArgs) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  const { changeReviewer } = await import("../lib/tasks/reviewer-change.server");
  return changeReviewer(request, context as any, params.taskId);
}

// @version v0.12.0
