/**
 * Media Pipeline — Which Pages a Check Asks For
 *
 * This module deals with the rules of a page check that need no
 * database, so the server and the viewer read the same ones. Someone
 * looks at the pages a run made of a captured volume before it is
 * published, and answers for each one that needs it.
 *
 * `pagesToCheck` compares a run with the one last checked, by the digest
 * the runner gives of each processed page:
 *
 *   - Without an earlier check, or without digests on either side, every
 *     page is asked for (`pages` is null) and no answer is carried.
 *   - A page whose digest is the same is left out when it has no flag,
 *     or when its earlier answer is carried. `fine` and `defect` are
 *     carried, with the note. The other three asked for a change, so
 *     they are never carried, and their page is asked for again.
 *   - A page that is new, or whose digest differs, is asked for, flagged
 *     or not.
 *
 * `outcomeOf` says how a check ends from its answers: a new capture
 * asked for comes first, then a page to process again, else accepted.
 *
 * @version v0.12.0
 */
import type { PageAnswer, PageCheckOutcome } from "../validation/enums";

/** `[page key, SHA-256]` of each processed page of a run. */
export type PageDigests = ReadonlyArray<readonly [string, string]>;

export interface GivenAnswer {
  pageKey: string;
  answer: PageAnswer;
  note: string | null;
}

export interface PagesToCheckInput {
  digests: PageDigests | null;
  /** The run's open flags. */
  flags: ReadonlyArray<{ pageKey: string }>;
  /** The volume's last finished check. */
  previous: { digests: PageDigests | null; answers: ReadonlyArray<GivenAnswer> } | null;
}

export interface PagesToCheck {
  /** The pages to look at; null is every page. */
  pages: string[] | null;
  carried: GivenAnswer[];
}

const isCarried = (answer: PageAnswer) => answer === "fine" || answer === "defect";

/** The pages to look at, and the answers carried over (module header). */
export function pagesToCheck({ digests, flags, previous }: PagesToCheckInput): PagesToCheck {
  if (!previous || !digests || !previous.digests) return { pages: null, carried: [] };
  const before = new Map(previous.digests);
  const answers = new Map(previous.answers.map((a) => [a.pageKey, a]));
  const flagged = new Set(flags.map((f) => f.pageKey));
  const pages: string[] = [];
  const carried: GivenAnswer[] = [];
  const listed = new Set<string>();
  for (const [pageKey, digest] of digests) {
    listed.add(pageKey);
    const answer = answers.get(pageKey);
    const same = before.get(pageKey) === digest;
    if (same && answer && isCarried(answer.answer)) carried.push({ pageKey, answer: answer.answer, note: answer.note });
    else if (!same || answer || flagged.has(pageKey)) pages.push(pageKey);
  }
  // A flag on a page the report gave no digest of still wants an answer.
  for (const pageKey of flagged) if (!listed.has(pageKey)) pages.push(pageKey);
  return { pages, carried };
}

/** How a check with these answers ends. */
export function outcomeOf(answers: Iterable<PageAnswer>): PageCheckOutcome {
  const given = new Set(answers);
  if (given.has("recapture")) return "recapture";
  return given.has("full_image") || given.has("crop_again") ? "process_again" : "accepted";
}

// @version v0.12.0
