/**
 * Tests — the preservation capability
 *
 * This suite pins how the preservation capability is read. Preservation
 * is a federation capability: the flag is
 * `federations.preservation_enabled`, not a column of `tenants`. A tenant
 * row as the request resolves it does not carry its federation's flags,
 * so `hasCapability(tenant, "preservation")` is false for it, and a
 * surface that needs the capability first reads the flag with
 * `withFederationCapabilities(db, tenant)`. The suite checks that:
 *
 *   - the capability is off for a tenant row, whatever its own flags say;
 *   - it is off by default after the read, since migration 0130 turns
 *     every federation off;
 *   - it is on after the read once the tenant's federation has the flag,
 *     and only for tenants of that federation;
 *   - `requireCapability` throws a bare 404 when it is off.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { makeTenantContext } from "../helpers/context";
import {
  hasCapability,
  requireCapability,
  withFederationCapabilities,
  PLATFORM_FEDERATION_ID,
} from "../../app/lib/tenant";

const setFlag = (federationId: string, on: boolean) =>
  env.DB.prepare("UPDATE federations SET preservation_enabled = ? WHERE id = ?").bind(on ? 1 : 0, federationId).run();

describe("preservation capability", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it("is off for a tenant row, which does not carry its federation's flags", async () => {
    await setFlag(DEFAULT_TEST_FEDERATION_ID, true);
    const tenant = makeTenantContext({ mediaPipelineEnabled: true, digitizationEnabled: true, importsEnabled: true });
    expect(hasCapability(tenant, "preservation")).toBe(false);
  });

  it("is off by default once the federation's flag is read", async () => {
    const tenant = await withFederationCapabilities(drizzle(env.DB), makeTenantContext());
    expect(tenant.federationPreservationEnabled).toBe(false);
    expect(hasCapability(tenant, "preservation")).toBe(false);
  });

  it("is on once the federation's flag is set and read", async () => {
    await setFlag(DEFAULT_TEST_FEDERATION_ID, true);
    const base = makeTenantContext();
    const tenant = await withFederationCapabilities(drizzle(env.DB), base);
    expect(hasCapability(tenant, "preservation")).toBe(true);
    // The read adds the flag and leaves the tenant's own fields as they were.
    expect(tenant).toEqual({ ...base, federationPreservationEnabled: true });
  });

  it("stays off for a tenant of another federation", async () => {
    await setFlag(DEFAULT_TEST_FEDERATION_ID, true);
    const tenant = await withFederationCapabilities(
      drizzle(env.DB),
      makeTenantContext({ federationId: PLATFORM_FEDERATION_ID }),
    );
    expect(hasCapability(tenant, "preservation")).toBe(false);
  });

  it("is off for a tenant whose federation is not found", async () => {
    const tenant = await withFederationCapabilities(
      drizzle(env.DB),
      makeTenantContext({ federationId: "00000000-0000-4000-8000-000000000000" }),
    );
    expect(hasCapability(tenant, "preservation")).toBe(false);
  });

  it("requireCapability throws a bare 404 when it is off", () => {
    try {
      requireCapability(makeTenantContext(), "preservation");
      expect.fail("should throw");
    } catch (e) {
      expect((e as Response).status).toBe(404);
      expect((e as Response).body).toBeNull();
    }
  });
});

// @version v0.10.0
