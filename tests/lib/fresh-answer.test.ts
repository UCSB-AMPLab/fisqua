/**
 * Tests — when a screen takes the answer to a part it sent
 *
 * This suite pins `freshAnswer` (`app/lib/tasks/cards.ts`), which the
 * new-task window for possible duplicates reads to send its next part or
 * close: the answer is taken as soon as it is back, while React Router
 * still reads the page's data again ("loading"), not only once that read
 * has finished, so a slow list does not hold the window open with its
 * button greyed; an answer already taken, or one still on its way
 * ("submitting", which still shows the previous part's answer), is not
 * taken again.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { freshAnswer } from "../../app/lib/tasks/cards";

describe("freshAnswer", () => {
  const first = { ok: true, filed: 2, skipped: [] };
  const second = { ok: true, filed: 1, skipped: [] };

  it("takes an answer while the page's data is still being read", () => {
    expect(freshAnswer("loading", first, undefined)).toBe(first);
    expect(freshAnswer("idle", first, undefined)).toBe(first);
  });

  it("takes nothing while a part is out or before any answer", () => {
    expect(freshAnswer("submitting", first, first)).toBeNull();
    expect(freshAnswer("submitting", undefined, undefined)).toBeNull();
    expect(freshAnswer("idle", undefined, undefined)).toBeNull();
  });

  it("takes each answer once", () => {
    expect(freshAnswer("idle", first, first)).toBeNull();
    expect(freshAnswer("loading", second, first)).toBe(second);
  });
});

// @version v0.12.0
