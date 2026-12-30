/**
 * Scripts — running the command line's descriptions
 *
 * This module runs a change file (`./change-file.ts`) against a target
 * D1: it reads and plans (`./plan.ts`), builds the SQL file
 * (`./statements.ts`), writes the report, and for `apply` applies the
 * file, reads everything again and plans again. `scripts/fisqua.ts` is
 * a thin shell around `runDescriptions`; the reads, the writes and the
 * clock are injected, so the tests run it against an in-memory SQLite
 * database (`tests/import/descriptions-cli.test.ts`).
 *
 * `plan` reads D1, writes the report (`.import/descriptions_<target>_
 * <stamp>-<suffix>.json` and `.md`) and, when there is anything to
 * write, creates the SQL file beside it, refusing to replace one; it
 * writes nothing to D1. `apply` does the same, checks that the SQL file
 * on disk hashes to the SQL the run holds, applies it as one unit, reads
 * back and plans again: the second plan must refuse nothing and find
 * nothing to write, and every row planned to write must read back
 * already updated or already created, or the outcome is "not verified"
 * and the exit code 1.
 * An apply to production needs `confirmProduction`, checked before
 * anything is read. The arguments, that check, the run's name and the
 * hash check are shared with the other nouns, in `../cli/run-file.ts`.
 *
 * A file with `update-manifest` rows is not applied while a publication
 * or a manifest refresh of the federation is running
 * (`./replace-manifests.ts`). Before its first upload an apply keeps a
 * copy of every manifest the file reads or replaces, under the SHA-256 of
 * the input file, and a later run of the same file reads the copies
 * (`./kept-manifests.ts`). An apply that uploads checks the acting
 * user's access once more before its first upload, and reads every
 * manifest of the file again before the SQL file.
 *
 * The report gives the totals, every refusal, each row's status, each
 * record's version, the autosaved drafts left as they are on the
 * records written, for each field written a compact before and after
 * (the changed span with up to 40 characters either side), each record
 * created with its id, parent, position and local identifier, each
 * child an `after` moves down with its old and new position, each change
 * of reference code, with the preservation object that keeps its id and
 * registered code, and the record that has the old code as a former one
 * already, both also printed, each manifest replaced, with
 * the SHA-256 of the present one and of the one after it and the file
 * the present one is kept in, each link row's pair and status, how many
 * rows cite each query task, and apart the rows citing a ruling that is
 * not settled (`./decisions.ts`).
 *
 * Who acts: the user of `--actor-email`, who must be a user of
 * `--tenant`, a platform admin, or the workspace admin of the lead tenant
 * of `--tenant`'s federation (`resolveActor` in `../authority-links.ts`),
 * and work in the records area, as the description editor's action
 * requires (`requireAreaWork(user, "records")`); the tenant must not be
 * disabled and must have a descriptive standard. Changelog rows and
 * `updated_by` carry that user, and each changelog row records in
 * `acted_as` whether they acted as the lead's admin or a platform admin
 * (NULL for a member); the report records how they acted (`actedAs`)
 * and their own tenant. The SQL file opens with a guard that everything this check
 * read still holds (`../cli/access-guards.ts`): the user, the tenant and
 * how the user acts there, the tenant not disabled, and the area flags.
 *
 * @version v0.12.0
 */

