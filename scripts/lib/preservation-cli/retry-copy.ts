/**
 * Scripts — asking for another try at the second copy of an object's version
 *
 * This module runs `fisqua preservation retry-copy plan|apply`. Intake
 * (`app/lib/preservation/intake.server.ts`) retries a failed second copy
 * by itself, as copy-only runs of the version the object's Dropbox copy
 * at the federation's current destination needs next, up to its attempt
 * limit;
 * past that limit a person asks for more with this command. It records
 * one request in `preservation_copy_retry_requests` (migration 0142) for
 * that version, which starts its attempts again: the next scheduled tick
 * past the first gap starts a copy-only run. The command starts no run
 * itself and reads no
 * object. `scripts/fisqua.ts` is a thin shell around
 * `runPreservationRetryCopy`; the reads, the writes, the clock and the
 * bookmark are injected, so the tests run it over an in-memory SQLite
 * database (`tests/import/preservation-retry-copy.test.ts`).
 *
 *   `preservation retry-copy plan|apply --target staging|production
 *    --federation <slug> --object <ocfl id> --actor-email <email>
 *    [--confirm-production]`
 *
 * Who acts: as in registration (`./register.ts`, `resolveActor`), a
 * platform admin, an admin of the federation's lead workspace, or a
 * steward of the federation; the request records that user's id.
 *
 * The version asked for is the one the object's Dropbox copy at the
 * federation's current destination needs next: one after the highest
 * that a present Dropbox copy at `<root>/<object id>/`, in the
 * federation's Dropbox root namespace, verified, or v1. A copy at another
 * root, or at the same path in another namespace, does not count, so
 * after the destination changes the request asks for v1 there, as the
 * scheduler does.
 *
 * The copy attempts reported are those at that destination, as intake
 * counts them (the destination a copy-only run's expectation records).
 *
 * The object is refused when it is not registered in the federation, is
 * withdrawn, when the federation has no Dropbox second copy, when its
 * Dropbox copy at that destination is retired (intake does not copy to a
 * retired copy again) or already verified its head, or when the
 * version it needs next was reported by no intake full run (done, or
 * with a failed or waiting second copy; an object or version registered
 * by the command line has no spec to copy from).
 * `plan` reports the object, its head, the version the Dropbox copy needs
 * next, its present copies and the copy-only attempts of that version
 * since its full run's report or the version's last request, and writes
 * the report
 * (`.import/preservation-retry-copy_<target>_<stamp>-<suffix>.json` and
 * `.md`); it writes no SQL file and nothing to D1. `apply`, with nothing
 * refused, creates the SQL file: one guard per row the plan read (the
 * federation, the acting user and their standing, the object and its
 * copies, `readSetGuard`), then the request's insert. It prints the
 * database's bookmark (an apply to production stops without one), checks
 * the file on disk against the SQL planned, applies it as one unit, and
 * reads the request back: "verified" when it is there, "not verified"
 * and exit code 1 otherwise. An apply to production needs
 * `--confirm-production`, checked before anything is read.
 *
 * @version v0.11.1
 */

import {
  applyCheckedSqlFile,
  assertProductionConfirmed,
  exitCodeOfOutcome,
  runNameOf,
  type Outcome,
  type RunProviders,
  type Target,
} from "../cli/run-file";
import { escapeSql } from "../sql";
import { PreservationStop, ReadSet, readSetGuard, recording, resolveActor, registryId, type Federation, type Refusal } from "./register";

const stop = (message: string) => new PreservationStop(message);

export interface RetryCopyArgs {
  command: "plan" | "apply";
  target: Target;
  federation: string;
  object: string;
  actorEmail: string;
  confirmProduction: boolean;
}

const USAGE =
  "Usage: fisqua preservation retry-copy plan|apply --target staging|production --federation <slug> --object <ocfl id> " +
  "--actor-email <email> [--confirm-production]";

export function parseRetryCopyArgs(argv: string[]): RetryCopyArgs {
  const [noun, verb, command, ...rest] = argv;
  if (noun !== "preservation" || verb !== "retry-copy") throw stop(USAGE);
  if (command !== "plan" && command !== "apply") throw stop(`preservation retry-copy takes plan or apply\n${USAGE}`);
  let target: string | null = null;
  let federation = "";
  let object = "";
  let actorEmail = "";
  let confirmProduction = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) throw stop(`${a} needs a value`);
      return v;
    };
    if (a === "--confirm-production") confirmProduction = true;
    else if (a === "--target") target = value();
    else if (a === "--federation") federation = value();
    else if (a === "--object") object = value();
    else if (a === "--actor-email") actorEmail = value();
    else throw stop(`Unknown argument: ${a}\n${USAGE}`);
  }
  if (target !== "staging" && target !== "production") throw stop("--target is staging or production");
  if (!federation) throw stop("--federation <slug> is required");
  if (!object) throw stop("--object <ocfl id> is required");
  if (!actorEmail) throw stop("--actor-email is required");
  return { command, target, federation, object, actorEmail, confirmProduction };
}

