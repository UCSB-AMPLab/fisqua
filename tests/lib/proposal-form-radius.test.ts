/**
 * Tests — a proposal's coordinates and radius as the form posts them
 *
 * This suite reads the proposal window's fields through
 * `proposalFromForm` and the "Propose a change" window's through
 * `changeProposalFromForm`, and checks the result against the proposal
 * schema. It pins that a malformed non-empty radius or coordinate
 * (`invalid`, `12abc`, `1e3`) makes the proposal refuse, where it used
 * to be read as no value (a removal) or as its leading digits, and that
 * a plain decimal is read as typed.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { changeProposalFromForm, proposalFromForm } from "../../app/lib/proposal-form.server";
import { proposalSchema } from "../../app/lib/tasks/kinds/proposal.server";
import { DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

const place = { id: "p-1", latitude: 6.25, longitude: -75.56, coordinatePrecision: "approximate", uncertaintyM: 2000 };

describe("a proposal's coordinates and radius as posted", () => {
  it("refuses a new place proposal with a malformed radius or coordinate, and reads plain decimals as typed", async () => {
    const db = drizzle(env.DB);
    const base = { recordType: "place", name: "San Juan", citedEntryId: "e-1", citedNameAsWritten: "San Juan", citedRole: "mentioned", latitude: "6.25", longitude: "-75.56", coordinatePrecision: "approximate" };
    for (const [field, value] of [["uncertaintyM", "invalid"], ["uncertaintyM", "12abc"], ["uncertaintyM", "1e3"], ["latitude", "12abc"], ["longitude", "invalid"]] as const) {
      const raw = await proposalFromForm(db, T, form({ ...base, uncertaintyM: "2000", [field]: value }));
      expect(proposalSchema.safeParse(raw).success, `${field}=${value}`).toBe(false);
    }
    const raw: any = await proposalFromForm(db, T, form({ ...base, uncertaintyM: "0.4" }));
    expect([raw.record.latitude, raw.record.longitude, raw.record.uncertaintyM]).toEqual([6.25, -75.56, 0.4]);
  });

  it("refuses a change proposal with a malformed radius or coordinate, where it used to read a removal or the leading digits", async () => {
    const db = drizzle(env.DB);
    for (const [field, value] of [["uncertaintyM", "invalid"], ["uncertaintyM", "12abc"], ["latitude", "12abc"], ["longitude", "invalid"]] as const) {
      const raw: any = await changeProposalFromForm(db, T, "place", place, form({ [field]: value, baseUpdatedAt: "1" }));
      expect(raw.changes[field], `${field}=${value}`).toBe(value);
      expect(proposalSchema.safeParse({ ...raw, cited: { descriptionId: "d-1" } }).success).toBe(false);
    }
    const raw: any = await changeProposalFromForm(db, T, "place", place, form({ uncertaintyM: "1500", baseUpdatedAt: "1" }));
    expect(raw.changes).toEqual({ uncertaintyM: 1500 });
  });
});

/* @version v0.12.0 */
