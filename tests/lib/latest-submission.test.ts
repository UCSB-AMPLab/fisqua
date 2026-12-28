/**
 * Tests — a page's banner shows only its latest submission's result
 *
 * The vocabulary review and the functions list submit through more
 * than one channel to one failure banner. This suite pins the rule they
 * share (`beginOutcome`, `settleOutcome`): each submission takes the
 * next number, and only the latest one's result moves the banner, so
 *
 *   - an earlier success settling after a later conflict leaves the
 *     failure shown;
 *   - an earlier conflict settling after a later success shows nothing;
 *   - a new submission hides an earlier failure while it waits;
 *   - results settling in the same render, in either order, leave the
 *     latest one's.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { beginOutcome, settleOutcome, type SubmissionOutcome } from "../../app/lib/latest-submission";

const start: SubmissionOutcome = { latest: 0, failed: false };

describe("the latest submission's result", () => {
  it("keeps a later conflict when an earlier success settles after it", () => {
    let o = beginOutcome(start);
    const approval = o.latest;
    o = beginOutcome(o);
    const keep = o.latest;
    o = settleOutcome(o, keep, false);
    o = settleOutcome(o, approval, true);
    expect(o.failed).toBe(true);
  });

  it("shows nothing when an earlier conflict settles after a later success", () => {
    let o = beginOutcome(start);
    const approval = o.latest;
    o = beginOutcome(o);
    const keep = o.latest;
    o = settleOutcome(o, keep, true);
    o = settleOutcome(o, approval, false);
    expect(o.failed).toBe(false);
  });

  it("hides an earlier failure while a new submission waits", () => {
    let o = beginOutcome(start);
    o = settleOutcome(o, o.latest, false);
    expect(o.failed).toBe(true);
    o = beginOutcome(o);
    expect(o.failed).toBe(false);
  });

  it("leaves the latest result whichever order two results settle in", () => {
    for (const order of [[1, 2], [2, 1]]) {
      let o = beginOutcome(beginOutcome(start));
      const ok: Record<number, boolean> = { 1: false, 2: true };
      for (const seq of order) o = settleOutcome(o, seq, ok[seq]);
      expect(o.failed).toBe(false);
    }
  });
});

// @version v0.12.0
