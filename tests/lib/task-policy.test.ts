/**
 * Tests — who reviews, assigns, takes and files a task
 *
 * This suite pins the pure rules of `app/lib/tasks/policy.ts`: review
 * by standing and scope, who may assign, that a volunteer never takes
 * from a backlog, when a volunteer may be given a kind, who may review
 * (a project's Lead among them, for unnamed work in their project, and
 * whoever a kind names besides, `mayReviewKind`), and
 * who may file. It reads no database, so it runs in the Node pool.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { decideReview, mayAssign, mayFile, mayGiveTo, mayReview, mayTake } from "../../app/lib/tasks/policy";
import type { SubjectFacts, TaskActor } from "../../app/lib/tasks/contract";
import type { Tenant } from "../../app/context";
import { fixtureKind } from "../helpers/task-kinds";

function actor(over: Partial<TaskActor> = {}): TaskActor {
  return {
    userId: "u-1",
    standing: "cataloguer",
    tenantId: "t-1",
    isWorkspaceAdmin: false,
    areaAdmin: new Set(),
    leadOf: new Set(),
    isSteward: false,
    ...over,
  };
}

/** The two switches policy reads; the Node pool cannot load the D1 test helpers. */
const tenantWith = (over: { workSystemEnabled: boolean; volunteersEnabled: boolean }) => over as unknown as Tenant;

const facts: SubjectFacts = { ref: { type: "description", id: "d-1" }, scope: "workspace", volumeDescriptionId: null, records: [], label: "D" };
const task = { assigneeId: "u-doer", reviewerId: null, reviewerPool: null, projectId: "p-1" } as const;