export interface RetryCopyReport {
  run: string;
  target: Target;
  federation: string;
  actor: { email: string; basis: string } | null;
  object: { ocflId: string; id: string | null; state: string | null; head: number | null; version: number | null; copies: number; attempts: number } | null;
  refusals: Refusal[];
  outcome: Outcome;
  bookmark: string | null;
  applied: boolean;
  statements: number;
  problems: string[];
}

export interface RetryCopyProviders extends RunProviders {
  /** The target database's current bookmark, or null when it cannot be read. */
  bookmark?: () => Promise<string | null> | string | null;
}

export function exitCodeOf(report: RetryCopyReport): number {
  return exitCodeOfOutcome(report.outcome);
}

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

function markdownOf(r: RetryCopyReport): string {
  const o = r.object;
  const lines = [
    `# Preservation retry-copy ${r.run}`,
    "",
    `- Target: ${r.target}`,
    `- Federation: ${r.federation}`,
    `- Actor: ${r.actor ? `${r.actor.email} (${r.actor.basis})` : "none"}`,
    `- Object: ${o ? `${o.ocflId}, ${o.state ?? "not registered"}${o.head === null ? "" : `, head v${o.head}`}, ${o.copies} present copies, ${o.attempts} copy attempts of the head since the last report or request` : "none"}`,
    `- Outcome: ${r.outcome}`,
  ];
  if (r.bookmark) lines.push(`- Bookmark before the apply: ${r.bookmark}`);
  for (const f of r.refusals) lines.push(`- Refused ${f.ref}: ${f.reason}`);
  for (const p of r.problems) lines.push(`- Problem: ${p}`);
  return lines.join("\n") + "\n";
}

