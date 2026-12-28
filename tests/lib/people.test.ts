/**
 * Tests — people helpers
 *
 * This suite pins the client-safe helpers of `app/lib/people.ts`: the
 * i18next context a pronouns choice gives, the order of the pill kinds,
 * and the workflow roles a person holds in a project from their
 * membership row and their standing.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { heldWorkflowRoles, pronounContext, PILL_KINDS, PILL_CLASSES } from "../../app/lib/people";

describe("people helpers", () => {
  it("pronounContext maps null to undefined and passes the three choices", () => {
    expect([null, undefined, "she", "he", "they"].map((p) => pronounContext(p as never))).toEqual([
      undefined, undefined, "she", "he", "they",
    ]);
  });

  it("heldWorkflowRoles", () => {
    expect(heldWorkflowRoles([{ role: "lead" }], null)).toEqual(["lead"]);
    expect(heldWorkflowRoles([{ role: "member" }], "cataloguer")).toEqual(["cataloguer"]);
    expect(heldWorkflowRoles([{ role: "member" }], "volunteer")).toEqual(["cataloguer"]);
    expect(heldWorkflowRoles([{ role: "member" }], "reviewer")).toEqual(["reviewer", "cataloguer"]);
    expect(heldWorkflowRoles([{ role: "lead" }], "reviewer")).toEqual(["lead", "reviewer", "cataloguer"]);
    expect(heldWorkflowRoles([], "reviewer")).toEqual([]);
    expect(heldWorkflowRoles([{ role: "member" }], null)).toEqual([]);
  });

  it("PILL_KINDS is in the ruled order", () => {
    expect(PILL_KINDS).toEqual(["volunteer", "cataloguer", "reviewer", "lead"]);
  });

  it("PILL_CLASSES gives each kind its ruled colours", () => {
    expect(PILL_CLASSES.volunteer).toContain("bg-parchment");
    expect(PILL_CLASSES.volunteer).toContain("ring-parchment-deep");
    expect(PILL_CLASSES.cataloguer).toContain("bg-indigo-tint");
    expect(PILL_CLASSES.reviewer).toContain("bg-white");
    expect(PILL_CLASSES.reviewer).toContain("ring-sage");
    expect(PILL_CLASSES.lead).toContain("bg-verdigris-tint");
    expect(PILL_CLASSES.none).toContain("bg-stone-100");
  });
});

// @version v0.12.0
