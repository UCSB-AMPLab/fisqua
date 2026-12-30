/**
 * Description Links File Export (description_links.json)
 *
 * This suite covers the publish step that writes `description_links.json`,
 * the pairs of related descriptions, on a real in-Worker D1, with the
 * in-memory storage of `./memory-storage.ts`. It pins that:
 *
 *   - the file is an array of `{"a", "b"}` objects naming reference
 *     codes, `a` before `b` and the array sorted by `a`, then `b`, in
 *     code-unit order (JavaScript's default sort), including codes that
 *     differ only in case or in an accented letter, and a pair whose id
 *     order and code order disagree;
 *   - a pair with one side unpublished is left out, and so is a pair
 *     with a side in an unpublished fonds, and a pair in another
 *     federation's tenant; a federation member's pairs are in the file
 *     when the member tenants are passed, and a pair two members hold
 *     under the same codes is written once;
 *   - a description counts as in a fonds as the descriptions exporter
 *     counts it, by its root id, so a root whose own root id is null is
 *     left out of both files;
 *   - the member tenants are bound once, so their number does not count
 *     against D1's limit of bound parameters: one query a page, with two
 *     parameters on the first and four on each resumed page, finds the
 *     pairs of the last member as of the first;
 *   - a workspace with no pairs gets `[]`;
 *   - a run split across steps and pages writes each pair once, with the
 *     same bytes as a run in one step.
 *
 * @version v0.12.0
 */

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import {
  DEFAULT_TEST_TENANT_ID,
  DEFAULT_TEST_FEDERATION_ID,
  SECOND_TEST_TENANT_ID,
  applyMigrations,
  cleanDatabase,
} from "../helpers/db";
import { AHR_TENANT_ID } from "../../app/lib/tenant";
import {
  descriptionLinksPageQuery,
  exportDescriptionLinks,
  type LinkExportOptions,
  type LinkExportState,
} from "../../app/lib/export/link-files.server";
import type { ExportStorage } from "../../app/lib/export/r2-client.server";
import type { ExportTenant } from "../../app/lib/export/types";
import { fondsOutlineQuery } from "../../app/lib/export/pipeline.server";
import { MemoryStorage } from "./memory-storage";

const TENANT: ExportTenant = {
  id: DEFAULT_TEST_TENANT_ID,
  federationId: DEFAULT_TEST_FEDERATION_ID,
  slug: "neogranadina",
  descriptiveStandard: "isadg",
};
const KEY = "neogranadina/description_links.json";

type Db = ReturnType<typeof drizzle>;
const now = Date.now();

async function runToEnd(
  db: Db,
  storage: MemoryStorage,
  memberTenantIds?: string[],
  options: Omit<LinkExportOptions, "state"> = {}
): Promise<LinkExportState[]> {
  const states: LinkExportState[] = [];
  let state: LinkExportState | undefined;
  do {
    // Round-trip through JSON, as a Workflow step boundary does.
    state = JSON.parse(
      JSON.stringify(
        await exportDescriptionLinks(db, storage as unknown as ExportStorage, TENANT, memberTenantIds, { ...options, state })
      )
    ) as LinkExportState;
    states.push(state);
  } while (!state.done);
  return states;
}

async function seedRepo(db: Db, tenantId: string, code: string) {
  const repoId = `repo-${tenantId}-${code}`;
  await db.insert(schema.repositories).values({ id: repoId, tenantId, code, name: code, enabled: true, createdAt: now, updatedAt: now });
  return repoId;
}

async function seedDescription(
  db: Db, tenantId: string, repositoryId: string, id: string, referenceCode: string, isPublished = true, parentId: string | null = null,
  rootDescriptionId: string | null = parentId ?? id
) {
  await db.insert(schema.descriptions).values({
    id, tenantId, repositoryId, parentId, rootDescriptionId, descriptionLevel: parentId ? "file" : "fonds", referenceCode,
    title: `Title of ${referenceCode}`, isPublished, createdAt: now, updatedAt: now,
  });
  return id;
}

let linkSeq = 0;
async function link(db: Db, tenantId: string, x: string, y: string) {
  const [a, b] = [x, y].sort();
  await db.insert(schema.descriptionLinks).values({ id: `dl-${++linkSeq}`, tenantId, descriptionAId: a, descriptionBId: b, createdBy: null, createdAt: now });
}

