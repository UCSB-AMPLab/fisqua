/**
 * Preservation — the Scheduled Registry Dump
 *
 * This module deals with the off-site copy of the preservation registry.
 * Once a day the Worker reads, for each federation with
 * `preservation_enabled`, its OCFL objects, their versions, their copies
 * and the event ledger, builds one JSON document from them and writes it
 * to an S3-compatible bucket that
 * lies outside the storage the registry describes and outside Object
 * Lock, so old dumps can be rotated. Rotation is a lifecycle rule on the
 * bucket and is not done here.
 *
 * The document is `{ federation, generatedAt, counts, objects, versions,
 * copies, events }`, read from `preservation_objects`,
 * `preservation_versions`, `preservation_copies` and
 * `preservation_events`. Each row is the stored row with its column
 * names, so `detail` stays the JSON text it is in D1. Objects are in id
 * order, versions in object id and number order, copies in id order and
 * events in `occurred_at` order, ties broken by id. These four tables are
 * what the registry needs to be rebuilt if D1 is lost. The intake tables
 * (`preservation_intake_runs`, `preservation_volume_holders`,
 * `preservation_copy_retry_requests`) are not dumped: they hold the state
 * of runs in flight (claims, idempotency keys, stored responses) and
 * pending operator requests, which refer to pipeline rows outside the
 * registry and are not part of what the registry records about preserved
 * material. The tables of the earlier bag layout are no longer read.
 * Versions and copies carry no federation of their own, so each is read
 * in pages of its own, restricted to the federation's object ids by a subquery. Reads, federation discovery
 * included, are keyset pages (`DEFAULT_PAGE_SIZE` rows, the last id or
 * time as the cursor), never one unbounded SELECT; the publish export's
 * link files read the same way. Each page's query has an index that
 * matches its ORDER BY (all in migration 0141). The federation's
 * object ids are rebuilt for each page of versions and copies, so a dump
 * reads about N × P object-index rows (N objects, P pages); past tens of
 * thousands of objects per federation, versions and copies should be paged
 * by a cursor per object.
 * Every federation's dump counts its D1 queries and is stopped, logged and
 * left out when it would pass `MAX_QUERIES_PER_FEDERATION`; the next
 * federation still goes. One counter also runs across the invocation,
 * discovery included, capped at `MAX_QUERIES_PER_INVOCATION`: when it is
 * spent the run stops, logs how many federations were left undumped, and
 * returns normally.
 *
 * Each document is written twice, to
 * `registry-dumps/<federation-slug>/<YYYY-MM-DD>.json` (UTC date) and to
 * `registry-dumps/<federation-slug>/latest.json`, with the SHA-256 of the
 * body in the object's `x-amz-meta-sha256` metadata. Requests are signed
 * with `aws4fetch`, as the pipeline's object stores are, in region `auto`
 * or, for a Backblaze B2 endpoint, the region its host names.
 *
 * The endpoint and bucket are plain settings (`PRESERVATION_DUMP_ENDPOINT`,
 * `PRESERVATION_DUMP_BUCKET`); the key id and key are secrets
 * (`PRESERVATION_DUMP_KEY_ID`, `PRESERVATION_DUMP_SECRET_KEY`). With any of
 * the four unset, the dump is skipped and the log line names the missing
 * settings, never a value. A federation whose upload fails is logged by
 * its slug and HTTP status or error name, never by message, and the other
 * federations still go. `DUMP_CRON` is the daily cron string; the Worker
 * runs `runRegistryDump` on it.
 *
 * @version v0.11.1
 */

import { AwsClient } from "aws4fetch";
import { resolveB2Region } from "../import/staging.server";

export const DUMP_CRON = "0 5 * * *";
export const DEFAULT_PAGE_SIZE = 500;

/** The settings this module reads; `DB` is the only one always present. */
export interface DumpEnv {
  DB: D1Database;
  PRESERVATION_DUMP_ENDPOINT?: string;
  PRESERVATION_DUMP_BUCKET?: string;
  PRESERVATION_DUMP_KEY_ID?: string; // secret
  PRESERVATION_DUMP_SECRET_KEY?: string; // secret
}

type Row = Record<string, unknown>;

