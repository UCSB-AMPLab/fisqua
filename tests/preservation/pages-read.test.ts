/**
 * Tests — the preservation pages' reads and gates
 *
 * This suite seeds the preservation registry directly and reads it
 * through the two page loaders, the dashboard loader and the module
 * behind them (`registry-read.server.ts`). It pins:
 *
 *   - the gate: a bare 404 from both pages when the federation does not
 *     have the preservation capability, a bare 403 for someone who is not
 *     a steward of it, and the page for a home admin of the lead
 *     workspace and for a steward grant; `canOpenPreservation`, which the
 *     sidebar and the dashboard read, agrees;
 *   - the latest check the read picks for a copy is the ledger's
 *     (`latestCheckOf`) over all of the copy's events: a later partial
 *     check of a version after v1 is passed over, a tie goes to the check
 *     that did not pass, and an older fail behind a later pass is not it;
 *   - scoping: another federation's objects never reach the page, and a
 *     description of another workspace is not linked;
 *   - the federation page's rows and filters, and the dashboard's count;
 *   - the object page: its versions, copies with their standing, history
 *     newest first with the person who acted, the federation's location
 *     types, and a 404 for an object of another federation;
 *   - the reads: a fixed number of statements whatever the number of
 *     objects below one page, none of them a write, each on an index and
 *     none a scan of a registry table.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import {
  applyMigrations,
  cleanDatabase,
  seedFederations,
  DEFAULT_TEST_FEDERATION_ID as F,
  DEFAULT_TEST_TENANT_ID as T,
  SECOND_TEST_FEDERATION_ID as OTHER_F,
  SECOND_TEST_TENANT_ID as OTHER_T,
} from "../helpers/db";
import { createGrantUser, createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedDescription, seedRepository } from "../helpers/project-volumes";
import { recordingD1, isWrite } from "../helpers/recording-d1";
import { tenantContext, userContext, type Tenant, type User } from "../../app/context";
import { DAY_MS, latestCheckOf, type LedgerEvent } from "../../app/lib/preservation/ledger";
import { DEFAULT_PRESERVATION_POLICY, type PreservationPolicy } from "../../app/lib/preservation/policy";
import { canOpenPreservation } from "../../app/lib/preservation/access.server";
import { recordLatestCheckSql } from "../../app/lib/preservation/copy-status-sql";
import {
  buildFederationPage,
  copiesNeedingCheck,
  parseFederationFilters,
  type FederationRegistry,
  type RegistryCopy,
  type RegistryObject,
} from "../../app/lib/preservation/pages";
import {
  copiesNeedingCheckOf,
  readCopyCounts,
  readFederationLocationTypes,
  readFederationPage,
  readObjectCopies,
  readObjectHistory,
} from "../../app/lib/preservation/registry-read.server";
import { storedAndLedgerChecks } from "../helpers/preservation-latest-check";
import { loader as federationLoader } from "../../app/routes/_auth.admin.preservation";
import { loader as objectLoader } from "../../app/routes/_auth.admin.preservation.objects.$objectId";
import { loader as dashboardLoader } from "../../app/routes/_auth.dashboard";

const NOW = Date.now();
const policyOf = (): PreservationPolicy => DEFAULT_PRESERVATION_POLICY;
const SHA = "b".repeat(64);
const run = (sqlText: string, ...binds: unknown[]) => env.DB.prepare(sqlText).bind(...binds).run();
let serial = 0;

async function objectRow(
  federationId: string,
  tenantId: string,
  ocflId: string,
  opts: { descriptionId?: string | null; versions?: number } = {},
): Promise<string> {
  const id = `o-${String(++serial).padStart(4, "0")}`;
  const versions = opts.versions ?? 1;
  await run(
    "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, description_id, unit_kind, head_version, inventory_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'tomo', ?, ?, 1, 1)",
    id, federationId, tenantId, ocflId, ocflId.split("/")[1], opts.descriptionId ?? null, versions, SHA,
  );
  for (let n = 1; n <= versions; n++) {
    await run(
      "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, file_count, byte_count, inventory_sha256, recorded_at) VALUES (?, ?, ?, '2026-11-01T00:00:00Z', ?, 'Test Archive', ?, ?, ?, 1)",
      tenantId, id, n, `Test message v${n}`, 10 * n, 1_500_000_000 * n, SHA,
    );
  }
  return id;
}

async function copyRow(tenantId: string, objectId: string, locationType: string, role: string, seen: number | null = 1): Promise<string> {
  const id = `c-${String(++serial).padStart(4, "0")}`;
  await run(
    "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, head_version_seen, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)",
    id, tenantId, objectId, locationType, `${locationType}/${objectId}/`, role, seen,
  );
  return id;
}

async function eventRow(
  federationId: string,
  tenantId: string,
  objectId: string,
  e: { kind: string; copyId?: string | null; result?: string | null; at: number; recordedAt?: number; version?: number | null; detail?: string | null; actor?: string | null },
): Promise<string> {
  const id = `e-${String(++serial).padStart(4, "0")}`;
  await run(
    "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, detail, actor, occurred_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'run', ?, ?, ?, ?)",
    id, federationId, tenantId, objectId, e.version === undefined ? 1 : e.version, e.copyId ?? null, e.kind, e.result ?? null,
    e.kind === "fixity-check" ? "ocfl-validate" : null, e.detail ?? null, e.actor ?? null, e.at, e.recordedAt ?? e.at,
  );
  // As every writer of a check does, in the same batch: keep the copy's latest check on its row.
  if (e.kind === "fixity-check") await env.DB.prepare(recordLatestCheckSql(id)).run();
  return id;
}

/**
 * The whole federation's rows as the old TypeScript path read them:
 * every object, and every copy with the ledger's latest check over all
 * of its events. The reference the SQL reads are held equal to.
 */
