/**
 * Tests — the scheduled registry dump
 *
 * This suite pins `app/lib/preservation/dump.server.ts` and the Worker's
 * scheduled call to it. A federation with `preservation_enabled` is read
 * into one JSON document (`federation`, `generatedAt`, `counts`, `units`,
 * `bags`, `copies`, `events`), the events in `occurred_at` order, whatever
 * the page size of the reads; a federation without the flag is not read.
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
 * Requests go through a stub `fetch`; no test makes a network call. Every
 * value here is a test value.
 *
 * @version v0.10.0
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

async function seedRegistry() {
  const F = DEFAULT_TEST_FEDERATION_ID;
  const T = DEFAULT_TEST_TENANT_ID;
  await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", F);
  for (const [id, code] of [["u-2", "co-test-t002"], ["u-1", "co-test-t001"]]) {
    await run(
      "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'tomo', 1, 1)",
      id, F, T, code,
    );
  }
  for (const [id, unit, ident] of [
    ["b-1", "u-1", "co-test-t001-captures"],
    ["b-2", "u-2", "co-test-t002-captures"],
    ["b-3", null, "co-test-fondo-notarial"],
  ]) {
    await run(
      "INSERT INTO preservation_bags (id, federation_id, unit_id, bag_identifier, stage, payload_layout, created_at, updated_at) VALUES (?, ?, ?, ?, 'captures', 'captures', 1, 1)",
      id, F, unit, ident,
    );
  }
  for (const [id, bag] of [["c-1", "b-1"], ["c-2", "b-1"], ["c-3", "b-2"], ["c-4", "b-3"]]) {
    await run(
      "INSERT INTO preservation_copies (id, bag_id, location_type, locator, role, created_at, updated_at) VALUES (?, ?, 'b2', ?, 'canonical', 1, 1)",
      id, bag, `test-preservation/${id}/`,
    );
  }
  // Inserted out of order: ids and times do not agree with each other.
  for (const [id, bag, at] of [
    ["e-a", "b-1", 500],
    ["e-b", "b-2", 100],
    ["e-c", "b-3", 300],
    ["e-d", "b-1", 300],
    ["e-e", "b-2", 200],
  ] as const) {
    await run(
      "INSERT INTO preservation_events (id, federation_id, bag_id, kind, origin, occurred_at, recorded_at) VALUES (?, ?, ?, 'registered', 'run', ?, 1000)",
      id, F, bag, at,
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
  it("dumps units, bags, copies and events with counts, events in occurred_at order", async () => {
    await seedRegistry();
    const dump = await buildRegistryDump(env.DB, { id: DEFAULT_TEST_FEDERATION_ID, slug: "neogranadina" }, NOW);
    expect(Object.keys(dump)).toEqual(["federation", "generatedAt", "counts", "units", "bags", "copies", "events"]);
    expect(dump.federation).toBe("neogranadina");
    expect(dump.generatedAt).toBe("2026-11-28T05:00:00.000Z");
    expect(dump.counts).toEqual({ units: 2, bags: 3, copies: 4, events: 5 });
    expect(dump.units.map((u: any) => u.id)).toEqual(["u-1", "u-2"]);
    expect(dump.bags.map((b: any) => b.id)).toEqual(["b-1", "b-2", "b-3"]);
    expect(dump.copies.map((c: any) => c.id)).toEqual(["c-1", "c-2", "c-3", "c-4"]);
    expect(dump.events.map((e: any) => e.id)).toEqual(["e-b", "e-e", "e-c", "e-d", "e-a"]);
  });

  it("includes an event dated before 1970, first, whatever the page size", async () => {
    await seedRegistry();
    await run(
      "INSERT INTO preservation_events (id, federation_id, bag_id, kind, origin, occurred_at, recorded_at) VALUES ('e-1960', ?, 'b-1', 'fixity-check', 'imported', ?, 1000)",
      DEFAULT_TEST_FEDERATION_ID, Date.UTC(1960, 5, 1),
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
    expect(dump.counts).toEqual({ units: 0, bags: 0, copies: 0, events: 0 });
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
    expect(body.counts).toEqual({ units: 2, bags: 3, copies: 4, events: 5 });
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
      units: await plan(DUMP_SQL.units.first, ["f", 500]),
      unitsNext: await plan(DUMP_SQL.units.next, ["f", "", 500]),
      bags: await plan(DUMP_SQL.bags.first, ["f", 500]),
      bagsNext: await plan(DUMP_SQL.bags.next, ["f", "", 500]),
      events: await plan(DUMP_SQL.events.first, ["f", 500]),
      eventsNext: await plan(DUMP_SQL.events.next, ["f", 0, "", 500]),
      copies: await plan(DUMP_SQL.copies, ['["b-1"]']),
      federations: await plan(DUMP_SQL.federations.first, [500]),
      federationsNext: await plan(DUMP_SQL.federations.next, ["", 500]),
    };
    for (const [name, p] of Object.entries(plans)) expect(p, name).not.toContain("TEMP B-TREE");
    for (const k of ["units", "unitsNext"]) expect(plans[k as "units"], k).toContain("preservation_units_federation_id_idx");
    for (const k of ["bags", "bagsNext"]) expect(plans[k as "bags"], k).toContain("preservation_bags_federation_id_idx");
    for (const k of ["events", "eventsNext"]) expect(plans[k as "events"], k).toContain("preservation_events_federation_order_idx");
    expect(plans.copies).toContain("preservation_copies_location_idx");
  });
});

describe("the query budget and federation paging", () => {
  async function seedSecondFederation(bags: number) {
    await run("UPDATE federations SET preservation_enabled = 1 WHERE id = ?", SECOND_TEST_FEDERATION_ID);
    for (let i = 0; i < bags; i++) {
      await run(
        "INSERT INTO preservation_bags (id, federation_id, bag_identifier, stage, payload_layout, created_at, updated_at) VALUES (?, ?, ?, 'captures', 'captures', 1, 1)",
        `sb-${i}`, SECOND_TEST_FEDERATION_ID, `co-second-${i}`,
      );
    }
  }

  it("names a budget under D1's per-invocation limit", () => {
    expect(MAX_QUERIES_PER_FEDERATION).toBe(800);
  });

  it("stops the federation that passes the budget, logs it, and dumps the others", async () => {
    await seedRegistry();
    await seedSecondFederation(12);
    const { sent, fetchImpl } = stubFetch();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // pageSize 1: the first federation (2 units, 3 bags, 5 events) takes 16
    // queries, which fit in the budget of 24; the second, with 12 bags and
    // one copy query per bag page, takes 27, which do not.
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
      await run(
        "INSERT INTO preservation_bags (id, federation_id, bag_identifier, stage, payload_layout, created_at, updated_at) VALUES (?, ?, 'co-test-bag', 'captures', 'captures', 1, 1)",
        `bag-${id}`, id,
      );
    }
    const { sent, fetchImpl } = stubFetch();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // pageSize 1: discovery takes 6 queries and each one-bag federation 5,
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
    await seedRegistry();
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
    await seedRegistry();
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

// @version v0.10.0
