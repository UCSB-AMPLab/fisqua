/**
 * Old addresses of the pending decisions
 *
 * This route deals with the addresses that emails and bookmarks still
 * carry from when questions waited in a queue of their own:
 *
 *   - `/admin/decisions/:id`, one question. Its task has the same id, so
 *     the person is sent to `/tareas/:id`.
 *   - `/admin/decisions/pair?type=&a=&b=`, two records that may be the
 *     same. The person is sent to the pair's open task, or to its latest
 *     done one, or to the withdrawn one the question became.
 *   - `/admin/decisions`, the queue.
 *
 * The person is sent only to a heading's or a pair's task whose page
 * opens for them (`opensDecisionTask`). The queue's address, and any
 * other, leads to the Work board, or Home where the work system is off
 * and there is no board, so that nothing tells an address with a task
 * they may not open from one with none.
 * `/admin/decisions/duplicates`, `/admin/decisions/vocabulary` and
 * `/admin/decisions/evidence` are pages of their own, which outrank
 * this route's splat.
 *
 * @version v0.12.0
 */

import { redirect, type LoaderFunctionArgs } from "react-router";
import { tenantContext } from "../context";

export async function loader({ request, params, context }: LoaderFunctionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { readTask } = await import("~/lib/tasks/envelope.server");
  const { currentTasksFor, withdrawnTaskFor } = await import("~/lib/tasks/subject-task.server");
  const { DUPLICATE_PAIR_KIND, pairSubject } = await import("~/lib/tasks/kinds/duplicate.server");

  const { opensDecisionTask } = await import("~/lib/tasks/authority-task-page.server");

  const tenant = (context as any).get(tenantContext);
  if (!tenant.workSystemEnabled) return redirect("/");
  const db = drizzle((context as any).cloudflare.env.DB);
  const rest = params["*"] ?? "";

  if (rest === "pair") {
    const search = new URL(request.url).searchParams;
    const a = search.get("a") ?? "";
    const b = search.get("b") ?? "";
    if (a && b && a !== b) {
      const subject = pairSubject(search.get("type") === "places" ? "place" : "entity", a, b);
      const task = (await currentTasksFor(db, tenant.id, DUPLICATE_PAIR_KIND, subject.type, [subject.id])).get(subject.id)
        ?? (await withdrawnTaskFor(db, tenant.id, DUPLICATE_PAIR_KIND, subject.type, subject.id));
      if (task && (await opensDecisionTask(context as any, task))) return redirect(`/tareas/${task.id}`);
    }
  } else if (rest !== "") {
    const task = await readTask(db, tenant.id, rest);
    if (task && (await opensDecisionTask(context as any, task))) return redirect(`/tareas/${task.id}`);
  }
  return redirect("/tablero");
}

// @version v0.12.0
