/**
 * Tests — which correction a record or description page keeps open
 *
 * This suite pins the pure rule behind the correction windows of the
 * entity, place and description pages (`sentBackCorrection`): a
 * correction is open only while its proposal is sent back. A proposal
 * resubmitted (back in review) or gone from the list closes it, so a
 * successful resubmission never leaves the window open over a task in
 * review.
 *
 * No React rendering. Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { sentBackCorrection } from "../../app/components/authorities/correction-selection";

const list = [
  { taskId: "t1", state: "sent_back" as const, writeId: "w1" },
  { taskId: "t2", state: "in_review" as const, writeId: "w2" },
];

describe("sentBackCorrection", () => {
  it("opens the correction of a sent-back proposal", () => {
    expect(sentBackCorrection(list, "t1")).toBe(list[0]);
  });

  it("closes it once the proposal is back in review", () => {
    expect(sentBackCorrection(list, "t2")).toBeNull();
    expect(sentBackCorrection([{ ...list[0], state: "in_review" as const, writeId: "w3" }], "t1")).toBeNull();
  });

  it("closes it when the proposal is gone or nothing is selected", () => {
    expect(sentBackCorrection(list, "t9")).toBeNull();
    expect(sentBackCorrection(list, null)).toBeNull();
    expect(sentBackCorrection(undefined, "t1")).toBeNull();
  });
});

// @version v0.12.0