describe("task policy", () => {
  it("a volunteer's and a cataloguer's work go to review", () => {
    for (const standing of ["volunteer", "cataloguer"] as const) {
      expect(decideReview(actor({ standing }), "workspace")).toEqual({ required: true, pool: null });
      expect(decideReview(actor({ standing, isSteward: true }), "workspace")).toEqual({ required: true, pool: null });
    }
  });

  it("a Reviewer's own work in the workspace goes in without review", () => {
    expect(decideReview(actor({ standing: "reviewer" }), "workspace")).toEqual({ required: false, pool: null });
  });

  it("work on a shared record or another workspace's material goes to a steward, even from a Reviewer", () => {
    expect(decideReview(actor({ standing: "reviewer", isSteward: false }), "federation")).toEqual({ required: true, pool: "federation_stewards" });
    expect(decideReview(actor({ standing: "cataloguer" }), "federation")).toEqual({ required: true, pool: "federation_stewards" });
    expect(decideReview(actor({ standing: "volunteer", isSteward: true }), "federation")).toEqual({ required: true, pool: "federation_stewards" });
  });

  it("a steward who is a Reviewer puts federation work in without review", () => {
    expect(decideReview(actor({ standing: "reviewer", isSteward: true }), "federation")).toEqual({ required: false, pool: null });
  });

  it("a volunteer never takes from the backlog; a cataloguer and a Reviewer do", () => {
    expect(mayTake(actor({ standing: "volunteer" }))).toBe(false);
    expect(mayTake(actor({ standing: "cataloguer" }))).toBe(true);
    expect(mayTake(actor({ standing: "reviewer" }))).toBe(true);
  });

  it("a volunteer can be given a kind only with the volunteers switch on and a kind that allows it", () => {
    const on = tenantWith({ workSystemEnabled: true, volunteersEnabled: true });
    const off = tenantWith({ workSystemEnabled: true, volunteersEnabled: false });
    const noWork = tenantWith({ workSystemEnabled: false, volunteersEnabled: true });
    const vol = { userId: "u-v", standing: "volunteer" } as const;
    expect(mayGiveTo(on, fixtureKind(), vol)).toBe(true);
    expect(mayGiveTo(off, fixtureKind(), vol)).toBe(false);
    expect(mayGiveTo(noWork, fixtureKind(), vol)).toBe(false);
    expect(mayGiveTo(on, fixtureKind({ volunteers: false }), vol)).toBe(false);
    expect(mayGiveTo(off, fixtureKind({ volunteers: false }), { userId: "u-c", standing: "cataloguer" })).toBe(true);
  });

  it("the lead, a workspace admin and the module's area admin assign; a cataloguer does not", () => {
    const t = { projectId: "p-1", module: "records" } as const;
    expect(mayAssign(actor({ leadOf: new Set(["p-1"]) }), t)).toBe(true);
    expect(mayAssign(actor({ leadOf: new Set(["p-2"]) }), t)).toBe(false);
    expect(mayAssign(actor({ isWorkspaceAdmin: true }), t)).toBe(true);
    expect(mayAssign(actor({ areaAdmin: new Set(["records"]) }), t)).toBe(true);
    expect(mayAssign(actor({ areaAdmin: new Set(["authorities"]) }), t)).toBe(false);
    expect(mayAssign(actor({ standing: "reviewer" }), t)).toBe(false);
    expect(mayAssign(actor(), t)).toBe(false);
  });

  it("nobody reviews their own task; with the pool only a steward reviews", () => {
    expect(mayReview(actor({ userId: "u-doer", standing: "reviewer", isSteward: true }), task)).toBe(false);
    expect(mayReview(actor({ standing: "reviewer" }), task)).toBe(true);
    expect(mayReview(actor({ isSteward: true }), task)).toBe(true);
    expect(mayReview(actor({ standing: "cataloguer" }), task)).toBe(false);
    expect(mayReview(actor({ standing: "reviewer" }), { ...task, reviewerPool: "federation_stewards" })).toBe(false);
    expect(mayReview(actor({ isSteward: true }), { ...task, reviewerPool: "federation_stewards" })).toBe(true);
    expect(mayReview(actor({ userId: "u-r", standing: "cataloguer" }), { ...task, reviewerId: "u-r" })).toBe(true);
    expect(mayReview(actor({ standing: "reviewer", isSteward: true }), { ...task, reviewerId: "u-r" })).toBe(false);
  });

  it("a project's Lead reviews unnamed work in their project, as a Reviewer does", () => {
    const lead = actor({ userId: "u-lead", standing: "cataloguer", leadOf: new Set(["p-1"]) });
    expect(mayReview(lead, task)).toBe(true);
    // Not in another project, not work naming someone else, not their own.
    expect(mayReview(lead, { ...task, projectId: "p-2" })).toBe(false);
    expect(mayReview(lead, { ...task, reviewerId: "u-r" })).toBe(false);
    expect(mayReview(lead, { ...task, assigneeId: "u-lead" })).toBe(false);
    // The steward pool stays the stewards'.
    expect(mayReview(lead, { ...task, reviewerPool: "federation_stewards" })).toBe(false);
    // Their own work still goes to review unless they hold the Reviewer standing.
    expect(decideReview(lead, "workspace")).toEqual({ required: true, pool: null });
  });

  it("a kind that names further reviewers lets them review whoever is named, outside the stewards' pool, never the doer", () => {
    const kind = { mayReviewKind: (a: TaskActor) => a.areaAdmin.has("records") };
    const recordsAdmin = actor({ userId: "u-ra", standing: "cataloguer", areaAdmin: new Set(["records"]) });
    expect(mayReview(recordsAdmin, task)).toBe(false);
    expect(mayReview(recordsAdmin, task, kind)).toBe(true);
    expect(mayReview(recordsAdmin, { ...task, reviewerId: "u-r" }, kind)).toBe(true);
    expect(mayReview(recordsAdmin, { ...task, reviewerPool: "federation_stewards" }, kind)).toBe(false);
    expect(mayReview(recordsAdmin, { ...task, assigneeId: "u-ra" }, kind)).toBe(false);
    expect(mayReview(actor({ standing: "cataloguer" }), task, kind)).toBe(false);
  });

  it("a program files anything; a person files where they may assign, unless the kind says otherwise", () => {
    expect(mayFile(null, fixtureKind(), facts, { projectId: "p-1" })).toBe(true);
    expect(mayFile(actor(), fixtureKind(), facts, { projectId: "p-1" })).toBe(false);
    expect(mayFile(actor({ leadOf: new Set(["p-1"]) }), fixtureKind(), facts, { projectId: "p-1" })).toBe(true);
    expect(mayFile(actor(), fixtureKind({ mayFile: () => true }), facts, { projectId: "p-1" })).toBe(true);
  });
});

// @version v0.12.0