async function referenceRegistry(federationId: string): Promise<FederationRegistry> {
  const objects = (await env.DB.prepare(
    `SELECT o.id AS id, o.tenant_id AS tenantId, t.slug AS workspace, o.ocfl_id AS ocflId, o.reference_code AS referenceCode,
       d.id AS descriptionId, d.title AS descriptionTitle, o.unit_kind AS unitKind, o.head_version AS headVersion, o.state AS state,
       v.file_count AS fileCount, v.byte_count AS byteCount, o.digest_algorithm AS digestAlgorithm, o.inventory_sha256 AS inventorySha256
     FROM preservation_objects o LEFT JOIN tenants t ON t.id = o.tenant_id
     LEFT JOIN descriptions d ON d.id = o.description_id AND d.tenant_id = o.tenant_id
     LEFT JOIN preservation_versions v ON v.object_id = o.id AND v.number = o.head_version
     WHERE o.federation_id = ?`,
  ).bind(federationId).all<RegistryObject>()).results;
  const events = (await env.DB.prepare(
    "SELECT id, copy_id AS copyId, kind, result, method, origin, version, json_extract(detail, '$.hashed_scope') AS hashedScope, occurred_at AS occurredAt, recorded_at AS recordedAt FROM preservation_events WHERE federation_id = ?",
  ).bind(federationId).all<LedgerEvent>()).results;
  const copies = (await env.DB.prepare(
    `SELECT c.id AS id, c.object_id AS objectId, c.location_type AS locationType, c.locator AS locator, c.role AS role, c.state AS state,
       c.head_version_seen AS headVersionSeen, c.object_lock AS objectLock, c.retain_until AS retainUntil
     FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id WHERE o.federation_id = ? ORDER BY c.id`,
  ).bind(federationId).all<Omit<RegistryCopy, "latestCheck">>()).results.map((c): RegistryCopy => {
    const check = latestCheckOf(c.id, events);
    const event = check ? events.find((e) => e.id === check.id)! : null;
    return { ...c, latestCheck: check ? { ...check, hashedScope: event!.hashedScope ?? null, version: event!.version ?? null } : null };
  });
  return { objects, copies };
}

