/**
 * Tests — the registry of kinds of task
 *
 * This suite pins `buildRegistry`, `TASK_KINDS`, `kindAvailable` and
 * `kindOf` from `app/lib/tasks/registry.server.ts`, and pins at compile
 * time that the kind contract has no field for a subject state: a task
 * never holds its subject's own state.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, expectTypeOf } from "vitest";
import { buildRegistry, kindAvailable, kindOf, TASK_KINDS } from "../../app/lib/tasks/registry.server";
import type { TaskKindContract } from "../../app/lib/tasks/contract";
import { makeTenantContext } from "../helpers/context";
import { fixtureAfterKind, fixtureKind } from "../helpers/task-kinds";

const t = (over: Parameters<typeof makeTenantContext>[0]) => makeTenantContext(over);

describe("the registry of kinds", () => {
  it("buildRegistry refuses a duplicate kind", () => {
    expect(() => buildRegistry([fixtureKind(), fixtureKind()])).toThrow(/duplicate/);
  });

  it("buildRegistry refuses a kind outside its module, or whose name has no module", () => {
    expect(() => buildRegistry([fixtureKind({ module: "authorities" })])).toThrow(/module/);
    expect(() => buildRegistry([fixtureKind({ kind: "fixture-note" })])).toThrow(/module/);
    expect(() => buildRegistry([fixtureKind({ kind: "Records.fixture-note" })])).toThrow(/module/);
  });

  it("buildRegistry refuses a kind with no subject type", () => {
    expect(() => buildRegistry([fixtureKind({ subjectTypes: [] })])).toThrow(/subject type/);
  });

  it("buildRegistry refuses a review-first kind without a result schema, and a review-after kind without isDone", () => {
    expect(() => buildRegistry([fixtureKind({ result: null })])).toThrow(/result schema/);
    expect(() => buildRegistry([fixtureAfterKind({ isDone: undefined })])).toThrow(/isDone/);
  });

  it("buildRegistry takes valid kinds, and kindOf finds them", () => {
    const kinds = buildRegistry([fixtureKind(), fixtureAfterKind()]);
    expect([...kinds.keys()]).toEqual(["records.fixture-note", "records.fixture-check"]);
    expect(kindOf("records.fixture-note", kinds)?.review).toBe("first");
    expect(kindOf("records.nothing", kinds)).toBeNull();
  });

  it("TASK_KINDS is empty", () => {
    expect([...TASK_KINDS.keys()]).toEqual([]);
    expect(kindOf("records.fixture-note")).toBeNull();
  });

  it("kindAvailable needs the work system and every capability the kind requires", () => {
    expect(kindAvailable(t({ workSystemEnabled: false }), fixtureKind())).toBe(false);
    expect(kindAvailable(t({ workSystemEnabled: true }), fixtureKind())).toBe(true);
    expect(kindAvailable(t({ workSystemEnabled: true, authoritiesEnabled: false }), fixtureKind({ requires: ["authorities"] }))).toBe(false);
    expect(kindAvailable(t({ workSystemEnabled: true, authoritiesEnabled: true }), fixtureKind({ requires: ["authorities"] }))).toBe(true);
    expect(kindAvailable(t({ workSystemEnabled: false, authoritiesEnabled: true }), fixtureKind({ requires: ["authorities"] }))).toBe(false);
  });

  it("the contract has no field for a subject state", () => {
    expectTypeOf<TaskKindContract>().not.toHaveProperty("state");
    expectTypeOf<TaskKindContract>().not.toHaveProperty("subjectState");
    // @ts-expect-error -- a contract literal with a `state` key does not satisfy the contract
    const withState = { ...fixtureKind(), state: "segmented" } satisfies TaskKindContract<{ text: string }>;
    expect(withState.kind).toBe("records.fixture-note");
  });
});

// @version v0.10.0
