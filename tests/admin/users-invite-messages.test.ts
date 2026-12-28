/**
 * Tests — what the Users page says when an invitation is refused
 *
 * This suite drives the invitation through the route's own action, with
 * the translator the i18next middleware makes for the request, and pins
 * that a refusal carries its reason in the reader's language: here, an
 * address that already belongs to an account in another workspace.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { grantContext, impersonationContext, tenantContext, userContext } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import resources from "../../app/locales";

describe("a refused invitation", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  it.each(["en", "es"] as const)("says why, in the reader's language (%s)", async (lng) => {
    const { action } = await import("../../app/routes/_auth.admin.users");
    const admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true });
    const taken = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    const ctx = new RouterContextProvider();
    ctx.set(userContext, admin);
    ctx.set(tenantContext, makeTenantContext());
    ctx.set(grantContext, null);
    ctx.set(impersonationContext, null);
    (ctx as any).cloudflare = { env };
    await i18nextMiddleware({ request: new Request(`https://neogranadina.fisqua.test/?lang=${lng}`), context: ctx, params: {} } as any, async () => new Response(null));
    const request = new Request("https://neogranadina.fisqua.test/admin/users", {
      method: "POST",
      body: new URLSearchParams({ _action: "inviteUser", email: taken.email }),
    });
    const out = await action({ request, context: ctx, params: {} } as any);
    expect(out).toMatchObject({ ok: false, error: (resources[lng] as any).admin["error.duplicate_email"] ?? (resources[lng] as any).admin.error.duplicate_email });
  });
});

// @version v0.12.0