import { actedAsPhrase, changelogActedAsOf, reportActorOf, resolveActor, type ReportActor } from "../authority-links";
import { actorGuards } from "../cli/access-guards";
import { STATEMENT_BUDGET, oversizedStatements } from "../authority-merges";
import {
  applyCheckedSqlFile,
  assertProductionConfirmed,
  exitCodeOfOutcome,
  parseCliArgs,
  runNameOf,
  type CliArgs,
  type Outcome,
  type RunOptions,
  type RunProviders,
  type Target,
} from "../cli/run-file";
import { DescriptionsStop, type DescriptionChangeRow } from "./change-file";
import { isReplacement, replacedManifestFile } from "./replace-manifests";
import { ownerGuards, runningWriter, type ReadLock } from "./manifest-owners";
import { keptFolder, type Kept } from "./kept-manifests";
import { imagesOf } from "./manifests";
import { suffixedLine } from "./given-addresses";
import { checkManifests, manifestFile, uploadManifests, writtenManifests, type FetchManifest, type PutObject } from "./images";
import {
  DONE,
  WRITES,
  changedSpan,
  hasWrites,
  planDescriptions,
  readDescriptionsState,
  type DescriptionsPlan,
  type Refusal,
  type RowStatus,
} from "./plan";
import { buildDescriptionStatements, type BuildResult } from "./statements";
import { notRecordedLine, recodeLines } from "./recode";
import { maxOf } from "../arrays";
import { tasksMarkdown, type TaskTally, type UnsettledRow } from "../cli/task-citations";

export { descriptionCreateId, descriptionCreateJournalId, descriptionJournalId } from "./plan";
export { descriptionDeleteJournalId } from "./images";
export { DescriptionsStop } from "./change-file";

