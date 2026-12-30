/**
 * Tests — auth
 *
 * This helper module wraps user-row creation for the test suite.
 * Every user row carries a tenant_id NOT NULL FK to tenants(id), so
 * tests must call `seedTenants()` in beforeEach before invoking
 * createTestUser. The helper defaults to DEFAULT_TEST_TENANT_ID
 * (= NEOGRANADINA_TENANT_ID); pass `tenantId` to assign a different
 * tenant for cross-tenant test scenarios.
 *
 * `createGrantUser` stands up a person who reaches the default tenant
 * through a federation grant: a user row in another tenant (the second
 * test tenant unless told otherwise), a `federation_memberships` row in
 * the default tenant's federation with the given role, and the user as
 * the auth middleware hands it to a loader under that grant, with the
 * grant's effective flags applied (`applyGrantEffectiveRole`). Tests
 * that check what a `staff` or `steward` grant may do use it in place of
 * a hand-built flag set.
 *
 * `storeAccess` writes what a user or a task actor built by hand says
 * they hold: their standing, their role flags, the projects they lead
 * and a steward's place in the federation. A write asks for these again
 * in its batch, so a person who exists only as an object is refused.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import {
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_TENANT_ID,
  getTestDb,
} from "./db";
import { makeUserContext } from "./context";
import { federationMemberships, users } from "../../app/db/schema";
import { applyGrantEffectiveRole, type FederationRole } from "../../app/lib/federation.server";
import type { User } from "../../app/context";
import type { TaskActor } from "../../app/lib/tasks/contract";

/**
 * Creates a test user in the database and returns the user record.
 */
export async function createTestUser(overrides: {
  id?: string;
  tenantId?: string;
  email?: string;
  name?: string;
  isAdmin?: boolean;
} = {}) {
  const db = getTestDb();
  const now = Date.now();

  const user = {
    id: overrides.id ?? crypto.randomUUID(),
    tenantId: overrides.tenantId ?? DEFAULT_TEST_TENANT_ID,
    email: overrides.email ?? `test-${crypto.randomUUID()}@example.com`,
    name: overrides.name ?? "Test User",
    isAdmin: overrides.isAdmin ?? false,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(users).values(user);
  return user;
}

/**
 * Creates a session cookie value for a given user ID.
 * This is a simplified helper for testing -- in production, sessions
 * are managed by createCookieSessionStorage.
 */
export function createTestSessionCookie(userId: string, secret: string): string {
  // For unit tests that don't go through the full HTTP stack,
  // we'll use the session storage directly in the test setup.
  // This placeholder returns the userId for direct injection.
  return userId;
}

/**
 * Creates a user of another tenant with a `role` membership in the
 * default tenant's federation, and returns the effective user a request
 * under that grant carries.
 */
export async function createGrantUser(
  role: FederationRole,
  opts: { tenantId?: string; federationId?: string; name?: string } = {},
): Promise<User> {
  const homeTenantId = opts.tenantId ?? SECOND_TEST_TENANT_ID;
  const federationId = opts.federationId ?? DEFAULT_TEST_FEDERATION_ID;
  const row = await createTestUser({ tenantId: homeTenantId, name: opts.name ?? `Test ${role}` });
  await getTestDb().insert(federationMemberships).values({
    id: crypto.randomUUID(),
    userId: row.id,
    federationId,
    role,
    createdAt: Date.now(),
  });
  return applyGrantEffectiveRole(
    makeUserContext({ id: row.id, tenantId: row.tenantId, email: row.email, name: row.name }),
    { role, federationId, homeTenantId },
  );
}

/** Stores what `person` says they hold, and returns them (module header). */
export async function storeAccess<P extends User | TaskActor>(person: P): Promise<P> {
  const { DB } = env;
  const isUser = "id" in person;
  const id = isUser ? person.id : person.userId;
  const flags = isUser
    ? { is_admin: person.isAdmin, is_super_admin: person.isSuperAdmin, is_collab_admin: person.isCollabAdmin, is_user_manager: person.isUserManager, is_records_admin: person.isRecordsAdmin, is_authorities_admin: person.isAuthoritiesAdmin, is_imports_admin: person.isImportsAdmin, is_digitization_admin: person.isDigitizationAdmin }
    : { is_admin: person.isWorkspaceAdmin, is_collab_admin: person.areaAdmin.has("cataloguing"), is_records_admin: person.areaAdmin.has("records"), is_authorities_admin: person.areaAdmin.has("authorities"), is_digitization_admin: person.areaAdmin.has("capture") };
  await DB.prepare(`UPDATE users SET ${Object.keys(flags).map((f) => `${f} = ?`).join(", ")} WHERE id = ?`).bind(...Object.values(flags).map(Number), id).run();
  await DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1) ON CONFLICT (tenant_id, user_id) DO UPDATE SET standing = excluded.standing")
    .bind(person.tenantId, id, person.standing).run();
  if (isUser) return person;
  for (const projectId of person.leadOf) {
    await DB.prepare("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', 1) ON CONFLICT (project_id, user_id) DO UPDATE SET role = 'lead'").bind(crypto.randomUUID(), projectId, id).run();
  }
  if (person.isSteward) {
    await DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) SELECT ?, ?, federation_id, 'steward', 1 FROM tenants WHERE id = ? ON CONFLICT DO NOTHING").bind(crypto.randomUUID(), id, person.tenantId).run();
  }
  return person;
}

// @version v0.12.0
