/**
 * Tests — the description status machine: a lead's override
 *
 * This suite pins what is left of the entry description status machine
 * now that an entry's description task moves it: a cataloguer and a
 * reviewer have no direct move, and a lead may move an entry between
 * any two of not started, in progress, described and approved. Promoted
 * is reached by promotion only.
 *
 * @version v0.12.0
 */
import { describe, test, expect } from "vitest";
import {
  getValidDescriptionTransitions,
  canDescriptionTransition,
  DESCRIPTION_STATUS_LABELS,
  type DescriptionStatus,
} from "../../app/lib/description-workflow";
import type { WorkflowRole } from "../../app/lib/workflow";

const ALL: DescriptionStatus[] = ["unassigned", "in_progress", "described", "approved"];

describe("description status machine", () => {
  test("labels the four statuses and promoted, which no lead moves an entry into or out of", () => {
    expect(Object.keys(DESCRIPTION_STATUS_LABELS).sort()).toEqual([...ALL, "promoted"].sort());
    expect(getValidDescriptionTransitions("promoted", "lead")).toEqual([]);
    for (const from of ALL) expect(canDescriptionTransition(from, "promoted", "lead")).toBe(false);
  });

  test("gives a cataloguer and a reviewer no direct move", () => {
    for (const role of ["cataloguer", "reviewer"] as WorkflowRole[]) {
      for (const from of ALL) expect(getValidDescriptionTransitions(from, role)).toEqual([]);
    }
  });

  test("lets a lead move between any two statuses", () => {
    for (const from of ALL) {
      expect(getValidDescriptionTransitions(from, "lead")).toEqual(ALL.filter((s) => s !== from));
      expect(canDescriptionTransition(from, from, "lead")).toBe(false);
    }
  });
});

// @version v0.12.0