/** `descriptions plan|apply <file> --target --tenant --actor-email [--confirm-production]`. */
export function parseDescriptionsArgs(argv: string[]): CliArgs {
  return parseCliArgs("descriptions", argv);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface DescriptionsReport {
  stamp: string;
  target: Target;
  tenant: { id: string; slug: string };
  actor: ReportActor;
  file: string;
  standard: string | null;
  applied: boolean;
  outcome: Outcome;
  problems: string[];
  totals: {
    rows: number;
    update: number;
    alreadyUpdated: number;
    same: number;
    create: number;
    alreadyCreated: number;
    delete: number;
    alreadyDeleted: number;
    /** Links between related descriptions added and dropped, and those already so. */
    link: number;
    alreadyLinked: number;
    unlink: number;
    alreadyUnlinked: number;
    /** Manifests set-images rows give, those to upload, and those whose address holds the manifest built. */
    manifests: number;
    uploads: number;
    manifestsSame: number;
    /** Of those, the ones whose address holds the bytes built. */
    manifestBytesSame: number;
    /** Manifests update-manifest rows rebuild, and those among them to upload: the rest are held at their address. */
    replacements: number;
    replacementUploads: number;
    /** Children an `after` moves down. */
    moved: number;
    refused: number;
    /** Refused rows whose current_value would match after normalisation or whitespace (counted, never passed). */
    nearMisses: number;
    descriptionsVersioned: number;
    statements: number;
    sqlBytes: number;
    largestStatement: number;
  };
  refusals: Refusal[];
  rows: Array<{ line: number; op: string; id: string; code: string; field: string; rule: string; status: RowStatus }>;
  updates: Array<{ line: number; id: string; code: string; field: string; before: string; after: string }>;
  creates: Array<{ line: number; id: string; code: string; parentCode: string; position: number; localIdentifier: string | null }>;
  moves: Array<{ code: string; id: string; from: number; to: number }>;
  manifests: Array<{
    line: number; code: string; url: string; canvases: number; held: "absent" | "same"; bytes: "same" | "differ" | null; upload: boolean;
    /** The record that keeps the address made from the code, when this one has a suffix for that reason. */
    holder?: { id: string; code: string };
  }>;
  /** The manifests update-manifest rows rebuild, in the order they are uploaded: the present one and where the run keeps it, and the one after. */
  replacedManifests: Array<{
    line: number; code: string; url: string; canvases: number; upload: boolean; oldSha256: string; newSha256: string; keptIn: string | null;
  }>;
  deletes: Array<{ line: number; code: string; id: string; mergedInto: string; links: { entities: number; places: number; descriptions: number } }>;
  /** The link rows planned: the two codes as the row names them, and the status. */
  descriptionLinks: Array<{ line: number; code: string; relatedCode: string; status: RowStatus }>;
  /** The codes changed, with the preservation object linked to the record, whose id and registered code stay, and the record that has the old code as a former one already. */
  recodes: Array<{ line: number; id: string; from: string; to: string; object: { ocflId: string; code: string } | null; recordedBy: { id: string; code: string } | null }>;
  /** The federation's manifest address and bucket, when the file gives images. */
  manifestBaseUrl: string | null;
  bucket: string | null;
  versions: Array<{ code: string; id: string; from: number; to: number }>;
  drafts: Array<{ code: string; id: string; userId: string; updatedAt: number }>;
  /** Per decision the file cites: how many rows cite it. */
  decisions: TaskTally[];
  /** The rows citing a ruling that is not settled, for the operator. */
  unsettled: UnsettledRow[];
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

function reportOf(
  plan: DescriptionsPlan,
  built: BuildResult | null,
  drafts: Map<string, Array<{ userId: string; updatedAt: number }>>,
  base: Pick<DescriptionsReport, "stamp" | "target" | "tenant" | "actor" | "file" | "standard">,
  name: string,
): DescriptionsReport {
  const count = (s: RowStatus) => plan.rows.filter((r) => r.status === s).length;
  const written = plan.rows.filter((r) => r.status === "update" && r.description);
  const writtenIds = [...new Set(written.map((r) => text(r.description!.id)))];
  const codeOfWritten = new Map(written.map((r) => [text(r.description!.id), text(r.description!.reference_code)]));
  const codeOf = new Map(plan.creates.map((c) => [c.id, c.code]));
  return {
    ...base,
    applied: false,
    outcome: "dry run",
    problems: [],
    totals: {
      rows: plan.rows.length,
      update: count("update"),
      alreadyUpdated: count("already updated"),
      same: count("same"),
      create: count("create"),
      alreadyCreated: count("already created"),
      delete: count("delete"),
      alreadyDeleted: count("already deleted"),
      link: count("link"),
      alreadyLinked: count("already linked"),
      unlink: count("unlink"),
      alreadyUnlinked: count("already unlinked"),
      manifests: plan.ops.images.length,
      uploads: plan.ops.uploads.length,
      manifestsSame: plan.ops.images.filter((m) => m.held === "same").length,
      manifestBytesSame: plan.ops.images.filter((m) => m.bytes === "same").length,
      replacements: plan.ops.replacements.length,
      replacementUploads: plan.ops.replacements.filter((m) => m.upload).length,
      moved: plan.moves.length,
      refused: plan.refusals.length,
      nearMisses: plan.rows.filter((r) => r.nearMiss).length,
      // Every record read that takes a new version: fields changed, a child count raised, a position moved.
      descriptionsVersioned: built ? built.records.length : writtenIds.length,
      statements: built?.sql.length ?? 0,
      sqlBytes: built ? Buffer.byteLength(built.sql.join("\n") + "\n") : 0,
      largestStatement: built ? maxOf([0, ...built.sql.map((s) => Buffer.byteLength(s))]) : 0,
    },
    refusals: plan.refusals,
    rows: plan.rows.map((r) => ({
      line: r.row.line, op: r.row.cells.op || "update-field", id: text(r.description?.id ?? r.create?.id),
      code: text(r.description?.reference_code) || r.row.cells.reference_code, field: r.row.cells.field, rule: r.row.cells.rule, status: r.status,
    })),
    updates: written.filter((r) => r.spec).map((r) => ({
      line: r.row.line, id: text(r.description!.id), code: text(r.description!.reference_code), field: r.spec!.field,
      ...changedSpan(text(r.description![r.spec!.column]), text(r.next)),
    })),
    creates: plan.creates.map((c) => ({
      line: c.row.line, id: c.id, code: c.code, parentCode: c.row.cells.parent_code, position: c.position, localIdentifier: c.localIdentifier,
    })),
    moves: plan.moves.map((m) => ({ code: m.code, id: m.id, from: m.from, to: m.to })),
    manifests: plan.rows.filter((r) => r.images && r.status !== "refused").map((r) => ({
      line: r.row.line, code: r.images!.code, url: r.images!.url, canvases: r.images!.canvases, held: r.images!.held, bytes: r.images!.bytes,
      upload: r.images!.upload, ...(r.images!.holder ? { holder: { id: r.images!.holder.id, code: r.images!.holder.code } } : {}),
    })),
    replacedManifests: plan.ops.replacements.map((m) => ({
      line: m.row.line, code: m.code, url: m.url, canvases: m.canvases, upload: m.upload, oldSha256: m.presentSha256, newSha256: m.sha256,
      keptIn: m.upload && built && plan.refusals.length === 0 ? replacedManifestFile(name, m.key) : null,
    })),
    deletes: plan.ops.deletes.map((x) => ({ line: x.row.line, code: x.code, id: x.id, mergedInto: x.survivorCode, links: x.links })),
    descriptionLinks: plan.rows.filter((r) => r.descriptionLink).map((r) => ({
      line: r.row.line, code: r.descriptionLink!.fromCode, relatedCode: r.descriptionLink!.toCode, status: r.status,
    })),
    recodes: plan.rows.filter((r) => r.recode && r.status === "update").map((r) => ({
      line: r.row.line, id: text(r.description!.id), from: r.recode!.from, to: r.recode!.to,
      object: r.recode!.object && { ocflId: r.recode!.object.ocflId, code: r.recode!.object.code }, recordedBy: r.recode!.recordedBy,
    })),
    manifestBaseUrl: null,
    bucket: null,
    versions: (built?.records ?? []).map((w) => ({ code: w.code || codeOf.get(w.id) || "", id: w.id, from: w.from, to: w.to })),
    drafts: writtenIds.flatMap((id) => (drafts.get(id) ?? []).map((draft) => ({
      code: codeOfWritten.get(id)!, id, ...draft,
    }))),
    decisions: plan.citations.tally,
    unsettled: plan.citations.unsettled,
  };
}

function markdownOf(r: DescriptionsReport): string {
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const t = r.totals;
  const outcome: Record<Outcome, string> = {
    verified: "**Verified: everything written reads back as planned, and a second plan finds nothing to write.**",
    "not verified": `**Not verified.** ${r.problems.join(" ")}`,
    refused: `**Refused: ${t.refused} refusals. Nothing was written.**`,
    "dry run": "**Dry run: nothing was written.**",
    "nothing to write": "**Nothing to write: every row is done or already holds its new value.**",
    "stopped during the write": "**Stopped during the write: run the file again, and read what it reports.**",
  };
  return [
    `# Descriptions: ${r.target}, ${r.stamp}`,
    "",
    outcome[r.outcome],
    "",
    `Tenant ${r.tenant.slug} (standard ${r.standard ?? "none"}), acting as ${r.actor.email}${actedAsPhrase(r.actor)}. File ${r.file}.`,
    "",
    "| Total | |",
    "|---|---|",
    `| Rows | ${t.rows} |`,
    `| Update | ${t.update} |`,
    `| Already updated | ${t.alreadyUpdated} |`,
    `| Same (already holds the new value, no changelog row of this file) | ${t.same} |`,
    `| Create | ${t.create} |`,
    `| Already created | ${t.alreadyCreated} |`,
    `| Delete | ${t.delete} |`,
    `| Already deleted | ${t.alreadyDeleted} |`,
    `| Link related descriptions | ${t.link} |`,
    `| Already linked | ${t.alreadyLinked} |`,
    `| Unlink related descriptions | ${t.unlink} |`,
    `| Already unlinked | ${t.alreadyUnlinked} |`,
    `| Manifests | ${t.manifests} (to upload: ${t.uploads}; held at their address: ${t.manifestsSame}, byte for byte: ${t.manifestBytesSame}) |`,
    `| Manifests rebuilt | ${t.replacements} (to upload: ${t.replacementUploads}) |`,
    `| Children moved down by an after | ${t.moved} |`,
    `| Refusals | ${t.refused} (near misses: ${t.nearMisses}) |`,
    `| Descriptions taking a new version | ${t.descriptionsVersioned} |`,
    `| Statements | ${t.statements} (${(t.sqlBytes / 1_048_576).toFixed(2)} MiB; largest ${t.largestStatement} bytes) |`,
    "",
    "## Refusals",
    "",
    ...(r.refusals.length === 0 ? ["None."] : r.refusals.map((f) => `- ${f.ref}: ${cell(f.reason)}`)),
    "",
    "## Autosaved drafts, left as they are",
    "",
    ...(r.drafts.length === 0 ? ["None."] : r.drafts.map((d) => `- ${d.code}: draft of ${d.userId}, ${new Date(d.updatedAt).toISOString()}`)),
    "",
    "## Updates",
    "",
    ...(r.updates.length === 0 ? ["None."] : r.updates.flatMap((u) => [
      `- ${u.code} ${u.field} (line ${u.line})`,
      `  - before: ${cell(u.before)}`,
      `  - after: ${cell(u.after)}`,
    ])),
    "",
    "## Creates",
    "",
    ...(r.creates.length === 0 ? ["None."] : r.creates.map((c) =>
      `- ${c.code} (line ${c.line}): under ${c.parentCode} at position ${c.position}, local identifier ${c.localIdentifier ?? "none"}, id ${c.id}`)),
    "",
    "## Manifests",
    "",
    ...(r.manifests.length === 0 ? ["None."] : [
      `Under ${r.manifestBaseUrl}, bucket ${r.bucket}.`,
      "",
      ...r.manifests.map((m) => `- ${m.code} (line ${m.line}): ${m.canvases} canvases; the address holds ` +
        (m.held === "same" ? `the manifest built (${m.bytes === "same" ? "byte for byte" : "as JSON, not byte for byte"})` : "nothing") +
        (m.upload ? "; to upload" : "") + (m.holder ? `; ${suffixedLine(m.code, m.url, m.holder)}` : "")),
    ]),
    "",
    "## Manifests rebuilt",
    "",
    ...(r.replacedManifests.length === 0 ? ["None."] : r.replacedManifests.map((m) => `- ${m.code} (line ${m.line}), ${m.url}: ${m.canvases} canvases; ` +
      (m.upload ? `SHA-256 ${m.oldSha256} becomes ${m.newSha256}${m.keptIn ? `; the present manifest is kept in ${m.keptIn}` : ""}`
        : `the address holds the manifest built, SHA-256 ${m.newSha256}`))),
    "",
    "## Deletes",
    "",
    ...(r.deletes.length === 0 ? ["None."] : r.deletes.map((x) =>
      `- ${x.code} (line ${x.line}), id ${x.id}: joined into ${x.mergedInto}; ${x.links.entities} entity and ${x.links.places} place links go with it; ${x.links.descriptions} related description links go with it`)),
    "",
    "## Related descriptions",
    "",
    ...(r.descriptionLinks.length === 0 ? ["None."] : r.descriptionLinks.map((x) => `- ${x.code} and ${x.relatedCode} (line ${x.line}): ${x.status}`)),
    "",
    "## Reference codes",
    "",
    ...(r.recodes.length === 0 ? ["None."] : r.recodes.map((x) => `- ${x.from} becomes ${x.to} (line ${x.line}), id ${x.id}` +
      (x.object ? `; its preservation object keeps its id, ${x.object.ocflId}, and its registered code, ${x.object.code}` : "") +
      (x.recordedBy ? `; ${notRecordedLine(x.from, x.recordedBy)}` : ""))),
    "",
    ...tasksMarkdown(r.decisions, r.unsettled, cell),
    "## Children moved down",
    "",
    ...(r.moves.length === 0 ? ["None."] : r.moves.map((m) => `- ${m.code}: position ${m.from} to ${m.to}`)),
    "",
    "## Rows",
    "",
    "| Line | Description | Field | Rule | Status |",
    "|---|---|---|---|---|",
    ...r.rows.map((x) => `| ${x.line} | ${x.code} | ${x.field || x.op} | ${cell(x.rule)} | ${x.status} |`),
  ].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export type DescriptionsOptions = RunOptions;
export interface DescriptionsProviders extends RunProviders {
  /** GETs a manifest's address: needed when the file has set-images or update-manifest rows. */
  fetchManifest?: FetchManifest;
  /** Puts a manifest in the federation's bucket: needed when an apply uploads one. */
  putObject?: PutObject;
  /** A file's text, or null when there is none, for the copies kept: needed when the file has update-manifest rows. */
  readIfPresent?: (path: string) => string | null;
  /** Gives a file another name, in place of one that has it: needed with `readIfPresent`. */
  renameFile?: (from: string, to: string) => void;
  /** Reads the lock of the federation's manifest refresh: needed when an apply has update-manifest rows. */
  readLock?: ReadLock;
}

/** The exit code: 0 for a dry run without refusals, nothing to write, or a write that read back as planned. */
export function exitCodeOf(report: DescriptionsReport): number {
  return exitCodeOfOutcome(report.outcome);
}

/**
 * Reads, plans, writes the report and the SQL file, and with `apply`
 * and no refusal applies the file, reads everything again and plans
 * again. Returns the report.
 */
export async function runDescriptions(
  input: { file: string; rows: DescriptionChangeRow[]; /** Of the input file's bytes, for the copies kept: needed when it has update-manifest rows. */ sha256?: string },
  options: DescriptionsOptions,
  providers: DescriptionsProviders,
  log: (line: string) => void,
): Promise<DescriptionsReport> {
  const stop = (message: string) => new DescriptionsStop(message);
  assertProductionConfirmed(options, stop);
  const { rows } = providers;
  const now = providers.now();
  const { stamp, name } = runNameOf("descriptions", options.target, providers, now);

  const actor = await resolveActor(rows, options.actorEmail, options.tenant);
  const scope = { tenantId: actor.tenantId, tenantSlug: actor.tenantSlug };

  const replaces = input.rows.some(isReplacement);
  const { readIfPresent, renameFile, readLock } = providers;
  if (replaces && !(input.sha256 && readIfPresent && renameFile && (readLock || !options.apply))) {
    throw stop("A file with update-manifest rows needs its SHA-256, a way to read and write its kept copies and, to apply it, a way to read the refresh lock");
  }
  const kept: Kept | null = input.sha256 && readIfPresent && renameFile ? {
    folder: keptFolder(options.target, input.sha256), read: readIfPresent,
    write: (path, content) => {
      providers.writeFile(`${path}.tmp`, content);
      renameFile(`${path}.tmp`, path);
    },
  } : null;
  /** Refuses an apply that replaces manifests while something else may write them. */
  const refuseWhileWriting = async (left: string) => {
    if (!replaces) return;
    const running = await runningWriter(rows, actor.tenantId, providers.now(), readLock!);
    if (running) throw stop(`${running}, and it may write the manifests this file replaces; ${left}. Run the file again once it has finished`);
  };
  if (options.apply) await refuseWhileWriting("nothing was planned, uploaded or written");

  let reads = 0;
  const planOnce = async () => {
    reads += 1;
    const state = await readDescriptionsState(rows, input, scope, { fetchManifest: providers.fetchManifest, bust: `${stamp}-${reads}`, kept, stop });
    if (state.standard === null) throw stop(`The tenant ${actor.tenantSlug} has no descriptive standard`);
    return { state, plan: planDescriptions(input, state) };
  };
  const { state, plan } = await planOnce();

  let built: BuildResult | null = null;
  if (plan.refusals.length === 0 && hasWrites(plan)) {
    built = buildDescriptionStatements(plan, state, { userId: actor.id, actedAs: changelogActedAsOf(actor), now, tenantId: actor.tenantId });
    // Who acts is checked once, here; the file opens by checking it again.
    built.sql = [...actorGuards(actor), ...built.sql];
    built.oversized = oversizedStatements(built.sql);
    for (const o of built.oversized) {
      plan.refusals.push({ ref: "sql", reason: `statement ${o.index + 1} is ${o.bytes} bytes, over the ${STATEMENT_BUDGET}-byte budget: ${o.head}` });
    }
  }

  const report = reportOf(plan, built, state.drafts, {
    stamp, target: options.target, tenant: { id: actor.tenantId, slug: actor.tenantSlug }, actor: reportActorOf(actor),
    file: input.file, standard: state.standard,
  }, name);
  report.manifestBaseUrl = state.ops?.place?.baseUrl ?? null;
  report.bucket = state.ops?.place?.bucket ?? null;
  const writes = hasWrites(plan);
  report.outcome = plan.refusals.length > 0 ? "refused" : !writes ? "nothing to write" : options.apply ? "stopped during the write" : "dry run";
  const t = report.totals;
  log(`Descriptions in ${actor.tenantSlug} on ${options.target}, acting as ${actor.email}${actedAsPhrase(reportActorOf(actor))}${options.apply ? "" : " (dry run)"}`);
  log(`  ${t.rows} rows: ${t.update} update, ${t.alreadyUpdated} already updated, ${t.same} same, ${t.create} create, ` +
    `${t.alreadyCreated} already created, ${t.delete} delete, ${t.alreadyDeleted} already deleted, ` +
    `${t.link} link, ${t.alreadyLinked} already linked, ${t.unlink} unlink, ${t.alreadyUnlinked} already unlinked, ${t.refused} refused ` +
    `(${t.nearMisses} near misses); ${t.moved} children moved down`);
  if (t.manifests > 0) {
    log(`  ${t.manifests} manifests: ${t.uploads} to upload, ${t.manifestsSame} held at their address (${t.manifestBytesSame} byte for byte)`);
  }
  if (t.replacements > 0) log(`  ${t.replacements} manifests rebuilt: ${t.replacementUploads} to replace, ${t.replacements - t.replacementUploads} held at their address`);
  log(`  ${t.descriptionsVersioned} descriptions take a new version; ${new Set(report.drafts.map((d) => d.id)).size} of them have an autosaved draft, left as it is`);
  log(`  ${t.statements} statements, ${(t.sqlBytes / 1_048_576).toFixed(2)} MiB, largest ${t.largestStatement} bytes`);
  for (const r of plan.rows) {
    if (r.recode && r.status === "update") for (const line of recodeLines(r.recode)) log(`  ${line}`);
  }
  for (const m of plan.ops.images) if (m.holder) log(`  ${suffixedLine(m.code, m.url, m.holder)}`);
  for (const f of plan.refusals) log(`  refused ${f.ref}: ${f.reason}`);

  const finish = () => {
    providers.writeFile(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    providers.writeFile(`${name}.md`, markdownOf(report));
    log(`Report: ${name}.json, ${name}.md`);
    return report;
  };
  const replacements = plan.ops.replacements.filter((m) => m.upload);
  const sqlFile = `${name}.sql`;
  const sqlText = built ? built.sql.join("\n") + "\n" : "";
  if (built && writes && plan.refusals.length === 0) {
    providers.createFile(sqlFile, sqlText);
    log(`SQL: ${sqlFile}`);
    // The manifests an apply uploads, kept beside the SQL file.
    for (const u of plan.ops.uploads) providers.writeFile(manifestFile(name, u.key), u.body);
    for (const u of replacements) {
      providers.writeFile(manifestFile(name, u.key), u.body);
      providers.writeFile(replacedManifestFile(name, u.key), u.present);
    }
    if (plan.ops.uploads.length + replacements.length > 0) log(`Manifests to upload: ${name}/manifests/`);
    if (replacements.length > 0) log(`Manifests they replace: ${name}/replaced/`);
  }
  if (report.outcome !== "stopped during the write") return finish();

  // The report is written before the apply, so a run stopped there still has it.
  finish();
  // The manifests first, then the SQL file as one unit: a SQL file that is
  // refused leaves the new manifests at addresses no record names, and the
  // replaced ones ahead of their records until the file is run again.
  const uploads = plan.ops.uploads.length + replacements.length;
  if (uploads > 0) {
    if (providers.readFile(sqlFile) !== sqlText) throw stop(`${sqlFile} does not hold the SQL this run planned; nothing was uploaded or applied`);
    log(`\nUploading ${uploads} manifests to ${state.ops!.place!.bucket}`);
    const place = state.ops!.place!;
    const check = async () => {
      const owners = state.ops!.owners;
      for (const statement of [...actorGuards(actor), ...(owners ? ownerGuards(writtenManifests(plan.ops), place, owners) : [])]) {
        await Promise.resolve(rows(statement)).catch((err: Error) => {
          const what = /json\('ABORT: ((?:[^']|'')*)'\)/.exec(statement)?.[1].replace(/''/g, "'") ?? "a check does not hold";
          throw stop(`Before the first upload, ${what}, or it could not be checked (${err.message}); nothing was uploaded or written`);
        });
      }
      await refuseWhileWriting("nothing was uploaded or written");
    };
    const sources = [...new Set(input.rows.flatMap((r) => imagesOf(r.cells).sources))].flatMap((address) => {
      const got = state.ops!.sources.get(address);
      return got?.status === 200 && got.text !== undefined ? [{ address, text: got.text }] : [];
    });
    const addresses = plan.ops.replacements.map((m) => ({ address: m.url, text: m.present }));
    const given = new Map(plan.ops.images.filter((m) => m.holder).map((m) => [m.code, m.url]));
    const keep = kept ? { at: kept, set: state.ops!.kept, manifests: [...sources, ...addresses], given } : null;
    await uploadManifests(plan.ops.uploads, replacements, place, actor.tenantId, providers, keep, check, name, `${stamp}-upload`, log, stop);
  }
  if (plan.ops.images.length + plan.ops.replacements.length > 0) {
    await checkManifests(plan.ops.images, plan.ops.replacements, providers.fetchManifest!, `${stamp}-last`, stop);
  }
  await applyCheckedSqlFile(providers, sqlFile, sqlText, built!.sql, log, stop);
  report.applied = true;

  // Read back: everything again, planned again; nothing may be left to write.
  const again = await planOnce();
  const problems: string[] = [];
  for (const f of again.plan.refusals) problems.push(`refused on read-back: ${f.ref}: ${f.reason}`);
  const readBack = new Map(again.plan.rows.map((x) => [x.row, x]));
  for (const r of plan.rows) {
    const a = readBack.get(r.row)!;
    if (WRITES.includes(a.status)) problems.push(`${r.row.file} line ${r.row.line}: still to ${a.status}`);
    const want = DONE[r.status];
    if (want && a.status !== want) problems.push(`${r.row.file} line ${r.row.line}: reads back as ${a.status}, not ${want}`);
  }
  report.problems = [...new Set(problems)];
  report.outcome = report.problems.length === 0 ? "verified" : "not verified";
  if (report.problems.length === 0) log("Verified: everything planned reads back, and a second plan finds nothing to write.");
  else log(report.problems.join("\n"));
  return finish();
}

// @version v0.12.0
