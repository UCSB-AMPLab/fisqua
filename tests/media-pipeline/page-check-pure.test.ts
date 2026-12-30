/**
 * Tests — which pages a check asks for
 *
 * This suite pins the rules of `app/lib/pipeline/page-check.ts`: every
 * page without an earlier check or without digests; a page left out when
 * its processed image is the one seen before and it has no flag, or its
 * answer carries over; `fine` and `defect` carried with the note, the
 * answers that asked for a change never; and how a check ends.
 *
 * @version v0.12.0
 */
import { describe, expect, it } from "vitest";
import { outcomeOf, pagesToCheck, type GivenAnswer, type PageDigests } from "../../app/lib/pipeline/page-check";

const digests = (o: Record<string, string>): PageDigests => Object.entries(o);
const flag = (pageKey: string) => ({ pageKey });
const gave = (pageKey: string, answer: GivenAnswer["answer"], note: string | null = null): GivenAnswer => ({ pageKey, answer, note });

describe("pagesToCheck", () => {
  it("asks for every page without an earlier check", () => {
    expect(pagesToCheck({ digests: digests({ p1: "a" }), flags: [flag("p1")], previous: null })).toEqual({ pages: null, carried: [] });
  });

  it("asks for every page, and carries nothing, without digests on either side", () => {
    const answers = [gave("p1", "fine")];
    expect(pagesToCheck({ digests: null, flags: [flag("p1")], previous: { digests: digests({ p1: "a" }), answers } })).toEqual({ pages: null, carried: [] });
    expect(pagesToCheck({ digests: digests({ p1: "a" }), flags: [flag("p1")], previous: { digests: null, answers } })).toEqual({ pages: null, carried: [] });
  });

  it("leaves out a page seen before that has no flag, and asks for one that is new or changed", () => {
    const previous = { digests: digests({ p1: "a", p2: "b" }), answers: [] };
    expect(pagesToCheck({ digests: digests({ p1: "a", p2: "c", p3: "d" }), flags: [], previous })).toEqual({ pages: ["p2", "p3"], carried: [] });
  });

  it("carries a fine page and a recorded defect, with the note, onto an identical page", () => {
    const previous = { digests: digests({ p1: "a", p2: "b" }), answers: [gave("p1", "fine"), gave("p2", "defect", "A torn corner.")] };
    expect(pagesToCheck({ digests: digests({ p1: "a", p2: "b" }), flags: [flag("p1"), flag("p2")], previous })).toEqual({
      pages: [],
      carried: [gave("p1", "fine"), gave("p2", "defect", "A torn corner.")],
    });
  });

  it("does not carry an answer onto a page that changed", () => {
    const previous = { digests: digests({ p1: "a" }), answers: [gave("p1", "fine")] };
    expect(pagesToCheck({ digests: digests({ p1: "z" }), flags: [flag("p1")], previous })).toEqual({ pages: ["p1"], carried: [] });
  });

  it("never carries an answer that asked for a change, and asks for its page again", () => {
    const answers = [gave("p1", "full_image"), gave("p2", "crop_again"), gave("p3", "recapture")];
    const same = digests({ p1: "a", p2: "b", p3: "c" });
    expect(pagesToCheck({ digests: same, flags: [flag("p1")], previous: { digests: same, answers } })).toEqual({ pages: ["p1", "p2", "p3"], carried: [] });
  });

  it("asks for an identical page flagged now and not answered before", () => {
    const same = digests({ p1: "a", p2: "b" });
    expect(pagesToCheck({ digests: same, flags: [flag("p2")], previous: { digests: same, answers: [] } })).toEqual({ pages: ["p2"], carried: [] });
  });

  it("asks for a flagged page the report gave no digest of", () => {
    const same = digests({ p1: "a" });
    expect(pagesToCheck({ digests: same, flags: [flag("p9")], previous: { digests: same, answers: [] } })).toEqual({ pages: ["p9"], carried: [] });
  });
});

describe("outcomeOf", () => {
  it("puts a new capture first, then a page to process again", () => {
    expect(outcomeOf([])).toBe("accepted");
    expect(outcomeOf(["fine", "defect"])).toBe("accepted");
    expect(outcomeOf(["fine", "full_image"])).toBe("process_again");
    expect(outcomeOf(["crop_again"])).toBe("process_again");
    expect(outcomeOf(["full_image", "recapture"])).toBe("recapture");
  });
});

// @version v0.12.0
