/**
 * Test helper — an approved name form and the run that applies it
 *
 * This module deals with what the suites of the ruling runs share.
 * `seedRuling` writes a done name-form task with its query and ruling
 * straight to the tables, alone or as one of a group ruled in one move.
 * `routeCtx` builds a route's context for a person, with the two
 * Workflow bindings replaced by ones that record what they were started
 * with. `runWorkflow` runs the real Workflow class over a
 * step runner that keeps no state, sends every step's return through
 * JSON as Cloudflare does, and runs each step `times` times, which is
 * what a restart in the middle of a step amounts to. With `kept`, the
 * steps that ended are not run again when the Workflow is run a second
 * time, as when it is restarted at the step that failed. A step that
 * asks for retries of its own is run again as often as it asks, at once.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";
import type { QueryTarget } from "../../app/lib/decisions/queries/schemas";
import { BulkApplyWorkflow } from "../../app/workflows/bulk-apply";
import { ImportRevertWorkflow } from "../../app/workflows/import-revert";
import { makeTenantContext } from "./context";
import { DEFAULT_TEST_TENANT_ID as T } from "./db";
import { seedTaskRow } from "./task-envelope";

export const FORM = "Juan Pérez de Soto";
export const VARIANTS = ["Juan Perez", "Juan Pérez", "J. Pérez"];

export async function seedRuling(p: {
  projectId: string;
  by: string;
  area: "records" | "authorities";
  targets: QueryTarget[];
  ruling?: Record<string, unknown>;
  state?: "done" | "in_review" | "withdrawn";
  id?: string;
  ruledWith?: string[];
}): Promise<string> {
  const first = p.targets[0];
  const id = await seedTaskRow({
    ...(p.id ? { id: p.id } : {}),
    projectId: p.projectId,
    originUserId: p.by,
    kind: `${p.area}.name-form`,
    subjectType: (first.recordType === "entity-link" ? "entity-link" : first.recordType) as any,
    subjectId: first.recordType === "entity-link" ? "a-link" : first.id,
    assigneeId: p.by,
    state: (p.state ?? "done") as any,
    reviewRequired: p.state === "in_review",
    closedAt: p.state === "in_review" ? null : 5,
    result: JSON.stringify({ outcome: "name-form", form: FORM, variants: VARIANTS, appliesTo: "all", ...p.ruling }),
  });
  await env.DB.prepare("INSERT INTO query_tasks (task_id, tenant_id, area, created_at, query_kind, payload, group_key, ruled_with) VALUES (?, ?, ?, 1, 'name-form', ?, ?, ?)")
    .bind(id, T, p.area, JSON.stringify({ targets: p.targets, evidence: {}, ...(p.ruledWith ? { groupKey: "g" } : {}) }), p.ruledWith ? "g" : null, p.ruledWith ? JSON.stringify(p.ruledWith) : null)
    .run();
  return id;
}

export interface Started {
  workflow: "BULK_APPLY" | "IMPORT_REVERT";
  id: string;
  params: { runId: string; steward?: boolean };
}

/** What the routes left to `waitUntil`. */
export const waited: Promise<unknown>[] = [];

export function routeCtx(user: User, started: Started[] = [], over: { tenant?: Partial<Tenant>; db?: D1Database; failCreate?: boolean } = {}) {
  const c = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true, authoritiesEnabled: true, importsEnabled: true, ...over.tenant }));
  c.set(grantContext, null);
  c.set(impersonationContext, null);
  const starts = (workflow: Started["workflow"]) => ({ create: async (a: { id: string; params: Started["params"] }) => {
      if (over.failCreate) throw new Error("Workflows is not answering");
      started.push({ workflow, ...a });
    },
   });
  const bindings: Record<string, unknown> = { BULK_APPLY: starts("BULK_APPLY"), IMPORT_REVERT: starts("IMPORT_REVERT"), ...(over.db ? { DB: over.db } : {}) };
  (c as any).cloudflare = {
    env: new Proxy(env, { get: (target, prop) => bindings[prop as string] ?? (target as any)[prop] }),
    ctx: { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException: () => {} },
  };
  return c;
}

type StepBody = () => Promise<unknown>;
type StepConfig = { retries: { limit: number } };
const runner = (times: number, names: string[], onStep?: () => void, kept?: Map<string, unknown>) => ({
  do: async (name: string, config: StepConfig | StepBody, retried?: StepBody) => {
    if (kept?.has(name)) return kept.get(name);
    names.push(name);
    const body = retried ?? (config as StepBody);
    const retries = retried ? (config as StepConfig).retries.limit : 0;
    let out: unknown;
    for (let i = 0; i < times; i++) {
      for (let failed = 0; ; failed++) {
        try {
          out = await body();
          break;
        } catch (err) {
          if (failed >= retries) throw err;
        }
      }
    }
    onStep?.();
    const result = out === undefined ? undefined : JSON.parse(JSON.stringify(out));
    kept?.set(name, result);
    return result;
  },
});

/** Run a started Workflow to its end; gives the names of its steps, also in `names` for one that fails. */
export async function runWorkflow(started: Started, opts: { times?: number; db?: D1Database; onStep?: () => void; kept?: Map<string, unknown>; instanceId?: string; failReport?: boolean; names?: string[] } = {}): Promise<string[]> {
  const names = opts.names ?? [];
  const Entry = started.workflow === "BULK_APPLY" ? BulkApplyWorkflow : ImportRevertWorkflow;
  const bucket = new Proxy(env.BUCKET, {
    get(target, prop) {
      const v = (target as any)[prop];
      if (prop === "put" && opts.failReport) return () => Promise.reject(new Error("the store is not answering"));
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const bindings = new Proxy(env, { get: (target, prop) => (prop === "DB" ? (opts.db ?? target.DB) : prop === "BUCKET" ? bucket : (target as any)[prop]) });
  // The class cannot be constructed outside the Workflows runtime; `run` reads only `env`.
  const workflow = Object.create(Entry.prototype) as InstanceType<typeof Entry>;
  Object.defineProperty(workflow, "env", { value: bindings });
  await workflow.run({ payload: started.params, instanceId: opts.instanceId ?? started.id, timestamp: new Date() } as any, runner(opts.times ?? 1, names, opts.onStep, opts.kept) as any);
  return names;
}

// @version v0.12.0