function context(user: User, tenant: Tenant): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant);
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status;
    throw thrown;
  }
}

const dashboardArgs = (user: User) =>
  ({ request: new Request("http://neogranadina.fisqua.test/"), context: context(user, makeTenantContext({ workSystemEnabled: false })), params: {} }) as any;
const loadFederation = (user: User, q = "") =>
  federationLoader({ request: new Request(`http://neogranadina.fisqua.test/admin/preservation${q}`), context: context(user, makeTenantContext()), params: {} } as any);
const loadObject = (user: User, objectId: string) =>
  objectLoader({
    request: new Request(`http://neogranadina.fisqua.test/admin/preservation/objects/${objectId}`),
    context: context(user, makeTenantContext()),
    params: { objectId },
  } as any);

async function person(opts: { isAdmin?: boolean; tenantId?: string; name?: string } = {}): Promise<User> {
  const row = await createTestUser({ isAdmin: opts.isAdmin, tenantId: opts.tenantId, name: opts.name });
  return makeUserContext({ id: row.id, tenantId: row.tenantId, email: row.email, name: row.name, isAdmin: row.isAdmin });
}

/**
 * A federation of 24 more objects in two collections, every status and
 * every filter represented: one to four copies each, at three location
 * types and four roles, with passes of every age, fails, partials,
 * copies behind the head, missing and retired copies, withdrawn and
 * unlinked objects.
 */
async function seedFederation() {
  const repo = await seedRepository();
  const ages = [1, 100, 200, 400, 800];
  for (let i = 0; i < 24; i++) {
    const prefix = i % 3 === 0 ? "co-ss" : "co-tt";
    const d = i % 4 === 0 ? null : await seedDescription({ repositoryId: repo, referenceCode: `${prefix}-x${i}` });
    const o = await objectRow(F, T, `${prefix}/${prefix}-x${String(i).padStart(2, "0")}`, { descriptionId: d, versions: 1 + (i % 2) });
    if (i % 7 === 6) await run("UPDATE preservation_objects SET state = 'withdrawn' WHERE id = ?", o);
    const kinds: Array<[string, string]> = [["b2", "canonical"], ["dropbox", "offsite"], ["nas", "local"], ["glacier", "offline"]];
    for (let k = 0; k <= i % 4; k++) {
      const seen = (i + k) % 5 === 0 ? 1 : 1 + (i % 2);
      const copy = await copyRow(T, o, kinds[k][0], kinds[k][1], (i + k) % 9 === 0 ? null : seen);
      if ((i + k) % 6 === 5) await run("UPDATE preservation_copies SET state = 'retired' WHERE id = ?", copy);
      if ((i + k) % 8 === 7) await run("UPDATE preservation_copies SET state = 'missing' WHERE id = ?", copy);
      if ((i + k) % 3 === 2) continue;
      const result = (i + k) % 5 === 1 ? "fail" : (i + k) % 7 === 3 ? "partial" : "pass";
      await eventRow(F, T, o, { kind: "fixity-check", copyId: copy, result, at: NOW - ages[(i + k) % ages.length] * DAY_MS });
    }
  }
}

let admin: User;
let member: User;
let desc: string;
let linked: string;
let unlinked: string;
let foreign: string;
let b2: string;
let dbx: string;

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  await seedFederations();
  await run("UPDATE federations SET preservation_enabled = 1, preservation_policy = NULL WHERE id = ?", F);
  admin = await person({ isAdmin: true, name: "Test Admin" });
  member = await person({ name: "Test Member" });
  const repo = await seedRepository();
  desc = await seedDescription({ repositoryId: repo, referenceCode: "co-tt-001" });
  linked = await objectRow(F, T, "co-tt/co-tt-001", { descriptionId: desc, versions: 2 });
  unlinked = await objectRow(F, T, "co-tt/co-tt-transition");
  foreign = await objectRow(OTHER_F, OTHER_T, "co-zz/co-zz-001");
  b2 = await copyRow(T, linked, "b2", "canonical", 2);
  dbx = await copyRow(T, linked, "dropbox", "offsite", 1);
  await copyRow(T, unlinked, "b2", "canonical");
  await copyRow(OTHER_T, foreign, "b2", "canonical");
  await eventRow(F, T, linked, { kind: "object-registered", at: NOW - 30 * DAY_MS, actor: admin.id });
  await eventRow(F, T, linked, { kind: "copy-added", copyId: b2, at: NOW - 30 * DAY_MS });
  await eventRow(F, T, linked, { kind: "fixity-check", copyId: b2, result: "pass", at: NOW - 10 * DAY_MS, actor: admin.id });
});

