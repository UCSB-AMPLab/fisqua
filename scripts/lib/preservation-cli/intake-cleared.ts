/**
 * Scripts — clearing a preservation run held for review
 *
 * This module runs `fisqua preservation intake-cleared plan|apply`. A
 * preservation run whose canonical copy failed part-way is recorded
 * `needs_review` (`app/lib/preservation/intake.server.ts`): a partial version
 * may sit in the object root its error names, in the preservation bucket, and
 * no run of the volume starts until a person has dealt with it and
 * records it cleared with this command. Clearing is the record only: the
 * command deletes nothing in any bucket. `scripts/fisqua.ts` is a thin
 * shell around `runPreservationIntakeCleared`; the reads, the writes, the
 * clock and the bookmark are injected, so the tests run it over an
 * in-memory SQLite database
 * (`tests/import/preservation-intake-cleared.test.ts`).
 *
 *   `preservation intake-cleared plan|apply --target staging|production
 *    --federation <slug> --volume <reference code> [--workspace <slug>]
 *    --actor-email <email> [--confirm-production]`
 *
 * Who acts: as in registration (`./register.ts`, `resolveActor`), a
 * platform admin, an admin of the federation's lead workspace, or a
 * steward of the federation; each run cleared records that user's id.
 *
 * `--volume` is the pipeline volume's reference code in a workspace of
 * the federation; when two workspaces hold that code, `--workspace` names
 * the one meant, and otherwise the volume is refused. A volume with no
 * run held for review and not cleared is refused. `plan` lists the runs
 * held, each with its object id, its version and the object root a partial
 * version may sit in, and writes the report (`.import/preservation-intake-cleared_
 * <target>_<stamp>-<suffix>.json` and `.md`); it writes no SQL file and
 * nothing to D1. `apply`, with nothing refused, creates the SQL file: one
 * guard per row the plan read (the federation, the acting user and their
 * standing, the volume and each run held, `readSetGuard`), then one
 * update per run, setting `cleared_at` and `cleared_by` where the run is
 * still held and not cleared. It prints the database's bookmark (an
 * apply to production stops without one), checks the file on disk
 * against the SQL planned, applies it as one unit, and reads the runs
 * back: "verified" when every one is cleared by the acting user at this
 * run's time, "not verified" and exit code 1 otherwise. An apply to
 * production needs `--confirm-production`, checked before anything is
 * read.
 *
 * @version v0.11.0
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
import { PreservationStop, ReadSet, readSetGuard, recording, resolveActor, type Federation, type Refusal } from "./register";

const stop = (message: string) => new PreservationStop(message);

export interface IntakeClearedArgs {
  command: "plan" | "apply";
  target: Target;
  federation: string;
  volume: string;
  workspace: string | null;
  actorEmail: string;
  confirmProduction: boolean;
}

const USAGE =
  "Usage: fisqua preservation intake-cleared plan|apply --target staging|production --federation <slug> --volume <reference code> " +
  "[--workspace <slug>] --actor-email <email> [--confirm-production]";

export function parseIntakeClearedArgs(argv: string[]): IntakeClearedArgs {
  const [noun, verb, command, ...rest] = argv;
  if (noun !== "preservation" || verb !== "intake-cleared") throw stop(USAGE);
  if (command !== "plan" && command !== "apply") throw stop(`preservation intake-cleared takes plan or apply\n${USAGE}`);
  let target: string | null = null;
  let federation = "";
  let volume = "";
  let workspace: string | null = null;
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
    else if (a === "--volume") volume = value();
    else if (a === "--workspace") workspace = value();
    else if (a === "--actor-email") actorEmail = value();
    else throw stop(`Unknown argument: ${a}\n${USAGE}`);
  }
  if (target !== "staging" && target !== "production") throw stop("--target is staging or production");
  if (!federation) throw stop("--federation <slug> is required");
  if (!volume) throw stop("--volume <reference code> is required");
  if (!actorEmail) throw stop("--actor-email is required");
  return { command, target, federation, volume, workspace, actorEmail, confirmProduction };
}

export interface IntakeClearedReport {
  run: string;
  target: Target;
  federation: string;
  volume: string;
  actor: { email: string; basis: string } | null;
  runs: Array<{ runId: string; object: string; version: number; root: string | null }>;
  refusals: Refusal[];
  outcome: Outcome;
  bookmark: string | null;
  applied: boolean;
  problems: string[];
}

export function exitCodeOf(report: IntakeClearedReport): number {
  return exitCodeOfOutcome(report.outcome);
}

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

function rootOf(error: unknown): string | null {
  try {
    const parsed = typeof error === "string" ? (JSON.parse(error) as Record<string, unknown>) : null;
    return typeof parsed?.object_root === "string" ? parsed.object_root : null;
  } catch {
    return null;
  }
}

function markdownOf(r: IntakeClearedReport): string {
  const lines = [
    `# Preservation intake-cleared ${r.run}`,
    "",
    `- Target: ${r.target}`,
    `- Federation: ${r.federation}`,
    `- Volume: ${r.volume}`,
    `- Actor: ${r.actor ? `${r.actor.email} (${r.actor.basis})` : "none"}`,
    `- Outcome: ${r.outcome}`,
  ];
  for (const x of r.runs) lines.push(`- Held: run ${x.runId}, ${x.object} v${x.version}, partial version in ${x.root ?? "(root not recorded)"}`);
  if (r.bookmark) lines.push(`- Bookmark before the apply: ${r.bookmark}`);
  for (const f of r.refusals) lines.push(`- Refused ${f.ref}: ${f.reason}`);
  for (const p of r.problems) lines.push(`- Problem: ${p}`);
  return lines.join("\n") + "\n";
}

/** Plans the clearing and, with `apply` and nothing refused, writes and reads it back (module header). */
export async function runPreservationIntakeCleared(
  args: IntakeClearedArgs,
  providers: RunProviders & { bookmark?: () => Promise<string | null> | string | null },
  log: (line: string) => void,
): Promise<IntakeClearedReport> {
  const apply = args.command === "apply";
  assertProductionConfirmed({ apply, target: args.target, confirmProduction: args.confirmProduction, tenant: "", actorEmail: "" }, stop);
  const now = providers.now();
  const { stamp, name } = runNameOf("preservation-intake-cleared", args.target, providers, now);

  const set = new ReadSet();
  const read = recording(providers.rows, set);
  const fed = (await read("federations")(
    "SELECT id, slug, lead_tenant_id, preservation_enabled, preservation_bucket FROM federations " +
      `WHERE slug = ${escapeSql(args.federation)}`,
  ))[0];
  if (!fed) throw stop(`No federation has the slug ${args.federation}`);
  const federation: Federation = {
    id: String(fed.id), slug: String(fed.slug), leadTenantId: str(fed.lead_tenant_id),
    enabled: Number(fed.preservation_enabled) === 1, bucket: str(fed.preservation_bucket),
  };
  const actor = await resolveActor(read, args.actorEmail, federation, "clear preservation runs in");
  const fid = escapeSql(federation.id);
  const tenants = await read("tenants")(`SELECT id, federation_id, slug, disabled_at FROM tenants WHERE federation_id = ${fid}`);
  const slugOf = new Map(tenants.map((t) => [String(t.id), String(t.slug)]));
  const volumes = (await read("pipeline_volumes")(
    `SELECT id, tenant_id, reference_code FROM pipeline_volumes WHERE reference_code = ${escapeSql(args.volume)} ` +
      `AND tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${fid})`,
  )).filter((v) => args.workspace === null || slugOf.get(String(v.tenant_id)) === args.workspace);

  const refusals: Refusal[] = [];
  const report: IntakeClearedReport = {
    run: stamp, target: args.target, federation: federation.slug, volume: args.volume,
    actor: { email: actor.email, basis: actor.basis }, runs: [], refusals, outcome: "dry run", bookmark: null, applied: false, problems: [],
  };
  let held: Array<Record<string, unknown>> = [];
  if (volumes.length === 0) {
    refusals.push({ ref: args.volume, reason: `no workspace of ${federation.slug}${args.workspace ? ` named ${args.workspace}` : ""} has a volume ${args.volume}` });
  } else if (volumes.length > 1) {
    const slugs = volumes.map((v) => slugOf.get(String(v.tenant_id)) ?? String(v.tenant_id)).join(", ");
    refusals.push({ ref: args.volume, reason: `the workspaces ${slugs} each have a volume ${args.volume}; name one with --workspace` });
  } else {
    const v = volumes[0];
    held = (await providers.rows(
      "SELECT tenant_id, run_id, federation_id, pipeline_volume_id, ocfl_id, version, status, error, cleared_at FROM preservation_intake_runs " +
        `WHERE tenant_id = ${escapeSql(String(v.tenant_id))} AND pipeline_volume_id = ${escapeSql(String(v.id))} ` +
        "AND status = 'needs_review' AND cleared_at IS NULL ORDER BY created_at",
    ));
    // Each run held is guarded as read, keyed by its run id.
    set.add("preservation_intake_runs", held.map((r) => ({ id: r.run_id, ...r })));
    if (held.length === 0) refusals.push({ ref: args.volume, reason: `the volume ${args.volume} has no intake run held for review` });
    report.runs = held.map((r) => ({ runId: String(r.run_id), object: String(r.ocfl_id), version: Number(r.version), root: rootOf(r.error) }));
  }

  log(`Preservation intake-cleared of ${args.volume} in ${federation.slug} on ${args.target}${apply ? "" : " (dry run)"}`);
  for (const x of report.runs) log(`  held: run ${x.runId}, ${x.object} v${x.version}, partial version in ${x.root ?? "(root not recorded)"}`);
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

  const guards = set.entries().map((e) =>
    e.table === "preservation_intake_runs"
      ? readSetGuard({ table: e.table, id: e.id, values: Object.fromEntries(Object.entries(e.values).filter(([k]) => k !== "id")) })
      : readSetGuard(e),
  );
  const statements = [
    ...guards,
    ...held.map((r) =>
      `UPDATE preservation_intake_runs SET cleared_at = ${now}, cleared_by = ${escapeSql(actor.id)} ` +
        `WHERE tenant_id = ${escapeSql(String(r.tenant_id))} AND run_id = ${escapeSql(String(r.run_id))} ` +
        "AND status = 'needs_review' AND cleared_at IS NULL;",
    ),
  ];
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
  for (const r of held) {
    const [back] = await providers.rows(
      "SELECT cleared_at, cleared_by FROM preservation_intake_runs " +
        `WHERE tenant_id = ${escapeSql(String(r.tenant_id))} AND run_id = ${escapeSql(String(r.run_id))}`,
    );
    if (!back || Number(back.cleared_at) !== now || String(back.cleared_by) !== actor.id) {
      report.problems.push(`the run ${String(r.run_id)} does not read back cleared by ${actor.email}`);
    }
  }
  report.outcome = report.problems.length === 0 ? "verified" : "not verified";
  log(report.problems.length === 0 ? "Verified: every run held reads back cleared." : report.problems.join("\n"));
  return finish();
}

// @version v0.11.0
