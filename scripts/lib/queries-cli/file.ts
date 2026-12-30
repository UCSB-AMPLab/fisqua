/**
 * Scripts — filing a list of reading queries as tasks
 *
 * This module deals with `fisqua queries file <file.json> --project
 * "<name>"`: a list of reading queries, each in the payload shape the
 * filing scripts write (`{ kind: "reading", targets, evidence,
 * filerReading, groupKey, recommendation }`), filed as `records.reading`
 * tasks in the backlog of a project of the workspace, with Fisqua as
 * their filer ("Fisqua (bot)"). It is how a set of doubts read from a
 * fonds' images comes into Fisqua.
 *
 * Each query is filed through the app's own filing (`fileQuery` in
 * `app/lib/queries/file.server.ts`), so the command checks exactly what
 * a query raised in the app is checked for: the payload's shape, the
 * targets all descriptions of the workspace, each target's value still
 * the one the query was read against (a value that has changed refuses
 * that query, and the report gives the field's current text), each
 * passage found exactly once, and each crop against its manifest and
 * the image's `info.json` (`app/lib/iiif-crops.server.ts`), stored as
 * the check gives it back. A query whose `kind` is not `reading` is
 * refused. A refused query is reported and left out; the others are
 * filed.
 *
 * The run reads D1 through the run's reads (`RowReader`) and writes
 * nothing as it checks: the filing's batch for each query is rendered
 * as SQL instead of sent. The queries are taken at most `BATCH` at a
 * time, and the statements of each batch are applied as one unit, so a
 * batch is filed whole or not at all, and no single write holds more
 * than ten queries. Reads are per query and bounded (a few statements,
 * each binding at most 50 ids), never a read of the whole catalogue.
 *
 * Dry run by default: the report says what would be filed. `--apply`
 * writes; against production it also needs `--confirm-production`. The
 * project must exist and be open; the command does not create it. The
 * acting user (`--actor-email`) must be the workspace's admin or its
 * records admin, and is recorded as the person who ran the filing.
 *
 * @version v0.12.0
 */

import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle as proxyDrizzle } from "drizzle-orm/sqlite-proxy";
import { BOT_LABEL, projects, tenants } from "../../../app/db/schema";
import { renderStatement } from "../../../app/lib/capture/file-route.server";
import type { CropCheck } from "../../../app/lib/iiif-crops.server";
import { fileQuery, type QueryFiling } from "../../../app/lib/queries/file.server";
import { TASK_KINDS } from "../../../app/lib/tasks/registry.server";
import type { EnvelopeContext } from "../../../app/lib/tasks/envelope.server";
import { resolveActor, type RowReader } from "../authority-links";

/** At most this many queries are filed in one write. */
export const BATCH = 10;

export class QueriesStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueriesStop";
  }
}

export interface QueriesFileArgs {
  file: string;
  project: string;
  target: "staging" | "production";
  tenant: string;
  actorEmail: string;
  apply: boolean;
  confirmProduction: boolean;
}

/** `queries file <file.json> --project "<name>" --target --tenant --actor-email [--apply] [--confirm-production]`. */
export function parseQueriesArgs(argv: string[]): QueriesFileArgs {
  const [noun, verb, ...rest] = argv;
  const usage = 'Usage: fisqua queries file <file.json> --project "<name>" --target staging|production --tenant <slug> --actor-email <email> [--apply]';
  if (noun !== "queries" || verb !== "file") throw new QueriesStop(usage);
  const out: Partial<QueriesFileArgs> = { apply: false, confirmProduction: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) throw new QueriesStop(`${a} needs a value`);
      return v;
    };
    if (a === "--apply") out.apply = true;
    else if (a === "--confirm-production") out.confirmProduction = true;
    else if (a === "--project") out.project = value();
    else if (a === "--target") out.target = value() as QueriesFileArgs["target"];
    else if (a === "--tenant") out.tenant = value();
    else if (a === "--actor-email") out.actorEmail = value();
    else if (!a.startsWith("--") && !out.file) out.file = a;
    else throw new QueriesStop(`Unknown argument: ${a}`);
  }
  if (!out.file) throw new QueriesStop(usage);
  if (!out.project) throw new QueriesStop("--project <name> is required");
  if (out.target !== "staging" && out.target !== "production") throw new QueriesStop("--target is staging or production");
  if (!out.tenant) throw new QueriesStop("--tenant <slug> is required");
  if (!out.actorEmail) throw new QueriesStop("--actor-email is required");
  return out as QueriesFileArgs;
}

export interface QueriesFileDeps {
  rows: RowReader;
  /** Applies the statements of one batch as one unit. */
  applyStatements: (statements: string[], batch: number) => Promise<void> | void;
  cropCheck: CropCheck;
  now: () => number;
  newId?: () => string;
}

export interface QueryLine {
  /** The query's position in the file, from 1. */
  index: number;
  record: string;
  field: string;
  status: "filed" | "to file" | "refused";
  taskId?: string;
  reason?: string;
  currentValue?: string;
  notes: string[];
}

export interface QueriesFileReport {
  outcome: "filed" | "dry run" | "nothing to file";
  lines: QueryLine[];
  batches: number;
}