export interface RegistryDump {
  federation: string;
  generatedAt: string;
  counts: { objects: number; versions: number; copies: number; events: number };
  objects: Row[];
  versions: Row[];
  copies: Row[];
  events: Row[];
}

export interface FederationDumpResult {
  slug: string;
  ok: boolean;
  sha256?: string;
  counts?: RegistryDump["counts"];
}

export type RegistryDumpResult =
  | { status: "skipped"; missing: string[]; federations: [] }
  | {
      status: "done";
      federations: FederationDumpResult[];
      /** Federations left undumped; null when discovery stopped and the number is not known. */
      undumped: number | null;
      /** True when the invocation budget ran out before every federation was found. */
      discoveryIncomplete?: true;
    };

const SETTINGS = [
  "PRESERVATION_DUMP_ENDPOINT",
  "PRESERVATION_DUMP_BUCKET",
  "PRESERVATION_DUMP_KEY_ID",
  "PRESERVATION_DUMP_SECRET_KEY",
] as const;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * The most D1 queries one federation's dump may send. D1 caps the queries
 * one Worker invocation may send at 1,000 on the Workers Paid plan (50 on
 * Free; Cloudflare's D1 limits page, checked 27 November 2026), and every
 * federation's dump runs in the same invocation, so a federation that
 * would pass this many is stopped and left for an operator to look at.
 */
export const MAX_QUERIES_PER_FEDERATION = 800;

/**
 * The most D1 queries the whole run may send: federation discovery and
 * every federation's dump share one counter, held under D1's 1,000 per
 * invocation so the rest of the scheduled handler's queries are not
 * starved. When it is spent the run stops, and the federations not yet
 * dumped wait for the next day's run.
 */
export const MAX_QUERIES_PER_INVOCATION = 900;

/**
 * The page queries, each ordered by an index of migration 0141. Versions
 * and copies carry no federation, so each is read, restricted to the
 * federation's objects by a subquery, in pages of its own: versions
 * ordered by (`object_id`, `number`), their primary key, and copies by
 * (`object_id`, `location_type`, `locator`, the Dropbox namespace with
 * none as the empty string), their unique location index (migration
 * 0146), so two copies at one path in two namespaces are two keys.
 * One object with many versions therefore cannot make a single result too
 * large. Every paged read has a `first` query with no cursor, so no value
 * is assumed to be the lowest (an event may be dated before 1970), and a `next` query that
 * continues after the last row read. Binds: `federations` first (limit),
 * next (after id, limit); `objects` and `events` first (federation id,
 * limit), next for `objects` (federation id, after id, limit) and for
 * `events` (federation id, after `occurred_at`, after id, limit); `versions`
 * next (federation id, after object id, after number, limit) and `copies`
 * next (federation id, after object id, after location type, after
 * locator, after namespace, limit).
 */
export const DUMP_SQL = {
  federations: {
    first: "SELECT id, slug FROM federations WHERE preservation_enabled = 1 ORDER BY id LIMIT ?",
    next: "SELECT id, slug FROM federations WHERE preservation_enabled = 1 AND id > ? ORDER BY id LIMIT ?",
  },
  objects: {
    first: "SELECT * FROM preservation_objects WHERE federation_id = ? ORDER BY id LIMIT ?",
    next: "SELECT * FROM preservation_objects WHERE federation_id = ? AND id > ? ORDER BY id LIMIT ?",
  },
  versions: {
    first:
      "SELECT * FROM preservation_versions WHERE object_id IN (SELECT id FROM preservation_objects WHERE federation_id = ?) " +
      "ORDER BY object_id, number LIMIT ?",
    next:
      "SELECT * FROM preservation_versions WHERE object_id IN (SELECT id FROM preservation_objects WHERE federation_id = ?) " +
      "AND (object_id, number) > (?, ?) ORDER BY object_id, number LIMIT ?",
  },
  copies: {
    first:
      "SELECT * FROM preservation_copies WHERE object_id IN (SELECT id FROM preservation_objects WHERE federation_id = ?) " +
      "ORDER BY object_id, location_type, locator, COALESCE(root_namespace, '') LIMIT ?",
    next:
      "SELECT * FROM preservation_copies WHERE object_id IN (SELECT id FROM preservation_objects WHERE federation_id = ?) " +
      "AND (object_id, location_type, locator, COALESCE(root_namespace, '')) > (?, ?, ?, ?) " +
      "ORDER BY object_id, location_type, locator, COALESCE(root_namespace, '') LIMIT ?",
  },
  events: {
    first: "SELECT * FROM preservation_events WHERE federation_id = ? ORDER BY occurred_at, id LIMIT ?",
    next:
      "SELECT * FROM preservation_events WHERE federation_id = ? AND (occurred_at, id) > (?, ?) " +
      "ORDER BY occurred_at, id LIMIT ?",
  },
} as const;

class QueryBudgetError extends Error {
  constructor(readonly limit: number) {
    super("registry dump passed its query budget");
    this.name = "QueryBudgetError";
  }
}

class InvocationBudgetError extends Error {
  constructor(readonly limit: number) {
    super("registry dump spent the invocation's query budget");
    this.name = "InvocationBudgetError";
  }
}

/** The one counter of a run, shared by discovery and every federation. */
class RunBudget {
  used = 0;
  constructor(readonly limit: number) {}
}

/**
 * Counts the queries of one federation's dump. It refuses the query past
 * the federation's limit, and the query past the run's.
 */
class Budget {
  used = 0;
  constructor(
    readonly limit: number,
    readonly run: RunBudget,
  ) {}
  async all<T>(stmt: D1PreparedStatement): Promise<T[]> {
    if (this.run.used >= this.run.limit) throw new InvocationBudgetError(this.run.limit);
    if (this.used >= this.limit) throw new QueryBudgetError(this.limit);
    this.used++;
    this.run.used++;
    return (await stmt.all<T>()).results;
  }
}

/** One federation's registry as a document, read in pages. */
export async function buildRegistryDump(
  db: D1Database,
  federation: { id: string; slug: string },
  now: number,
  options: { pageSize?: number; queryBudget?: number; run?: RunBudget } = {},
): Promise<RegistryDump> {
  const n = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const budget = new Budget(
    options.queryBudget ?? MAX_QUERIES_PER_FEDERATION,
    options.run ?? new RunBudget(MAX_QUERIES_PER_INVOCATION),
  );

  const keyset = async (
    sql: { first: string; next: string },
    cursorOf: (r: Row) => unknown[],
  ) => {
    const all: Row[] = [];
    let cursor: unknown[] | null = null;
    for (;;) {
      const stmt: D1PreparedStatement =
        cursor === null
          ? db.prepare(sql.first).bind(federation.id, n)
          : db.prepare(sql.next).bind(federation.id, ...cursor, n);
      const page = await budget.all<Row>(stmt);
      all.push(...page);
      if (page.length < n) return all;
      cursor = cursorOf(page[page.length - 1]);
    }
  };

  const objects = await keyset(DUMP_SQL.objects, (r) => [r.id]);
  const versions = await keyset(DUMP_SQL.versions, (r) => [r.object_id, r.number]);
  const copies = await keyset(DUMP_SQL.copies, (r) => [r.object_id, r.location_type, r.locator, r.root_namespace ?? ""]);
  // Copies are paged by their unique location (the Dropbox namespace a part of it) and listed by id.
  copies.sort((a, b) => (a.id as string < (b.id as string) ? -1 : a.id === b.id ? 0 : 1));
  const events = await keyset(DUMP_SQL.events, (r) => [r.occurred_at, r.id]);

  return {
    federation: federation.slug,
    generatedAt: new Date(now).toISOString(),
    counts: { objects: objects.length, versions: versions.length, copies: copies.length, events: events.length },
    objects,
    versions,
    copies,
    events,
  };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

class DumpUploadError extends Error {
  constructor(readonly status: number | null) {
    super("registry dump upload failed");
    this.name = "DumpUploadError";
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function regionFor(endpoint: string): string {
  return new URL(endpoint).host.endsWith(".backblazeb2.com") ? resolveB2Region({ endpoint }) : "auto";
}

async function put(
  client: AwsClient,
  fetchImpl: typeof fetch,
  url: string,
  body: string,
  sha256: string,
): Promise<void> {
  let res: Response;
  try {
    const signed = await client.sign(url, {
      method: "PUT",
      body,
      headers: { "content-type": "application/json", "x-amz-meta-sha256": sha256 },
    });
    res = await fetchImpl(signed);
  } catch {
    throw new DumpUploadError(null);
  }
  if (!res.ok) throw new DumpUploadError(res.status);
}

function failureLine(slug: string, err: unknown): string {
  const status = err instanceof DumpUploadError && err.status !== null ? ` status=${err.status}` : "";
  const name = err instanceof Error ? err.name : "error";
  return `registry dump failed: federation=${slug} ${name}${status}`;
}

/**
 * Dumps every federation with `preservation_enabled`. With no such
 * federation nothing is read from the settings and nothing is sent; with
 * one, an unset setting skips the whole dump.
 */
export async function runRegistryDump(
  env: DumpEnv,
  options: { now: number; fetchImpl?: typeof fetch; pageSize?: number; queryBudget?: number; invocationBudget?: number },
): Promise<RegistryDumpResult> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const run = new RunBudget(options.invocationBudget ?? MAX_QUERIES_PER_INVOCATION);
  const feds: { id: string; slug: string }[] = [];
  for (let after: string | null = null; ; ) {
    if (run.used >= run.limit) {
      console.error(
        `registry dump stopped: invocation query budget of ${run.limit} spent, ` +
          `discovery stopped before every federation was found`,
      );
      return { status: "done", federations: [], undumped: null, discoveryIncomplete: true };
    }
    run.used++;
    const stmt: D1PreparedStatement =
      after === null
        ? env.DB.prepare(DUMP_SQL.federations.first).bind(pageSize)
        : env.DB.prepare(DUMP_SQL.federations.next).bind(after, pageSize);
    const page: { id: string; slug: string }[] = (await stmt.all<{ id: string; slug: string }>()).results;
    feds.push(...page);
    if (page.length < pageSize) break;
    after = page[page.length - 1].id;
  }
  if (feds.length === 0) return { status: "done", federations: [], undumped: 0 };

  const missing = SETTINGS.filter((name) => !(env[name] ?? "").trim());
  if (missing.length > 0) {
    console.warn(`registry dump skipped: unset ${missing.join(", ")}`);
    return { status: "skipped", missing, federations: [] };
  }

  const endpoint = env.PRESERVATION_DUMP_ENDPOINT!.replace(/\/+$/, "");
  const bucket = env.PRESERVATION_DUMP_BUCKET!;
  const client = new AwsClient({
    accessKeyId: env.PRESERVATION_DUMP_KEY_ID!,
    secretAccessKey: env.PRESERVATION_DUMP_SECRET_KEY!,
    service: "s3",
    region: regionFor(endpoint),
  });
  const fetchImpl = options.fetchImpl ?? fetch;
  const date = new Date(options.now).toISOString().slice(0, 10);

  const out: FederationDumpResult[] = [];
  for (const [index, fed] of feds.entries()) {
    try {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(fed.slug)) throw new RangeError("federation slug is not a safe key part");
      const dump = await buildRegistryDump(env.DB, fed, options.now, { pageSize: options.pageSize, queryBudget: options.queryBudget, run });
      const body = JSON.stringify(dump);
      const sha256 = await sha256Hex(body);
      const base = `${endpoint}/${bucket}/registry-dumps/${fed.slug}`;
      await put(client, fetchImpl, `${base}/${date}.json`, body, sha256);
      await put(client, fetchImpl, `${base}/latest.json`, body, sha256);
      out.push({ slug: fed.slug, ok: true, sha256, counts: dump.counts });
      console.log(
        `registry dump: federation=${fed.slug} objects=${dump.counts.objects} versions=${dump.counts.versions} ` +
          `copies=${dump.counts.copies} events=${dump.counts.events}`,
      );
    } catch (err) {
      if (err instanceof InvocationBudgetError) {
        const left = feds.length - index;
        console.error(
          `registry dump stopped: invocation query budget of ${err.limit} spent, ` +
            `${left} federation${left === 1 ? "" : "s"} left undumped`,
        );
        return { status: "done", federations: out, undumped: left };
      }
      if (err instanceof QueryBudgetError) {
        console.error(`registry dump stopped: federation=${fed.slug} passed its query budget of ${err.limit}`);
        out.push({ slug: fed.slug, ok: false });
        continue;
      }
      console.error(failureLine(fed.slug, err));
      out.push({ slug: fed.slug, ok: false });
    }
  }
  return { status: "done", federations: out, undumped: 0 };
}

// @version v0.11.1