/** Plans the request and, with `apply` and nothing refused, writes and reads it back (module header). */
export async function runPreservationRetryCopy(
  args: RetryCopyArgs,
  providers: RetryCopyProviders,
  log: (line: string) => void,
): Promise<RetryCopyReport> {
  const apply = args.command === "apply";
  assertProductionConfirmed({ apply, target: args.target, confirmProduction: args.confirmProduction, tenant: "", actorEmail: "" }, stop);
  const now = providers.now();
  const { stamp, name } = runNameOf("preservation-retry-copy", args.target, providers, now);

  const set = new ReadSet();
  const read = recording(providers.rows, set);
  const fed = (await read("federations")(
    "SELECT id, slug, lead_tenant_id, preservation_enabled, preservation_bucket, preservation_second_copy_type, " +
      "preservation_second_copy_root, preservation_second_copy_root_namespace FROM federations " +
      `WHERE slug = ${escapeSql(args.federation)}`,
  ))[0];
  if (!fed) throw stop(`No federation has the slug ${args.federation}`);
  const federation: Federation = {
    id: String(fed.id), slug: String(fed.slug), leadTenantId: str(fed.lead_tenant_id),
    enabled: Number(fed.preservation_enabled) === 1, bucket: str(fed.preservation_bucket),
  };
  const actor = await resolveActor(read, args.actorEmail, federation, "retry second copies in");
  const fid = escapeSql(federation.id);
  const objectRow = (await read("preservation_objects")(
    "SELECT id, federation_id, tenant_id, ocfl_id, head_version, state FROM preservation_objects " +
      `WHERE federation_id = ${fid} AND ocfl_id = ${escapeSql(args.object)}`,
  ))[0];
  const refusals: Refusal[] = [];
  const report: RetryCopyReport = {
    run: stamp, target: args.target, federation: federation.slug, actor: { email: actor.email, basis: actor.basis },
    object: null, refusals, outcome: "dry run", bookmark: null, applied: false, statements: 0, problems: [],
  };
  let requestId: string | null = null;
  if (!objectRow) {
    refusals.push({ ref: args.object, reason: `the object ${args.object} is not registered in ${federation.slug}` });
  } else {
    const objectId = String(objectRow.id);
    const head = Number(objectRow.head_version);
    const copies = await read("preservation_copies")(
      "SELECT id, object_id, location_type, locator, root_namespace, role, state, head_version_seen FROM preservation_copies " +
        `WHERE object_id = ${escapeSql(objectId)}`,
    );
    const present = copies.filter((c) => c.state === "present");
    // The Dropbox copy at the federation's current destination advances one version at a time: the version it needs
    // next. A copy at another root, or at the same path in another namespace, does not count.
    const root = fed.preservation_second_copy_type === "dropbox" ? str(fed.preservation_second_copy_root) : null;
    const namespace = str(fed.preservation_second_copy_root_namespace);
    const locator = `${root}/${args.object}/`;
    const atDestination = (c: Record<string, unknown>) =>
      c.location_type === "dropbox" && c.locator === locator && str(c.root_namespace) === namespace;
    const seen = present.filter(atDestination).map((c) => Number(c.head_version_seen ?? 0));
    // A copy retired there was deliberately given up: intake does not copy to it again, and neither does a request.
    const retired = copies.some((c) => c.state === "retired" && atDestination(c));
    const target = (seen.length === 0 ? 0 : Math.max(...seen)) + 1;
    // Intake rows are counted, not guarded: a run that reports in between does not change what the request asks.
    const runs = await providers.rows(
      "SELECT copy_only, status, reported_at, created_at, json_extract(expect, '$.second_copy_path') AS path, " +
        "json_extract(expect, '$.second_copy_root_namespace') AS namespace FROM preservation_intake_runs " +
        `WHERE federation_id = ${fid} AND ocfl_id = ${escapeSql(args.object)} AND version = ${target}`,
    );
    const requests = await providers.rows(
      `SELECT requested_at FROM preservation_copy_retry_requests WHERE object_id = ${escapeSql(objectId)} AND version = ${target}`,
    );
    // The full run that reported the version: its second copy done (at an earlier destination), failed or waiting.
    const failed = runs.filter((r) => Number(r.copy_only) === 0 &&
      (r.status === "done" || r.status === "second_copy_failed" || r.status === "second_copy_waiting"));
    const since = Math.max(
      0,
      ...failed.map((r) => Number(r.reported_at ?? r.created_at)),
      ...requests.map((r) => Number(r.requested_at)),
    );
    // Attempts are counted per destination, as intake counts them.
    const attempts = runs.filter((r) => Number(r.copy_only) === 1 && Number(r.created_at) >= since &&
      r.path === locator && str(r.namespace) === namespace).length;
    report.object = { ocflId: args.object, id: objectId, state: str(objectRow.state), head, version: target, copies: present.length, attempts };
    if (objectRow.state !== "active") refusals.push({ ref: args.object, reason: `the object ${args.object} is ${String(objectRow.state)}` });
    else if (root === null || root === "") {
      refusals.push({ ref: args.object, reason: `the federation ${federation.slug} has no Dropbox second copy to copy ${args.object} to` });
    } else if (retired) {
      refusals.push({ ref: args.object, reason: `the Dropbox copy of ${args.object} at the federation's Dropbox destination is retired; intake does not copy to it again` });
    } else if (target > head) {
      refusals.push({ ref: args.object, reason: `the object ${args.object} already has a present Dropbox copy of its head, v${head}, at the federation's Dropbox destination` });
    } else if (failed.length === 0) {
      refusals.push({ ref: args.object, reason: `v${target} of ${args.object}, the version its Dropbox copy needs next, was reported by no intake full run, so there is no intake run to copy it from` });
    } else {
      requestId = registryId("retry-copy", objectId, target, now);
    }
  }

  log(`Preservation retry-copy of ${args.object} in ${federation.slug} on ${args.target}${apply ? "" : " (dry run)"}`);
  if (report.object) log(`  head v${report.object.head}, next Dropbox version v${report.object.version}; ${report.object.copies} present copies; ${report.object.attempts} copy attempts since the last report or request`);
  for (const f of refusals) log(`  refused ${f.ref}: ${f.reason}`);
  const finish = () => {
    providers.writeFile(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    providers.writeFile(`${name}.md`, markdownOf(report));
    log(`Report: ${name}.json, ${name}.md`);
    return report;
  };
  if (refusals.length > 0) {
    report.outcome = "refused";
    return finish();
  }
  if (!apply) return finish();

  const o = report.object!;
  const statements = [
    ...set.entries().map(readSetGuard),
    "INSERT INTO preservation_copy_retry_requests (id, federation_id, tenant_id, object_id, version, actor, requested_at) VALUES " +
      `(${escapeSql(requestId)}, ${escapeSql(federation.id)}, ${escapeSql(String(objectRow!.tenant_id))}, ${escapeSql(o.id)}, ${o.version}, ` +
      `${escapeSql(actor.id)}, ${now});`,
  ];
  report.statements = statements.length;
  report.outcome = "stopped during the write";
  const sqlFile = `${name}.sql`;
  const sqlText = statements.join("\n") + "\n";
  providers.createFile(sqlFile, sqlText);
  log(`SQL: ${sqlFile}`);
  const bookmark = providers.bookmark ? await providers.bookmark() : null;
  if (bookmark === null && args.target === "production") {
    finish();
    throw stop("The production database's bookmark could not be read; nothing was applied");
  }
  report.bookmark = bookmark;
  if (bookmark) log(`\nBookmark before the apply: ${bookmark}`);
  finish();
  await applyCheckedSqlFile(providers, sqlFile, sqlText, statements, log, stop);
  report.applied = true;
  const back = await providers.rows(
    `SELECT id, object_id, version, actor, requested_at FROM preservation_copy_retry_requests WHERE id = ${escapeSql(requestId)}`,
  );
  const ok = back.length === 1 && String(back[0].object_id) === o.id && Number(back[0].version) === o.version && String(back[0].actor) === actor.id;
  if (!ok) report.problems.push(`the request ${requestId} does not read back as written`);
  report.outcome = ok ? "verified" : "not verified";
  log(ok ? "Verified: the request reads back." : report.problems.join("\n"));
  return finish();
}

// @version v0.11.1
