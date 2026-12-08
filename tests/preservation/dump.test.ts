/**
 * Tests — the scheduled registry dump
 *
 * This suite pins `app/lib/preservation/dump.server.ts` and the Worker's
 * scheduled call to it. A federation with `preservation_enabled` is read
 * into one JSON document (`federation`, `generatedAt`, `counts`, `objects`,
 * `versions`, `copies`, `events`), the events in `occurred_at` order, whatever
 * the page size of the reads, two copies at one path in two Dropbox
 * namespaces included; a federation without the flag is not read.
 * Each page's query reads through an index that matches its ORDER BY (no
 * temporary sort), federation discovery is paged too, and a federation
 * whose dump would pass the query budget is stopped, logged and left out
 * while the others still go. One counter runs across the whole
 * invocation as well: when it is spent, the federations not yet dumped
 * are skipped, counted in a log line, and the run returns normally.
 * The document is uploaded to `registry-dumps/<slug>/<YYYY-MM-DD>.json`
 * and to `registry-dumps/<slug>/latest.json` with the body's SHA-256 in
 * the object's `x-amz-meta-sha256` header. A missing secret skips the
 * dump with a log line that names the variables and never a value, and
 * the Worker's scheduled handler returns normally. A dump that throws
 * is logged by its error name and swallowed, and the five- and
 * fifteen-minute ticks still run their jobs. Staging names the
 * `-staging` bucket of its own in `wrangler.jsonc`, never `zasqua-backups`.
 *
 * Rows come from the OCFL registry tables (`preservation_objects`,
 * `preservation_versions`, `preservation_copies` and
 * `preservation_events`); the intake tables are not read. The scheduled
 * handler's suite runs with the federation's flag set and no registry
 * rows.
 *
 * Requests go through a stub `fetch`; no test makes a network call. Every
 * value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { DUPLICATE_RECHECK_CRON, SWEEP_CRON } from "../../app/lib/scheduled-dispatch";
import { env, createExecutionContext } from "cloudflare:test";
import {
  applyMigrations,
  cleanDatabase,
  seedTenants,
  seedFederations,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_FEDERATION_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import {
  DUMP_CRON,
  DUMP_SQL,
  MAX_QUERIES_PER_FEDERATION,
  MAX_QUERIES_PER_INVOCATION,
  buildRegistryDump,
  runRegistryDump,
  type DumpEnv,
} from "../../app/lib/preservation/dump.server";

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return { ...actual, createRequestHandler: () => async () => new Response("reached") };
});

const NOW = Date.UTC(2026, 10, 28, 5, 0, 0);
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

const FULL_ENV: DumpEnv = {
  DB: env.DB,
  PRESERVATION_DUMP_ENDPOINT: "https://s3.us-west-004.backblazeb2.com",
  PRESERVATION_DUMP_BUCKET: "test-dump-bucket",
  PRESERVATION_DUMP_KEY_ID: "test-dump-key-id",
  PRESERVATION_DUMP_SECRET_KEY: "test-dump-secret-value",
};

async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface Sent { url: string; method: string; headers: Headers; body: string }

function stubFetch(status = 200) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: Request) => {
    sent.push({ url: input.url, method: input.method, headers: input.headers, body: await input.text() });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const SHA = "a".repeat(64);

async function insertObject(id: string, federationId: string, tenantId: string, code: string, head = 1) {
  await run(
    "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'tomo', ?, ?, 1, 1)",
    id, federationId, tenantId, `co-test/${code}`, code, head, SHA,
  );
}

async function seedRegistry() {
  const F = DEFAULT_TEST_FEDERATION_ID;
  const T = DEFAULT_TEST_TENANT_ID;
  await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", F);
  // Inserted out of order: ids do not agree with insertion order.
  await insertObject("o-2", F, T, "co-test-t002");
  await insertObject("o-1", F, T, "co-test-t001", 2);
  await insertObject("o-3", F, T, "co-test-t003");
  for (const [obj, n] of [["o-1", 2], ["o-3", 1], ["o-1", 1], ["o-2", 1]] as const) {
    await run(
      "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) VALUES (?, ?, ?, '2026-11-01T00:00:00Z', 'test message', 3, 30, ?, 1)",
      T, obj, n, SHA,
    );
  }
  for (const [id, obj] of [["c-3", "o-2"], ["c-1", "o-1"], ["c-2", "o-1"], ["c-4", "o-3"]]) {
    await run(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, created_at, updated_at) VALUES (?, ?, ?, 'b2', ?, 'canonical', 1, 1)",
      id, T, obj, `test-preservation/${id}/`,
    );
  }
  // Inserted out of order: ids and times do not agree with each other.
  for (const [id, obj, at] of [
    ["e-a", "o-1", 500],
    ["e-b", "o-2", 100],
    ["e-c", "o-3", 300],
    ["e-d", "o-1", 300],
    ["e-e", "o-2", 200],
  ] as const) {
    await run(
      "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, kind, origin, detail, occurred_at, recorded_at) VALUES (?, ?, ?, ?, 'object-registered', 'run', '{\"k\":1}', ?, 1000)",
      id, F, T, obj, at,
    );
  }
}

beforeEach(async () => {
  await applyMigrations();
  await cleanDatabase();
  await seedTenants();
  await seedFederations();
});

describe("buildRegistryDump", () => {
  it("dumps objects, versions, copies and events with counts, events in occurred_at order", async () => {
    await seedRegistry();
    const dump = await buildRegistryDump(env.DB, { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" }, NOW);
    expect(Object.keys(dump)).toEqual(["federation", "generatedAt", "counts", "objects", "versions", "copies", "events"]);
    expect(dump.federation).toBe("neogranadina");
    expect(dump.generatedAt).toBe("2026-11-28T05:00:00.000Z");
    expect(dump.counts).toEqual({ objects: 3, versions: 4, copies: 4, events: 5 });
    expect(dump.objects.map((o: any) => o.id)).toEqual(["o-1", "o-2", "o-3"]);
    expect(dump.versions.map((v: any) => [v.object_id, v.number])).toEqual([["o-1", 1], ["o-1", 2], ["o-2", 1], ["o-3", 1]]);
    expect(dump.copies.map((c: any) => c.id)).toEqual(["c-1", "c-2", "c-3", "c-4"]);
    expect(dump.events.map((e: any) => e.id)).toEqual(["e-b", "e-e", "e-c", "e-d", "e-a"]);
  });

  it("keeps stored column names and leaves JSON text columns as text", async () => {
    await seedRegistry();
    const dump = await buildRegistryDump(env.DB, { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" }, NOW);
    expect(Object.keys(dump.objects[0])).toEqual(
      expect.arrayContaining(["id", "federation_id", "tenant_id", "ocfl_id", "reference_code", "head_version", "inventory_sha256", "state"]),
    );
    expect(Object.keys(dump.versions[0])).toEqual(
      expect.arrayContaining(["tenant_id", "object_id", "number", "created", "message", "inventory_sha256"]),
    );
    expect(Object.keys(dump.copies[0])).toEqual(
      expect.arrayContaining(["id", "object_id", "location_type", "locator", "role", "state", "head_version_seen"]),
    );
    expect(dump.events[0].detail).toBe('{"k":1}');
  });

  it("pages versions and copies on their own, whatever the number an object holds", async () => {
    await seedRegistry();
    for (let n = 3; n <= 7; n++) {
      await run(
        "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) VALUES (?, 'o-1', ?, '2026-11-01T00:00:00Z', 'test message', 3, 30, ?, 1)",
        DEFAULT_TEST_TENANT_ID, n, SHA,
      );
    }
    const prepared: string[] = [];
    const watching = new Proxy(env.DB, {
      get(target, prop) {
        const v = (target as any)[prop];
        if (prop !== "prepare") return typeof v === "function" ? v.bind(target) : v;
        return (sql: string) => { prepared.push(sql); return target.prepare(sql); };
      },
    });
    const fed = { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" };
    const whole = await buildRegistryDump(env.DB, fed, NOW);
    const paged = await buildRegistryDump(watching, fed, NOW, { pageSize: 2 });
    expect(paged).toEqual(whole);
    expect(paged.counts.versions).toBe(9);
    expect(paged.versions.filter((v: any) => v.object_id === "o-1").map((v: any) => v.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const reads = prepared.filter((q) => /FROM preservation_(versions|copies)/.test(q));
    expect(reads.length).toBeGreaterThan(0);
    for (const q of reads) expect(q, q).toMatch(/LIMIT \?/);
  });

  it("pages two copies at one path in two Dropbox namespaces across a page boundary, and skips neither", async () => {
    await seedRegistry();
    for (const [id, ns] of [["d-personal", null], ["d-team", "42"]] as const) {
      await run(
        "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, created_at, updated_at, root_namespace) VALUES (?, ?, 'o-1', 'dropbox', 'Root/co-test-t001/', 'offsite', 1, 1, ?)",
        id, DEFAULT_TEST_TENANT_ID, ns,
      );
    }
    const fed = { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" };
    for (const pageSize of [1, 2, 3, 4]) {
      const paged = await buildRegistryDump(env.DB, fed, NOW, { pageSize });
      expect(paged.copies.map((c: any) => c.id), `page size ${pageSize}`).toEqual(["c-1", "c-2", "c-3", "c-4", "d-personal", "d-team"]);
      expect(paged.counts.copies).toBe(6);
    }
  });

  it("does not read the bag-era tables or the intake tables", async () => {
    await seedRegistry();
    const prepared: string[] = [];
    const watching = new Proxy(env.DB, {
      get(target, prop) {
        const v = (target as any)[prop];
        if (prop !== "prepare") return typeof v === "function" ? v.bind(target) : v;
        return (sql: string) => { prepared.push(sql); return target.prepare(sql); };
      },
    });
    await buildRegistryDump(watching, { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" }, NOW);
    const text = prepared.join("\n");
    expect(text).not.toMatch(/preservation_(units|bags|intake|volume_holders|copy_retry)/);
    expect(text).toContain("preservation_objects");
  });

  it("includes an event dated before 1970, first, whatever the page size", async () => {
    await seedRegistry();
    await run(
      "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, kind, origin, source, occurred_at, recorded_at) VALUES ('e-1960', ?, ?, 'o-1', 'fixity-check', 'imported', 'test source', ?, 1000)",
      DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, Date.UTC(1960, 5, 1),
    );
    const fed = { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" };
    for (const options of [{}, { pageSize: 2 }]) {
      const dump = await buildRegistryDump(env.DB, fed, NOW, options);
      expect(dump.counts.events).toBe(6);
      expect(dump.events.map((e: any) => e.id)).toEqual(["e-1960", "e-b", "e-e", "e-c", "e-d", "e-a"]);
    }
  });

  it("reads the same rows whatever the page size", async () => {
    await seedRegistry();
    const fed = { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" };
    const whole = await buildRegistryDump(env.DB, fed, NOW);
    const paged = await buildRegistryDump(env.DB, fed, NOW, { pageSize: 2 });
    expect(paged).toEqual(whole);
  });

  it("leaves another federation's rows out", async () => {
    await seedRegistry();
    const dump = await buildRegistryDump(env.DB, { id: SECOND_TEST_FEDERATION_ID, slug: "second-tenant" }, NOW);
    expect(dump.counts).toEqual({ objects: 0, versions: 0, copies: 0, events: 0 });
  });
});

describe("runRegistryDump", () => {
  it("does not dump a federation without preservation_enabled", async () => {
    await seedRegistry();
    await run("UPDATE federations SET preservation_enabled = 0 WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
    const { sent, fetchImpl } = stubFetch();
    const result = await runRegistryDump(FULL_ENV, { now: NOW, fetchImpl });
    expect(sent).toEqual([]);
    expect(result.status).toBe("done");
    expect(result.federations).toEqual([]);
  });

  it("uploads to the dated key and latest.json with the body's SHA-256 in metadata", async () => {
    await seedRegistry();
    const { sent, fetchImpl } = stubFetch();
    const result = await runRegistryDump(FULL_ENV, { now: NOW, fetchImpl });
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ["PUT", "https://s3.us-west-004.backblazeb2.com/test-dump-bucket/registry-dumps/neogranadina/2026-11-28.json"],
      ["PUT", "https://s3.us-west-004.backblazeb2.com/test-dump-bucket/registry-dumps/neogranadina/latest.json"],
    ]);
    const digest = await sha256Hex(sent[0].body);
    expect(sent[1].body).toBe(sent[0].body);
    for (const s of sent) {
      expect(s.headers.get("x-amz-meta-sha256")).toBe(digest);
      expect(s.headers.get("content-type")).toBe("application/json");
      expect(s.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=test-dump-key-id\//);
      expect(JSON.stringify([...s.headers])).not.toContain("test-dump-secret-value");
    }
    const body = JSON.parse(sent[0].body);
    expect(body.counts).toEqual({ objects: 3, versions: 4, copies: 4, events: 5 });
    expect(result.federations).toEqual([
      { slug: "neogranadina", ok: true, sha256: digest, counts: body.counts },
    ]);
  });

  it("skips with a safe log line when a secret is missing, and sends nothing", async () => {
    await seedRegistry();
    const { sent, fetchImpl } = stubFetch();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { PRESERVATION_DUMP_SECRET_KEY: _omit, ...partial } = FULL_ENV;
    const result = await runRegistryDump(partial, { now: NOW, fetchImpl });
    expect(result.status).toBe("skipped");
    expect(sent).toEqual([]);
    const line = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(line).toContain("registry dump skipped");
    expect(line).toContain("PRESERVATION_DUMP_SECRET_KEY");
    expect(line).not.toContain("test-dump-key-id");
    warn.mockRestore();
  });

  it("logs a failed upload by status and carries on with the other federation", async () => {
    await seedRegistry();
    await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", SECOND_TEST_FEDERATION_ID);
    const { fetchImpl } = stubFetch(403);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRegistryDump(FULL_ENV, { now: NOW, fetchImpl });
    expect(result.federations.map((f) => [f.slug, f.ok]).sort()).toEqual([
      ["neogranadina", false],
      ["second-tenant", false],
    ]);
    const lines = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toContain("registry dump failed");
    expect(lines).toContain("status=403");
    expect(lines).not.toContain("test-dump-secret-value");
    err.mockRestore();
  });
});

describe("index use", () => {
  const plan = async (sql: string, binds: unknown[]) =>
    (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results
      .map((r) => r.detail)
      .join(" | ");

  it("reads each page through an index with no temporary sort", async () => {
    const plans = {
      objects: await plan(DUMP_SQL.objects.first, ["f", 500]),
      objectsNext: await plan(DUMP_SQL.objects.next, ["f", "", 500]),
      versions: await plan(DUMP_SQL.versions.first, ["f", 500]),
      versionsNext: await plan(DUMP_SQL.versions.next, ["f", "", 0, 500]),
      copies: await plan(DUMP_SQL.copies.first, ["f", 500]),
      copiesNext: await plan(DUMP_SQL.copies.next, ["f", "", "", "", "", 500]),
      events: await plan(DUMP_SQL.events.first, ["f", 500]),
      eventsNext: await plan(DUMP_SQL.events.next, ["f", 0, "", 500]),
      federations: await plan(DUMP_SQL.federations.first, [500]),
      federationsNext: await plan(DUMP_SQL.federations.next, ["", 500]),
    };
    for (const [name, p] of Object.entries(plans)) expect(p, name).not.toContain("TEMP B-TREE");
    for (const k of ["objects", "objectsNext"]) expect(plans[k as "objects"], k).toContain("preservation_objects_federation_id_idx");
    for (const k of ["events", "eventsNext"]) expect(plans[k as "events"], k).toContain("preservation_events_federation_order_idx");
    for (const k of ["versions", "versionsNext"]) {
      expect(plans[k as "versions"], k).toMatch(/preservation_versions|autoindex/);
      expect(plans[k as "versions"], k).not.toContain("SCAN preservation_versions");
    }
    for (const k of ["copies", "copiesNext"]) expect(plans[k as "copies"], k).toContain("preservation_copies_location_idx");
  });
});

describe("the query budget and federation paging", () => {
  async function seedSecondFederation(objects: number) {
    await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", SECOND_TEST_FEDERATION_ID);
    for (let i = 0; i < objects; i++) {
      await insertObject(`so-${i}`, SECOND_TEST_FEDERATION_ID, SECOND_TEST_TENANT_ID, `co-second-${i}`);
    }
  }

  it("names a budget under D1's per-invocation limit", () => {
    expect(MAX_QUERIES_PER_FEDERATION).toBe(800);
  });

  it("stops the federation that passes the budget, logs it, and dumps the others", async () => {
    await seedRegistry();
    await seedSecondFederation(23);
    const { sent, fetchImpl } = stubFetch();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // pageSize 1: the first federation (3 objects, 4 versions, 4 copies, 5
    // events) takes 4 + 5 + 5 + 6 = 20 queries, which fit in the budget of
    // 24; the second, with 23 objects and no versions, copies or events,
    // takes 24 + 1 + 1 + 1 = 27, which do not.
    const result = await runRegistryDump(FULL_ENV, { now: NOW, fetchImpl, pageSize: 1, queryBudget: 24 });
    const bySlug = Object.fromEntries(result.federations.map((f) => [f.slug, f.ok]));
    expect(bySlug["second-tenant"]).toBe(false);
    expect(bySlug["neogranadina"]).toBe(true);
    expect(sent.every((s) => s.url.includes("/neogranadina/"))).toBe(true);
    const lines = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toContain("registry dump stopped: federation=second-tenant");
    expect(lines).toContain("query budget");
    err.mockRestore();
  });

  it("names an invocation budget of 900, above the per-federation one", () => {
    expect(MAX_QUERIES_PER_INVOCATION).toBe(900);
    expect(MAX_QUERIES_PER_INVOCATION).toBeGreaterThan(MAX_QUERIES_PER_FEDERATION);
  });

  it("stops the run when the invocation budget is spent: earlier federations dump, the rest are skipped, nothing throws", async () => {
    await run("UPDATE federations SET preservation_enabled = 1");
    const ids = (await env.DB.prepare("SELECT id FROM federations ORDER BY id").all<{ id: string }>()).results;
    expect(ids.length).toBe(5);
    for (const { id } of ids) {
      const { tenant_id } = (await env.DB.prepare("SELECT lead_tenant_id AS tenant_id FROM federations WHERE id = ?").bind(id).first<{ tenant_id: string }>())!;
      await insertObject(`obj-${id}`, id, tenant_id, "co-test-obj");
    }
    const { sent, fetchImpl } = stubFetch();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // pageSize 1: discovery takes 6 queries and each one-object federation 5,
    // so a budget of 17 covers two federations and the third runs out.
    const result = await runRegistryDump(FULL_ENV, { now: NOW, fetchImpl, pageSize: 1, invocationBudget: 17 });
    expect(result.status).toBe("done");
    expect(result.federations.filter((f) => f.ok).length).toBe(2);
    expect(sent.length).toBe(4);
    expect(result.status === "done" && result.undumped).toBe(3);
    const lines = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toContain("registry dump stopped: invocation query budget of 17 spent, 3 federations left undumped");
    err.mockRestore();
  });

  it("checks the invocation budget before each discovery query too", async () => {
    await run("UPDATE federations SET preservation_enabled = 1");
    let prepared = 0;
    const counting = {
      ...FULL_ENV,
      DB: new Proxy(env.DB, {
        get(target, prop) {
          const v = (target as any)[prop];
          if (prop !== "prepare") return typeof v === "function" ? v.bind(target) : v;
          return (sql: string) => { prepared++; return target.prepare(sql); };
        },
      }),
    };
    const { sent, fetchImpl } = stubFetch();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRegistryDump(counting, { now: NOW, fetchImpl, pageSize: 1, invocationBudget: 2 });
    expect(prepared).toBe(2);
    expect(sent).toEqual([]);
    expect(result.status).toBe("done");
    expect(result.federations).toEqual([]);
    expect(result.status === "done" && result.undumped).toBeNull();
    expect(result.status === "done" && result.discoveryIncomplete).toBe(true);
    expect(err.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
      "registry dump stopped: invocation query budget of 2 spent, discovery stopped before every federation was found",
    );
    err.mockRestore();
  });

  it("finds every enabled federation when discovery takes one per page", async () => {
    await seedRegistry();
    await seedSecondFederation(1);
    await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
    const { fetchImpl } = stubFetch();
    const result = await runRegistryDump(FULL_ENV, { now: NOW, fetchImpl, pageSize: 1 });
    expect(result.federations.map((f) => f.slug).sort()).toEqual(["neogranadina", "second-tenant"]);
    expect(result.federations.every((f) => f.ok)).toBe(true);
  });
});

describe("the Worker's scheduled handler", () => {
  it("returns normally on the dump cron with no secret set, and logs the skip", async () => {
    await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
    const worker = (await import("../../workers/app")).default;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await worker.scheduled!(
      { cron: DUMP_CRON, scheduledTime: NOW, type: "scheduled", noRetry() {} } as any,
      { ...env, PRESERVATION_DUMP_KEY_ID: undefined, PRESERVATION_DUMP_SECRET_KEY: undefined } as any,
      createExecutionContext(),
    );
    expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("registry dump skipped");
    warn.mockRestore();
  });

  it("logs a dump that throws by its error name and returns normally", async () => {
    const worker = (await import("../../workers/app")).default;
    const failing = { ...env, DB: { prepare: () => { throw new TypeError("secret SQL text"); } } };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.scheduled!(
      { cron: DUMP_CRON, scheduledTime: NOW, type: "scheduled", noRetry() {} } as any,
      failing as any,
      createExecutionContext(),
    );
    const lines = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toContain("registry dump failed: TypeError");
    expect(lines).not.toContain("secret SQL text");
    err.mockRestore();
  });

  it("runs on each cron only that cron's jobs, whether the dump failed, was skipped or ran", async () => {
    const worker = (await import("../../workers/app")).default;
    // Every console line one tick writes, at any level.
    async function logsOf(cron: string, e: unknown): Promise<string> {
      const lines: string[] = [];
      const spies = (["log", "warn", "error"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); }),
      );
      await worker.scheduled!(
        { cron, scheduledTime: NOW, type: "scheduled", noRetry() {} } as any,
        e as any,
        createExecutionContext(),
      );
      for (const s of spies) s.mockRestore();
      return lines.join("\n");
    }
    const JOBS = ["duplicate recheck:", "pipeline sweep:", "review run sweep:", "notification sweep", "registry dump"];
    const only = (logged: string, ran: string[]) => {
      for (const job of JOBS) {
        if (ran.includes(job)) expect(logged, job).toContain(job);
        else expect(logged, job).not.toContain(job);
      }
    };
    await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
    const failing = { ...env, DB: { prepare: () => { throw new TypeError("x"); } } };
    // The dump tick, failed and skipped: the dump's own line, no other job.
    const failed = await logsOf(DUMP_CRON, failing);
    expect(failed).toContain("registry dump failed: TypeError");
    only(failed, ["registry dump"]);
    const skipped = await logsOf(DUMP_CRON, { ...env, PRESERVATION_DUMP_KEY_ID: undefined });
    expect(skipped).toContain("registry dump skipped");
    only(skipped, ["registry dump"]);
    // The five-minute tick: the recheck alone.
    only(await logsOf(DUPLICATE_RECHECK_CRON, env), ["duplicate recheck:"]);
    // The fifteen-minute tick: the sweeps, not the recheck and not the dump.
    const sweeps = await logsOf(SWEEP_CRON, env);
    expect(sweeps).toContain("pipeline sweep:");
    expect(sweeps).toContain("review run sweep:");
    expect(sweeps).not.toContain("duplicate recheck:");
    expect(sweeps).not.toContain("registry dump");
    // An unknown cron runs nothing.
    only(await logsOf("1 2 3 4 5", env), []);
  });
});

// @version v0.11.1
