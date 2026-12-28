/**
 * Tests — area admins at the route boundary
 *
 * This suite checks area admins at the route boundary. Each area admin
 * reaches their own area's admin pages and nothing else. For every area
 * this suite calls one of the area's loaders, the other areas' loaders,
 * and the two surfaces that stay with the workspace admin
 * (`/projects/new` and `/admin/users`), as a user who holds that area's
 * flag alone:
 *
 *   - records: `/admin/descriptions` answers, `/admin/entities` 403s;
 *   - authorities: `/admin/entities` answers, `/admin/descriptions` 403s;
 *   - imports: `/admin/imports` answers, both module pages 403;
 *   - digitization: every page here 403s (its own screens are pinned in
 *     `tests/capture/screens.test.ts`);
 *
 * and `/projects/new` and `/admin/users` 403 for all four. Duplicates
 * answers the authorities admin and Vocabulary the records admin; each
 * refuses the others. A workspace admin is the control: every page
 * answers.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import {
  applyMigrations,
  cleanDatabase,
  seedTenants,
  seedFederations,
  DEFAULT_TEST_TENANT_ID,
} from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { loader as descriptionsLoader } from "../../app/routes/_auth.admin.descriptions";
import { loader as entitiesLoader } from "../../app/routes/_auth.admin.entities";
import { loader as importsLoader } from "../../app/routes/_auth.admin.imports";
import { loader as duplicatesLoader } from "../../app/routes/_auth.admin.decisions.duplicates";
import { loader as vocabularyLoader } from "../../app/routes/_auth.admin.decisions.vocabulary";
import { loader as newProjectLoader } from "../../app/routes/_auth.projects.new";
import { loader as usersLoader } from "../../app/routes/_auth.admin.users";

type Loader = (args: any) => Promise<unknown>;

function context(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: user.tenantId, importsEnabled: true }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function status(loader: Loader, path: string, user: User): Promise<number> {
  try {
    await loader({
      request: new Request(`http://neogranadina.fisqua.test${path}`),
      context: context(user),
      params: {},
    });
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

const PAGES: Record<string, [Loader, string]> = {
  descriptions: [descriptionsLoader, "/admin/descriptions"],
  entities: [entitiesLoader, "/admin/entities"],
  imports: [importsLoader, "/admin/imports"],
  duplicates: [duplicatesLoader, "/admin/decisions/duplicates"],
  vocabulary: [vocabularyLoader as Loader, "/admin/decisions/vocabulary"],
  newProject: [newProjectLoader, "/projects/new"],
  users: [usersLoader, "/admin/users"],
};

const EXPECTED: Record<string, Record<keyof typeof PAGES, number>> = {
  isRecordsAdmin: { descriptions: 200, entities: 403, imports: 403, duplicates: 403, vocabulary: 200, newProject: 403, users: 403 },
  isAuthoritiesAdmin: { descriptions: 403, entities: 200, imports: 403, duplicates: 200, vocabulary: 403, newProject: 403, users: 403 },
  isImportsAdmin: { descriptions: 403, entities: 403, imports: 200, duplicates: 403, vocabulary: 403, newProject: 403, users: 403 },
  isDigitizationAdmin: { descriptions: 403, entities: 403, imports: 403, duplicates: 403, vocabulary: 403, newProject: 403, users: 403 },
  isAdmin: { descriptions: 200, entities: 200, imports: 200, duplicates: 200, vocabulary: 200, newProject: 200, users: 200 },
};

async function userWith(flag: string): Promise<User> {
  const row = await createTestUser({});
  return makeUserContext({ id: row.id, tenantId: DEFAULT_TEST_TENANT_ID, [flag]: true });
}

describe("area admins at the route boundary", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedFederations();
    await seedTenants();
  });

  for (const [flag, pages] of Object.entries(EXPECTED)) {
    for (const [page, expected] of Object.entries(pages)) {
      const [loader, path] = PAGES[page];
      it(`${flag}: ${path} answers ${expected}`, async () => {
        expect(await status(loader, path, await userWith(flag))).toBe(expected);
      });
    }
  }
});

// @version v0.12.0
