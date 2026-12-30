/**
 * Tests: lines a merge or a split adds to sources
 *
 * This suite checks that the line stays one line whatever the name holds.
 *
 * @version v0.12.0
 */
import { describe, expect, it } from "vitest";
import { provenanceLine } from "../../app/lib/provenance-line";

describe("provenanceLine", () => {
  it("writes the act, the name, the code and the day", () => {
    expect(provenanceLine("Merged into", "Juan (scribe)", "ne-abc234", "2026-12-01")).toBe("Merged into Juan (scribe) (ne-abc234) on 2026-12-01");
  });
  it("keeps a name with line breaks on one line", () => {
    expect(provenanceLine("Split from", " Juan\r\nSplit into\u2028Ana ", null, "2026-12-01")).toBe("Split from Juan Split into Ana (null) on 2026-12-01");
  });
});
// @version v0.12.0
