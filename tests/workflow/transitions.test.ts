/**
 * Tests — the volume status machine: a lead's override
 *
 * This suite pins what is left of the volume status machine now that a
 * volume's segmentation task moves it: a cataloguer and a reviewer have
 * no direct move at all, and a lead may move a volume between any two
 * of its four statuses (unstarted, in progress, segmented, approved)
 * from the manage page, the override for a stuck volume.
 * `getValidTransitions` lists the moves a role has from a status, for
 * the page; `canTransition` is the boolean the server enforces.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { getValidTransitions, canTransition, type VolumeStatus, type WorkflowRole } from "../../app/lib/workflow";
import { VOLUME_STATUSES } from "../../app/lib/validation/enums";

const ALL: VolumeStatus[] = [...VOLUME_STATUSES];

describe("volume status machine", () => {
  it("has the four statuses of the work's own progress", () => {
    expect(ALL).toEqual(["unstarted", "in_progress", "segmented", "approved"]);
  });

  it("gives a cataloguer and a reviewer no direct move", () => {
    for (const role of ["cataloguer", "reviewer"] as WorkflowRole[]) {
      for (const from of ALL) {
        expect(getValidTransitions(from, role)).toEqual([]);
        for (const to of ALL) expect(canTransition(from, to, role)).toBe(false);
      }
    }
  });

  it("lets a lead move between any two statuses, never to the same one", () => {
    for (const from of ALL) {
      expect(getValidTransitions(from, "lead")).toEqual(ALL.filter((s) => s !== from));
      expect(canTransition(from, from, "lead")).toBe(false);
    }
  });
});

// @version v0.12.0
