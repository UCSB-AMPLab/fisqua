/**
 * Project Root Redirect
 *
 * This route lands on `/projects/:id` and forwards the caller to the
 * project overview so the sidebar never surfaces a blank panel when a
 * project is selected.
 *
 * @version v0.12.0
 */

import { redirect } from "react-router";
import { tenantContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import type { Route } from "./+types/_auth.projects.$id._index";

export function loader({ params, context }: Route.LoaderArgs) {
  // Its own work-system gate: no gate rests on the layout above.
  requireWorkSystem(context.get(tenantContext));
  // The project's Overview is its first page
  throw redirect(`/projects/${params.id}/overview`);
}
