/**
 * Tests — the names of the kinds of task
 *
 * This suite pins that every kind of task the app registers
 * (`TASK_KINDS`), and each fixture kind the tests use, names a label key
 * that reads in English and in Spanish through the translator the
 * digest uses, so no digest item shows a bare key in place of a kind's
 * name.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { TASK_KINDS } from "../app/lib/tasks/registry.server";
import { emailTranslator } from "../app/lib/email-locale.server";
import { fixtureKinds } from "./helpers/task-envelope";

describe("the names of the kinds of task", () => {
  it("every registered kind's label key reads in English and Spanish", async () => {
    const contracts = [...TASK_KINDS.values(), ...fixtureKinds().values()];
    expect(contracts.length).toBeGreaterThan(0);
    for (const c of contracts) {
      for (const lng of ["en", "es"] as const) {
        const t = await emailTranslator(lng);
        expect(c.labelKey, c.kind).toMatch(/^[a-z_]+:/);
        expect(t(c.labelKey), `${c.kind} in ${lng}`).not.toBe(c.labelKey.split(":").pop());
      }
    }
  });
});

// @version v0.12.0