async function seedAhrMember(db: Db) {
  await db.insert(schema.tenants).values({
    id: AHR_TENANT_ID, slug: "ahr", name: "Archivo Histórico de Rionegro", kind: "tenant", descriptiveStandard: "isadg", status: "active",
    workSystemEnabled: false, vocabularyHubEnabled: true, publishPipelineEnabled: true, multiRepositoryEnabled: false,
    federationId: DEFAULT_TEST_FEDERATION_ID, createdAt: now, updatedAt: now,
  });
}

// A D1 binding that logs, for each statement prepared, the number of
// parameters bound to it.
function countingD1(d1: D1Database): { d1: D1Database; binds: number[] } {
  const binds: number[] = [];
  const wrap = (stmt: D1PreparedStatement, i: number): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") {
          return (...args: unknown[]) => {
            binds[i] = args.length;
            return wrap(target.bind(...args), i);
          };
        }
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  return {
    d1: new Proxy(d1, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            binds.push(0);
            return wrap(target.prepare(q), binds.length - 1);
          };
        }
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as D1Database,
    binds,
  };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("description_links.json", () => {
  let db: Db;
  let storage: MemoryStorage;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    db = drizzle(env.DB, { schema });
    storage = new MemoryStorage();
  });

  it("writes [] for a workspace with no pairs", async () => {
    await seedDescription(db, TENANT.id, await seedRepo(db, TENANT.id, "co-acc"), uuid(1), "co-acc-1");
    const states = await runToEnd(db, storage);
    expect(storage.text(KEY)).toBe("[]");
    expect(states.at(-1)!.count).toBe(0);
  });

  it("orders each pair and the array by code units, whatever the id order", async () => {
    const repo = await seedRepo(db, TENANT.id, "co-acc");
    // Ids run against the codes: the stored a side has the later code.
    const codes = ["co-acc-b", "co-acc-B", "co-acc-a", "co-acc-á", "co-acc-Z", "co-acc-10", "co-acc-9"];
    const ids = codes.map((_, i) => uuid(100 - i));
    for (let i = 0; i < codes.length; i++) await seedDescription(db, TENANT.id, repo, ids[i], codes[i]);
    const byCode = (c: string) => ids[codes.indexOf(c)];
    await link(db, TENANT.id, byCode("co-acc-b"), byCode("co-acc-B"));
    await link(db, TENANT.id, byCode("co-acc-a"), byCode("co-acc-á"));
    await link(db, TENANT.id, byCode("co-acc-Z"), byCode("co-acc-a"));
    await link(db, TENANT.id, byCode("co-acc-10"), byCode("co-acc-9"));
    await link(db, TENANT.id, byCode("co-acc-b"), byCode("co-acc-á"));
    await runToEnd(db, storage);
    const pairs = JSON.parse(storage.text(KEY)!) as Array<{ a: string; b: string }>;
    const expected = [
      ["co-acc-b", "co-acc-B"], ["co-acc-a", "co-acc-á"], ["co-acc-Z", "co-acc-a"], ["co-acc-10", "co-acc-9"], ["co-acc-b", "co-acc-á"],
    ]
      .map(([x, y]) => (x < y ? { a: x, b: y } : { a: y, b: x }))
      .sort((p, q) => (p.a < q.a ? -1 : p.a > q.a ? 1 : p.b < q.b ? -1 : p.b > q.b ? 1 : 0));
    expect(pairs).toEqual(expected);
    // Checked by hand against code units: upper case before lower, accented after.
    expect(pairs).toEqual([
      { a: "co-acc-10", b: "co-acc-9" },
      { a: "co-acc-B", b: "co-acc-b" },
      { a: "co-acc-Z", b: "co-acc-a" },
      { a: "co-acc-a", b: "co-acc-á" },
      { a: "co-acc-b", b: "co-acc-á" },
    ]);
    for (const p of pairs) expect(Object.keys(p)).toEqual(["a", "b"]);
  });

  it("leaves out a pair with one side unpublished and another federation's pairs; includes members when passed", async () => {
    const repo = await seedRepo(db, TENANT.id, "co-acc");
    await seedDescription(db, TENANT.id, repo, uuid(1), "co-acc-1");
    await seedDescription(db, TENANT.id, repo, uuid(2), "co-acc-2");
    await seedDescription(db, TENANT.id, repo, uuid(3), "co-acc-3", false);
    await link(db, TENANT.id, uuid(1), uuid(2));
    await link(db, TENANT.id, uuid(1), uuid(3));
    const other = await seedRepo(db, SECOND_TEST_TENANT_ID, "mx-other");
    await seedDescription(db, SECOND_TEST_TENANT_ID, other, uuid(11), "mx-other-1");
    await seedDescription(db, SECOND_TEST_TENANT_ID, other, uuid(12), "mx-other-2");
    await link(db, SECOND_TEST_TENANT_ID, uuid(11), uuid(12));
    await seedAhrMember(db);
    const ahr = await seedRepo(db, AHR_TENANT_ID, "co-ahr");
    await seedDescription(db, AHR_TENANT_ID, ahr, uuid(21), "co-ahr-1");
    await seedDescription(db, AHR_TENANT_ID, ahr, uuid(22), "co-ahr-2");
    await link(db, AHR_TENANT_ID, uuid(21), uuid(22));

    await runToEnd(db, storage);
    expect(JSON.parse(storage.text(KEY)!)).toEqual([{ a: "co-acc-1", b: "co-acc-2" }]);

    storage = new MemoryStorage();
    await runToEnd(db, storage, [TENANT.id, AHR_TENANT_ID]);
    expect(JSON.parse(storage.text(KEY)!)).toEqual([{ a: "co-acc-1", b: "co-acc-2" }, { a: "co-ahr-1", b: "co-ahr-2" }]);
  });

  it("leaves out a pair with a published description in an unpublished fonds", async () => {
    const repo = await seedRepo(db, TENANT.id, "co-acc");
    await seedDescription(db, TENANT.id, repo, uuid(1), "co-acc-f1");
    await seedDescription(db, TENANT.id, repo, uuid(2), "co-acc-f2", false);
    await seedDescription(db, TENANT.id, repo, uuid(11), "co-acc-f1-001", true, uuid(1));
    await seedDescription(db, TENANT.id, repo, uuid(12), "co-acc-f1-002", true, uuid(1));
    await seedDescription(db, TENANT.id, repo, uuid(21), "co-acc-f2-001", true, uuid(2));
    await link(db, TENANT.id, uuid(11), uuid(12));
    await link(db, TENANT.id, uuid(11), uuid(21));
    await link(db, TENANT.id, uuid(1), uuid(21));
    await runToEnd(db, storage);
    expect(JSON.parse(storage.text(KEY)!)).toEqual([{ a: "co-acc-f1-001", b: "co-acc-f1-002" }]);
  });

  it("writes one object for a pair two member tenants both hold under the same codes", async () => {
    await seedAhrMember(db);
    for (const [tenantId, base] of [[TENANT.id, 0], [AHR_TENANT_ID, 50]] as const) {
      const repo = await seedRepo(db, tenantId, `r-${base}`);
      await seedDescription(db, tenantId, repo, uuid(base + 1), "co-shared-1");
      await seedDescription(db, tenantId, repo, uuid(base + 2), "co-shared-2");
      await link(db, tenantId, uuid(base + 1), uuid(base + 2));
    }
    for (const options of [{}, { linkPageSize: 1 }]) {
      const s = new MemoryStorage();
      await runToEnd(db, s, [TENANT.id, AHR_TENANT_ID], options);
      expect(JSON.parse(s.text(KEY)!)).toEqual([{ a: "co-shared-1", b: "co-shared-2" }]);
    }
  });

  it("reads any number of member tenants in one query", async () => {
    const repo = await seedRepo(db, TENANT.id, "co-acc");
    await seedDescription(db, TENANT.id, repo, uuid(1), "co-acc-1");
    await seedDescription(db, TENANT.id, repo, uuid(2), "co-acc-2");
    await seedDescription(db, TENANT.id, repo, uuid(3), "co-acc-3");
    await link(db, TENANT.id, uuid(1), uuid(2));
    await link(db, TENANT.id, uuid(1), uuid(3));
    // The last member holds a pair too, so a member list cut short loses it.
    await seedAhrMember(db);
    const ahr = await seedRepo(db, AHR_TENANT_ID, "co-ahr");
    await seedDescription(db, AHR_TENANT_ID, ahr, uuid(21), "co-ahr-1");
    await seedDescription(db, AHR_TENANT_ID, ahr, uuid(22), "co-ahr-2");
    await link(db, AHR_TENANT_ID, uuid(21), uuid(22));
    // More member ids than D1 binds parameters, on resumed pages.
    const members = [TENANT.id, ...Array.from({ length: 150 }, (_, i) => `t-none-${i}`), AHR_TENANT_ID];
    const counting = countingD1(env.DB);
    await runToEnd(drizzle(counting.d1, { schema }), storage, members, { linkPageSize: 1 });
    expect(JSON.parse(storage.text(KEY)!)).toEqual([
      { a: "co-acc-1", b: "co-acc-2" }, { a: "co-acc-1", b: "co-acc-3" }, { a: "co-ahr-1", b: "co-ahr-2" },
    ]);
    // One query a page, three pairs and the empty page that ends the run:
    // the members and the limit on the first, the cursor's two codes added
    // on each resumed page.
    expect(counting.binds).toEqual([2, 4, 4, 4]);
  });

  it("leaves out what the descriptions file leaves out: a root whose own root id is null", async () => {
    const repo = await seedRepo(db, TENANT.id, "co-acc");
    // A published root with no root id of its own, and a child under it.
    await seedDescription(db, TENANT.id, repo, uuid(1), "co-acc-r", true, null, null);
    await seedDescription(db, TENANT.id, repo, uuid(11), "co-acc-r-001", true, uuid(1));
    // A fonds stored as creation stores one.
    await seedDescription(db, TENANT.id, repo, uuid(2), "co-acc-f");
    await seedDescription(db, TENANT.id, repo, uuid(21), "co-acc-f-001", true, uuid(2));
    await link(db, TENANT.id, uuid(1), uuid(21));
    await link(db, TENANT.id, uuid(1), uuid(2));
    await link(db, TENANT.id, uuid(11), uuid(21));
    await link(db, TENANT.id, uuid(2), uuid(21));
    // Another such root with the greater id of its pairs, so that either side of a link is checked.
    await seedDescription(db, TENANT.id, repo, uuid(90), "co-acc-z", true, null, null);
    await link(db, TENANT.id, uuid(21), uuid(90));
    await link(db, TENANT.id, uuid(2), uuid(90));
    // The codes the descriptions exporter writes, fonds by fonds.
    const written = new Set<string>();
    for (const root of [uuid(1), uuid(2), uuid(90)]) {
      for (const row of await fondsOutlineQuery(db, TENANT.id, root).all()) written.add(row.referenceCode);
    }
    expect([...written].sort()).toEqual(["co-acc-f", "co-acc-f-001", "co-acc-r-001"]);
    await runToEnd(db, storage);
    const pairs = JSON.parse(storage.text(KEY)!) as Array<{ a: string; b: string }>;
    expect(pairs).toEqual([{ a: "co-acc-f", b: "co-acc-f-001" }, { a: "co-acc-f-001", b: "co-acc-r-001" }]);
    for (const p of pairs) expect(written.has(p.a) && written.has(p.b)).toBe(true);
  });

  it("writes each pair once when the run hands over between steps and pages", async () => {
    const repo = await seedRepo(db, TENANT.id, "co-acc");
    for (let i = 1; i <= 12; i++) await seedDescription(db, TENANT.id, repo, uuid(i), `co-acc-${String(i).padStart(2, "0")}`);
    for (let i = 1; i < 12; i++) await link(db, TENANT.id, uuid(i), uuid(i + 1));
    await link(db, TENANT.id, uuid(1), uuid(12));
    await runToEnd(db, storage);
    const whole = storage.text(KEY)!;
    const split = new MemoryStorage();
    const states = await runToEnd(db, split, undefined, { linkPageSize: 2, rowsPerStep: 3, partSize: 5 * 1024 * 1024 });
    expect(states.length).toBeGreaterThan(3);
    expect(split.text(KEY)).toBe(whole);
    const pairs = JSON.parse(whole) as Array<{ a: string; b: string }>;
    expect(pairs).toHaveLength(12);
    expect(new Set(pairs.map((p) => `${p.a}|${p.b}`)).size).toBe(12);
    expect(states.at(-1)!.count).toBe(12);
  });

  it("drives the page query from the links table, finding each description by its id", async () => {
    // D1's planner, on a workspace of a hundred thousand descriptions,
    // otherwise started from the published fonds and walked every
    // description; the join order is fixed so that cannot recur.
    const plan = await db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN ${descriptionLinksPageQuery(JSON.stringify([TENANT.id]), ["a", "b", "", ""], 2000)}`
    );
    const steps = plan.map((r) => r.detail).filter((d) => /^(SCAN|SEARCH) (l|side_a|side_b|fonds_a|fonds_b)\b/.test(d));
    expect(steps[0]).toMatch(/^SCAN l\b|^SEARCH l\b/);
    for (const alias of ["side_a", "side_b", "fonds_a", "fonds_b"]) {
      const step = steps.find((d) => d.startsWith(`SEARCH ${alias} `));
      expect(step, alias).toMatch(/\(id=\?\)/);
    }
  });
});

// @version v0.12.0
