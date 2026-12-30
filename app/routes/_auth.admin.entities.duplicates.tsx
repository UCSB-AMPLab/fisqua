/**
 * Entities duplicates — moved
 *
 * The possible duplicates of entities are on the Duplicates page, at
 * `/admin/decisions/duplicates`. This route forwards there, so that
 * bookmarks and older links keep working.
 *
 * @version v0.12.0
 */

import { redirect } from "react-router";

export function loader() {
  return redirect("/admin/decisions/duplicates?type=entities");
}
