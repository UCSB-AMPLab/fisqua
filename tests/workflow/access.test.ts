/**
 * Tests — `requireVolumeAccess`, the access a task gives on its subject
 *
 * This suite pins the pure gate every volume- and description-scoped
 * route consults before allowing read or write. It reads the person as
 * a task actor and the open task on the subject:
 *
 *   - an admin or a lead edits, with or without a task;
 *   - the task's doer edits while the task is assigned, in progress or
 *     sent back, and reads once it is in review;
 *   - whoever may review a task in review reviews it: its named
 *     reviewer, or with none named a Reviewer or steward; never the
 *     doer, and only a steward when the task needs one;
 *   - a volunteer whose workspace has the volunteers switch off reads
 *     only, whatever their task;
 *   - everyone else reads only.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { requireVolumeAccess, type AccessTask } from "../../app/lib/permissions.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

function actor(userId: string, over: Partial<TaskActor> = {}): TaskActor {
  return { userId, standing: "cataloguer", tenantId: "t", isWorkspaceAdmin: false, areaAdmin: new Set(), leadOf: new Set(), isSteward: false, ...over };
}
function task(over: Partial<AccessTask> = {}): AccessTask {
  return { id: "task", projectId: "p", state: "assigned", assigneeId: "doer", reviewerId: null, reviewerPool: null, stewardRequired: false, writeId: "w", ...over };
}
const plain = { isAdmin: false, isLead: false, volunteersOff: false };

describe("requireVolumeAccess", () => {
  it("an admin or a lead edits, with or without a task", () => {
    expect(requireVolumeAccess(actor("x"), null, { ...plain, isAdmin: true })).toBe("edit");
    expect(requireVolumeAccess(actor("x"), task(), { ...plain, isLead: true })).toBe("edit");
  });

  it("the doer edits while they hold the task", () => {
    for (const state of ["assigned", "in_progress", "sent_back"] as const) {
      expect(requireVolumeAccess(actor("doer"), task({ state }), plain)).toBe("edit");
    }
  });

  it("the doer reads once the task is in review", () => {
    expect(requireVolumeAccess(actor("doer", { standing: "reviewer" }), task({ state: "in_review" }), plain)).toBe("readonly");
  });

  it("a cataloguer who is not the doer reads only", () => {
    expect(requireVolumeAccess(actor("other"), task(), plain)).toBe("readonly");
    expect(requireVolumeAccess(actor("other"), null, plain)).toBe("readonly");
  });

  it("the named reviewer reviews a task in review, and no other Reviewer does", () => {
    const t = task({ state: "in_review", reviewerId: "rev" });
    expect(requireVolumeAccess(actor("rev", { standing: "reviewer" }), t, plain)).toBe("review");
    expect(requireVolumeAccess(actor("rev2", { standing: "reviewer" }), t, plain)).toBe("readonly");
  });

  it("with no reviewer named, any Reviewer reviews; a Cataloguer does not", () => {
    const t = task({ state: "in_review" });
    expect(requireVolumeAccess(actor("rev", { standing: "reviewer" }), t, plain)).toBe("review");
    expect(requireVolumeAccess(actor("cat"), t, plain)).toBe("readonly");
  });

  it("a lead who may review reviews rather than edits", () => {
    expect(requireVolumeAccess(actor("rev", { standing: "reviewer" }), task({ state: "in_review" }), { ...plain, isLead: true })).toBe("review");
  });

  it("a task that needs a steward is reviewed by a steward only", () => {
    const t = task({ state: "in_review", reviewerPool: "federation_stewards", stewardRequired: true });
    expect(requireVolumeAccess(actor("rev", { standing: "reviewer" }), t, plain)).toBe("readonly");
    expect(requireVolumeAccess(actor("st", { standing: "reviewer", isSteward: true }), t, plain)).toBe("review");
  });

  it("a volunteer with the volunteers switch off reads only", () => {
    expect(requireVolumeAccess(actor("doer", { standing: "volunteer" }), task(), { ...plain, volunteersOff: true })).toBe("readonly");
  });
});

// @version v0.12.0
