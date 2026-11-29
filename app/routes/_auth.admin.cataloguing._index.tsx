/**
 * Cataloguing Admin Redirect
 *
 * This route is the cataloguing admin landing URL. It has no content
 * of its own — the loader just redirects to the Projects panel, which
 * is the primary surface cataloguing admins work from.
 *
 * @version v0.10.0
 */

import { redirect } from "react-router";
import { tenantContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import type { Route } from "./+types/_auth.admin.cataloguing._index";

export function loader({ context }: Route.LoaderArgs) {
  // Its own work-system gate: no gate rests on the layout above.
  requireWorkSystem(context.get(tenantContext));
  return redirect("/admin/cataloguing/projects");
}
