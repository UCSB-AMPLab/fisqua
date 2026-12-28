/**
 * Project Assignments — the former address of a project's backlog
 *
 * This route answers the address the project's Assignments tab had,
 * `/projects/:id/assignments`, with a redirect to its backlog,
 * `/projects/:id/pendientes`, where work is now filed and given out, so
 * a bookmark or an older link still arrives. Like every project route
 * it checks the work system itself.
 *
 * @version v0.12.0
 */
import { redirect } from "react-router";
import { tenantContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import type { Route } from "./+types/_auth.projects.$id.assignments";

export function loader({ params, context }: Route.LoaderArgs) {
  requireWorkSystem(context.get(tenantContext));
  throw redirect(`/projects/${params.id}/pendientes`);
}

// @version v0.12.0