describe("the gate", () => {
  it("does not read the stored policy of a federation without the capability, so a bad one breaks nothing", async () => {
    await run("UPDATE federations SET preservation_enabled = 0, preservation_policy = '{}' WHERE id = ?", F);
    expect(await canOpenPreservation(drizzle(env.DB), admin, makeTenantContext())).toBeNull();
    expect(await status(loadFederation(admin))).toBe(404);
    expect(((await dashboardLoader(dashboardArgs(admin))) as any).preservationChecks).toBeNull();
  });

  it("keeps the sidebar and the dashboard working when the stored policy does not parse, and shows the pages an error state", async () => {
    await run("UPDATE federations SET preservation_policy = '{}' WHERE id = ?", F);
    const open = await canOpenPreservation(drizzle(env.DB), admin, makeTenantContext());
    expect(open).not.toBeNull();
    expect(open!.policy).toBeNull();
    expect(((await dashboardLoader(dashboardArgs(admin))) as any).preservationChecks).toBeNull();
    expect(await loadFederation(admin)).toEqual({ policyError: true });
    expect(await loadObject(admin, linked)).toEqual({ policyError: true });
    expect(await status(loadFederation(member))).toBe(403);
  });

  it("is a bare 404 on both pages when the federation does not have the capability", async () => {
    await run("UPDATE federations SET preservation_enabled = 0 WHERE id = ?", F);
    expect(await status(loadFederation(admin))).toBe(404);
    expect(await status(loadObject(admin, linked))).toBe(404);
    expect(await canOpenPreservation(drizzle(env.DB), admin, makeTenantContext())).toBeNull();
  });

  it("is a bare 403 for someone who is not a steward", async () => {
    expect(await status(loadFederation(member))).toBe(403);
    expect(await status(loadObject(member, linked))).toBe(403);
    expect(await canOpenPreservation(drizzle(env.DB), member, makeTenantContext())).toBeNull();
  });

  it("opens for a home admin of the lead workspace and for a steward grant, not for a staff grant", async () => {
    expect(await status(loadFederation(admin))).toBe(200);
    const steward = await createGrantUser("steward");
    expect(await status(loadFederation(steward))).toBe(200);
    expect(await status(loadObject(steward, linked))).toBe(200);
    expect(await canOpenPreservation(drizzle(env.DB), steward, makeTenantContext())).not.toBeNull();
    const staff = await createGrantUser("staff");
    expect(await status(loadFederation(staff))).toBe(403);
  });
});

