/**
 * Project Assignments for Description — a former address
 *
 * This route answers the address of the description assignments of one
 * volume, `/projects/:id/assignments/description/:volumeId`, with a
 * redirect to the project's backlog, `/projects/:id/pendientes`, where
 * entries are prepared for description and their tasks filed and given
 * out. Like every project route it checks the work system itself.
 *
 * @version v0.12.0
 */
import { redirect } from "react-router";
import { tenantContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import type { Route } from "./+types/_auth.projects.$id.assignments.description.$volumeId";

export function loader({ params, context }: Route.LoaderArgs) {
  requireWorkSystem(context.get(tenantContext));
  throw redirect(`/projects/${params.id}/pendientes`);
}

// @version v0.12.0