const firstTarget = (raw: unknown) => {
  const t = (raw as { targets?: Array<{ referenceCode?: string; field?: string }> })?.targets?.[0];
  return { record: String(t?.referenceCode ?? ""), field: String(t?.field ?? "") };
};

/** Files the queries of `raw` as the module header says. */
export async function runQueriesFile(raw: unknown, args: QueriesFileArgs, deps: QueriesFileDeps, log: (line: string) => void = () => {}): Promise<QueriesFileReport> {
  if (args.apply && args.target === "production" && !args.confirmProduction) throw new QueriesStop("An apply to production needs --confirm-production");
  if (!Array.isArray(raw)) throw new QueriesStop(`${args.file} is not a list of queries`);

  const actor = await resolveActor(deps.rows, args.actorEmail, args.tenant);
  if (!actor.access.isAdmin && !actor.access.isRecordsAdmin && !actor.access.isSuperAdmin) {
    throw new QueriesStop(`${args.actorEmail} is neither the workspace's admin nor its records admin`);
  }

  // Reads go through the run's reads; a batch is rendered as SQL, not sent.
  let sink: string[] = [];
  const db = proxyDrizzle(
    async (query, params, method) => {
      const statement = renderStatement({ toSQL: () => ({ sql: query, params }) } as unknown as BatchItem<"sqlite">);
      const found = (await deps.rows(statement.slice(0, -1))).map((r) => Object.values(r));
      return { rows: method === "get" ? (found[0] as any) : found };
    },
    async (queries: Array<{ sql: string; params: unknown[] }>) => {
      for (const q of queries) sink.push(renderStatement({ toSQL: () => ({ sql: q.sql, params: q.params }) } as unknown as BatchItem<"sqlite">));
      return queries.map(() => ({ rows: [] }));
    },
  );

  const tenant = await db.select().from(tenants).where(eq(tenants.id, actor.tenantId)).get();
  if (!tenant) throw new QueriesStop(`No workspace ${args.tenant}`);
  const project = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.tenantId, actor.tenantId), eq(projects.name, args.project), isNull(projects.archivedAt)))
    .get();
  if (!project) throw new QueriesStop(`No open project named "${args.project}" in ${args.tenant}: a person creates it before the filing`);

  const c: EnvelopeContext = {
    db: db as any,
    tenant: { ...tenant, federationPreservationEnabled: false },
    actor: null,
    now: deps.now(),
    kinds: TASK_KINDS,
  };

  const lines: QueryLine[] = [];
  let batches = 0;
  for (let start = 0; start < raw.length; start += BATCH) {
    const statements: string[] = [];
    const filedHere: QueryLine[] = [];
    for (const [k, item] of raw.slice(start, start + BATCH).entries()) {
      const index = start + k + 1;
      const where = firstTarget(item);
      const { kind, ...payload } = (item ?? {}) as Record<string, unknown>;
      if (kind !== "reading") {
        lines.push({ index, ...where, status: "refused", reason: `a query of kind ${String(kind)} is not a reading`, notes: [] });
        continue;
      }
      sink = [];
      const out: QueryFiling = await fileQuery(c, {
        queryKind: "reading",
        area: "records",
        projectId: project.id,
        payload,
        origin: { kind: "program", label: BOT_LABEL },
        originUserId: actor.id,
        cropCheck: deps.cropCheck,
      });
      if (!out.ok) {
        const line: QueryLine = { index, ...where, status: "refused", reason: "problems" in out ? `${out.reason}: ${out.problems.join("; ")}` : out.reason, notes: [] };
        if (out.reason === "value_changed") line.currentValue = out.currentValue;
        lines.push(line);
        continue;
      }
      statements.push(...sink);
      const line: QueryLine = { index, ...where, status: args.apply ? "filed" : "to file", taskId: out.taskId, notes: out.notes };
      lines.push(line);
      filedHere.push(line);
    }
    if (args.apply && statements.length > 0) {
      batches += 1;
      log(`Filing batch ${batches}: ${filedHere.length} queries`);
      await deps.applyStatements(statements, batches);
    }
  }
  const any = lines.some((l) => l.status !== "refused");
  return { outcome: !any ? "nothing to file" : args.apply ? "filed" : "dry run", lines, batches };
}

/** The report in Markdown. */
export function queriesReportMarkdown(r: QueriesFileReport, args: QueriesFileArgs): string {
  const out = [
    `# Queries filed from ${args.file}`,
    "",
    `Project: ${args.project}. Target: ${args.target}. Outcome: ${r.outcome}.`,
    "",
    "| # | Record | Field | Status | Task | Reason |",
    "|---|---|---|---|---|---|",
    ...r.lines.map((l) => `| ${l.index} | ${l.record} | ${l.field} | ${l.status} | ${l.taskId ?? ""} | ${(l.reason ?? "").replace(/\|/g, "\\|")} |`),
    "",
  ];
  const changed = r.lines.filter((l) => l.currentValue !== undefined);
  if (changed.length > 0) {
    out.push("## Values changed since the queries were read", "");
    for (const l of changed) out.push(`- ${l.index}, ${l.record} ${l.field}: now ${JSON.stringify(l.currentValue)}`);
    out.push("");
  }
  return out.join("\n");
}

// @version v0.12.0