describe("the registry reads", () => {
  it("read each copy's latest full check from its row, as the ledger gives it over the events", async () => {
    // On dbx: an older pass, a later partial-scope check of v2 and a
    // later root-files check (both passed over), and at one same time a
    // pass and a fail (the fail wins).
    const tie = NOW - 5 * DAY_MS;
    await eventRow(F, T, linked, { kind: "fixity-check", copyId: dbx, result: "pass", at: NOW - 40 * DAY_MS });
    await eventRow(F, T, linked, { kind: "fixity-check", copyId: dbx, result: "pass", at: tie });
    await eventRow(F, T, linked, { kind: "fixity-check", copyId: dbx, result: "fail", at: tie });
    await eventRow(F, T, linked, {
      kind: "fixity-check", copyId: dbx, result: "pass", at: NOW - DAY_MS, version: 2, detail: JSON.stringify({ hashed_scope: "head_version" }),
    });
    await eventRow(F, T, linked, {
      kind: "fixity-check", copyId: dbx, result: "pass", at: NOW - DAY_MS, version: 1, detail: JSON.stringify({ hashed_scope: "root_files" }),
    });
    // On b2: a fail behind the later pass the seed wrote.
    await eventRow(F, T, linked, { kind: "fixity-check", copyId: b2, result: "fail", at: NOW - 20 * DAY_MS });

    const { stored, ledger } = await storedAndLedgerChecks(async (q) => (await env.DB.prepare(q).all()).results as Record<string, unknown>[]);
    expect(stored).toEqual(ledger);
    const copies = await readObjectCopies(drizzle(env.DB), linked);
    expect(copies.find((c) => c.id === dbx)!.latestCheck).toMatchObject({ result: "fail", method: "ocfl-validate", origin: "run" });
    expect(copies.find((c) => c.id === b2)!.latestCheck?.result).toBe("pass");
  });

  it("list copies by location type in the policy's order, then locator, with retired ones last", async () => {
    const object = await objectRow(F, T, "co-tt/co-tt-050");
    const copy = async (locationType: string, role: string, locator: string, state = "present") => {
      const id = await copyRow(T, object, locationType, role);
      await run("UPDATE preservation_copies SET locator = ?, state = ? WHERE id = ?", locator, state, id);
      return id;
    };
    const nas = await copy("nas", "local", "nas/a/");
    const retired = await copy("b2", "canonical", "b2/0/", "retired");
    const dropbox = await copy("dropbox", "offsite", "dropbox/a/");
    const second = await copy("b2", "offsite", "b2/z/");
    const first = await copy("b2", "canonical", "b2/a/");
    const db = drizzle(env.DB);
    expect((await readObjectCopies(db, object)).map((c) => c.id)).toEqual([first, second, dropbox, nas, retired]);
    const page = await readFederationPage(db, F, policyOf(), parseFederationFilters(new URLSearchParams()), NOW, T, 50);
    const row = page.groups.flatMap((g) => g.rows).find((r) => r.id === object)!;
    expect(row.copies.map((c) => c.id)).toEqual([first, second, dropbox, nas]);
  });

  it("read only the federation's objects, with the description only of the object's own workspace", async () => {
    const otherRepo = await seedRepository(OTHER_T);
    const otherDesc = await seedDescription({ tenantId: OTHER_T, repositoryId: otherRepo, referenceCode: "co-tt-009" });
    const crossed = await objectRow(F, T, "co-tt/co-tt-009", { descriptionId: otherDesc });
    const page = await readFederationPage(drizzle(env.DB), F, policyOf(), parseFederationFilters(new URLSearchParams()), NOW, T, 50);
    const rows = page.groups.flatMap((g) => g.rows);
    expect(rows.map((r) => r.id).sort()).toEqual([linked, unlinked, crossed].sort());
    expect(rows.find((r) => r.id === linked)).toMatchObject({ descriptionId: desc, descriptionTitle: "Test description", workspace: "neogranadina", fileCount: 20, byteCount: 3_000_000_000 });
    expect(rows.find((r) => r.id === crossed)!.descriptionId).toBeNull();
    expect(page.summary.objects).toBe(3);
  });

  it("give the page and the dashboard what the old TypeScript path gives, on a seeded federation", async () => {
    await seedFederation();
    const db = drizzle(env.DB);
    const reference = await referenceRegistry(F);
    // The seed holds every status, so the comparison covers each.
    const everything = buildFederationPage(reference, policyOf(), parseFederationFilters(new URLSearchParams()), NOW, T, 50).summary;
    for (const status of ["ok", "due", "overdue", "never-checked", "failing", "stale"] as const) {
      expect({ status, n: everything.copies[status] > 0 }).toEqual({ status, n: true });
    }
    expect(everything.withdrawn).toBeGreaterThan(0);
    let pagesWalked = 0;
    for (const policy of [policyOf(), { ...policyOf(), minCopies: 1, minLocationTypes: 1 }]) {
      const queries = [
        "", "collection=co-ss", "collection=co-tt", "fixity=failing", "fixity=needs-check", "fixity=ok", "fixity=overdue", "fixity=due",
        "fixity=stale", "fixity=never-checked", "location=dropbox", "location=nas", "policy=below", "policy=met",
        "description=linked", "description=unlinked", "collection=co-ss&fixity=needs-check&location=b2",
      ];
      for (const q of queries) {
        for (const size of [50, 3]) {
          // Walk every page forwards, then come back one page.
          let params = new URLSearchParams(q);
          for (let hop = 0; hop < 20; hop++) {
            const filters = parseFederationFilters(params);
            const sqlPage = await readFederationPage(db, F, policy, filters, NOW, T, size);
            const tsPage = buildFederationPage(reference, policy, filters, NOW, T, size);
            expect({ q: params.toString(), size, page: sqlPage }).toEqual({ q: params.toString(), size, page: tsPage });
            if (sqlPage.previousBefore !== null) {
              const back = new URLSearchParams(params);
              back.delete("after");
              back.set("before", sqlPage.previousBefore);
              const f = parseFederationFilters(back);
              expect(await readFederationPage(db, F, policy, f, NOW, T, size)).toEqual(buildFederationPage(reference, policy, f, NOW, T, size));
            }
            pagesWalked++;
            if (sqlPage.nextAfter === null) break;
            params = new URLSearchParams(params);
            params.delete("before");
            params.set("after", sqlPage.nextAfter);
          }
        }
      }
      expect(copiesNeedingCheckOf(await readCopyCounts(db, F, policy, NOW))).toEqual(copiesNeedingCheck(reference, policy, NOW));
    }
    expect(pagesWalked).toBeGreaterThan(100);
  });

  it("read the page in the same number of statements for one object or many, each on an index, and write nothing", async () => {
    const db = (d: D1Database) => drizzle(d);
    // Every filter set, and a page after an id, so that every statement runs.
    const filters = parseFederationFilters(new URLSearchParams("after=co-aa/x&fixity=needs-check&location=b2&policy=below&description=linked"));
    const one = recordingD1();
    const small = await readFederationPage(db(one.db), F, policyOf(), filters, NOW, T, 50);
    expect(small.total).toBe(1);
    await seedFederation();
    const many = recordingD1();
    const large = await readFederationPage(db(many.db), F, policyOf(), filters, NOW, T, 50);
    expect(large.total).toBeGreaterThan(1);
    await readCopyCounts(db(many.db), F, policyOf(), NOW);
    expect(many.statements.length - 1).toBe(one.statements.length);
    expect(many.statements.filter((s) => isWrite(s.sql))).toEqual([]);
    expect(many.statements.some((s) => /preservation_events/.test(s.sql))).toBe(false);
    for (const s of many.statements) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill(null)).all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail);
      expect({ sql: s.sql, scans: details.filter((d) => /^SCAN (?!json_each|CONSTANT)/.test(d)) }).toEqual({ sql: s.sql, scans: [] });
      expect(details.some((d) => /preservation_objects_(ocfl_id|federation_id)_idx \(federation_id=\?/.test(d) || /preservation_copies_status_idx \(object_id=\?/.test(d))).toBe(true);
    }
  });
});

