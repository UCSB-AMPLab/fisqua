/**
 * Test helper — the state a vocabulary page showed, read just now
 *
 * The function page's merge, the function list's inline rename and the
 * review's approval each carry what the page showed when it was read
 * (the source's and the target's status, the term's name), and are
 * refused when the term changed since. A suite that is not about that
 * check posts as a page read just before the submission would: `asShown`
 * adds the fields the submission leaves out, read from `db` now, and
 * keeps every field the suite gives, so a suite can still post a stale
 * value on purpose.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */

type Fields = Record<string, string>;

async function termRow(db: D1Database, id: string | undefined) {
  if (!id) return null;
  return db.prepare("SELECT canonical, status FROM vocabulary_terms WHERE id = ?").bind(id).first<{ canonical: string; status: string }>();
}

/**
 * `fields` for a submission to `surface`, with the shown state it leaves
 * out added: for a merge on the function page of `termId`, the source's
 * and target's status; for a rename on the list, the term's name; for an
 * approval in the review, the proposal's name.
 */
export async function asShown(db: D1Database, surface: "function-page" | "function-list" | "review", termId: string | undefined, fields: Fields): Promise<Fields> {
  const intent = fields.intent ?? fields._action;
  const out: Fields = { ...fields };
  if (surface === "function-page" && intent === "merge") {
    const [source, target] = await Promise.all([termRow(db, termId), termRow(db, fields.targetId)]);
    if (!("statusAsRead" in out)) out.statusAsRead = source?.status ?? "";
    if (!("targetStatusAsRead" in out)) out.targetStatusAsRead = target?.status ?? "";
  }
  if (surface === "function-list" && intent === "rename" && !("canonicalAsRead" in out)) {
    out.canonicalAsRead = (await termRow(db, fields.termId))?.canonical ?? "";
  }
  if (surface === "review" && intent === "approve" && !("canonicalAsRead" in out)) {
    out.canonicalAsRead = (await termRow(db, fields.termId))?.canonical ?? "";
  }
  return out;
}

// @version v0.12.0
