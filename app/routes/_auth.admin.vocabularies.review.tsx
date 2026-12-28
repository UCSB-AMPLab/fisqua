/**
 * Vocabulary review — moved
 *
 * The proposed terms are reviewed on the Vocabulary page, at
 * `/admin/decisions/vocabulary`. This route forwards there, so that
 * bookmarks and older links keep working. It is still inside the
 * vocabularies hub layout, so the `vocabulary_hub` capability is checked
 * first.
 *
 * @version v0.12.0
 */

import { redirect } from "react-router";

export function loader() {
  return redirect("/admin/decisions/vocabulary");
}