describe("the federation page", () => {
  it("lists the federation's objects with their copies, and filters them", async () => {
    const data = (await loadFederation(admin)) as any;
    expect(data.federation.name).toBe("Neogranadina");
    expect(data.page.summary).toMatchObject({ objects: 2, versions: 3, belowPolicy: 2 });
    const rows = data.page.groups.flatMap((g: any) => g.rows);
    expect(rows.map((r: any) => r.ocflId)).toEqual(["co-tt/co-tt-001", "co-tt/co-tt-transition"]);
    expect(rows[0].copies.map((c: any) => c.status)).toEqual(["ok", "stale"]);
    expect(rows[0].openDescription).toBe(true);
    const failing = (await loadFederation(admin, "?fixity=needs-check")) as any;
    expect(failing.page.groups.flatMap((g: any) => g.rows.map((r: any) => [r.ocflId, r.copies.map((c: any) => c.status)]))).toEqual([
      ["co-tt/co-tt-001", ["stale"]],
      ["co-tt/co-tt-transition", ["never-checked"]],
    ]);
  });

  it("follows the federation's stored policy", async () => {
    await run(
      "UPDATE federations SET preservation_policy = ? WHERE id = ?",
      JSON.stringify({
        minCopies: 1, minLocationTypes: 1, canonicalRole: "canonical", validateAtIngest: true, compareAtTransfer: true,
        cadenceDays: { canonical: 365, offsite: 365, local: 90, offline: null }, spotCheckDays: 90, locationCadenceDays: { dropbox: 90 },
      }),
      F,
    );
    const data = (await loadFederation(admin)) as any;
    expect(data.federation.policyIsDefault).toBe(false);
    expect(data.page.summary.belowPolicy).toBe(0);
  });
});

describe("the dashboard count", () => {
  it("counts the copies that need a check for a steward, and nothing for anyone else", async () => {
    const ctx = (user: User) => ({ request: new Request("http://neogranadina.fisqua.test/"), context: context(user, makeTenantContext({ workSystemEnabled: false })), params: {} }) as any;
    expect(((await dashboardLoader(ctx(admin))) as any).preservationChecks).toEqual({ total: 2, failing: 0, overdue: 0, neverChecked: 1, stale: 1 });
    expect(((await dashboardLoader(ctx(member))) as any).preservationChecks).toBeNull();
    await run("UPDATE federations SET preservation_enabled = 0 WHERE id = ?", F);
    expect(((await dashboardLoader(ctx(admin))) as any).preservationChecks).toBeNull();
  });
});

describe("the object page", () => {
  it("reads the object's versions, copies, history and the federation's location types", async () => {
    const data = (await loadObject(admin, linked)) as any;
    expect(data.object).toMatchObject({ ocflId: "co-tt/co-tt-001", headVersion: 2, descriptionId: desc });
    expect(data.openDescription).toBe(true);
    expect(data.versions.map((v: any) => [v.number, v.message, v.userName])).toEqual([
      [1, "Test message v1", "Test Archive"],
      [2, "Test message v2", "Test Archive"],
    ]);
    expect(data.page.copies.map((c: any) => [c.locationType, c.standing.status])).toEqual([
      ["b2", "ok"],
      ["dropbox", "stale"],
    ]);
    expect(data.page.below).toEqual({ copies: 1, locationTypes: 1 });
    expect(data.page.history.map((e: any) => [e.kind, e.copyLocation, e.actorName])).toEqual([
      ["fixity-check", "b2", "Test Admin"],
      ["copy-added", "b2", null],
      ["object-registered", null, "Test Admin"],
    ]);
    expect(data.locationTypes.sort()).toEqual(["b2", "dropbox"]);
  });

  it("is a bare 404 for an object of another federation, or none", async () => {
    expect(await status(loadObject(admin, foreign))).toBe(404);
    expect(await status(loadObject(admin, "o-missing"))).toBe(404);
  });

  it("reads an empty history page, not an error, for a page number past any integer", async () => {
    const history = await readObjectHistory(drizzle(env.DB), linked, 18446744073709551616);
    expect(history.events).toEqual([]);
  });

  it("reads the history and the location types on an index, without a scan", async () => {
    const rec = recordingD1();
    await readObjectHistory(drizzle(rec.db), linked, 1);
    await readFederationLocationTypes(drizzle(rec.db), F);
    for (const s of rec.statements) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill(null)).all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail);
      expect({ sql: s.sql, scans: details.filter((d) => /^SCAN /.test(d) && !/json_each/.test(d)) }).toEqual({ sql: s.sql, scans: [] });
    }
  });
});

// @version v0.12.0
