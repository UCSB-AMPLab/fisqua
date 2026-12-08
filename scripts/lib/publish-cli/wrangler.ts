/**
 * Scripts — the publish command's calls to wrangler
 *
 * This module deals with the two things `publish start` and `publish
 * status` ask of wrangler: one D1 statement, and starting the publish
 * workflow. `publishWrangler(target)` returns both, each run as one
 * wrangler process, node running wrangler's own `cli.js`
 * (`wranglerCliPath`, as the export does), and never sent twice.
 *
 *   `d1(sql)`     `d1 execute <database> … --remote --json --command
 *                 <sql>`, with the target's database and flags from
 *                 `d1Args` (`fisqua-db`, or `fisqua-staging-db` with
 *                 `--env staging`); it returns the first result set's
 *                 rows and the `changes` wrangler reports for it.
 *   `trigger(…)`  `workflows trigger <name> <params> --id <run id>`, with
 *                 `--env staging` on staging as `d1Args` passes it. The
 *                 workflow names are account-wide, so the name chooses
 *                 the Worker that runs it (`publish-export` on
 *                 `fisqua`, `publish-export-staging` on
 *                 `fisqua-staging`); a name that is not the target's is
 *                 refused before wrangler is started.
 *   `describe(…)` `workflows instances describe <name> <run id>` (the id
 *                 always given, never wrangler's default `latest`), after a
 *                 trigger that failed: `exists` when wrangler answers,
 *                 `absent` only when its output, colour codes removed,
 *                 holds `instance.not_found` or `[code: 10400]`
 *                 (`INSTANCE_ABSENT`), `unknown` for any other failure,
 *                 so the run is closed only on a clear answer.
 *
 * A production read, a statement `isReadOnlySql` accepts on the
 * `production` target, is held to the limits of every command-line
 * production read (`../d1-cli.ts`). It is checked against the 1,000-row cap
 * before anything is sent (`assertProductionReadCap`), then sent through
 * the lock helper (`runLockedReadAsync`), which binds 127.0.0.1:47393,
 * waits until 1 s has passed since the last production read ended,
 * whichever process ran it, and runs `cli.js` as its child. While
 * another process holds the port the command waits and tries again, saying
 * so once; nothing is sent on a try that finds the port held. An
 * attempt the helper stops at its time limit (5 minutes) is thrown and
 * not sent again. A Ctrl-C ends the wait for the port: when the
 * `interrupted` option answers true, the read is not sent and an error
 * that says so is thrown. When `FISQUA_D1_PRODUCTION_GUARD=off` (the import suite's
 * config, never an operator) the read is sent straight to `cli.js`; the
 * cap holds either way. Writes on production, every statement on
 * staging, and the workflow calls are sent straight to `cli.js`, as
 * `runD1` sends writes: only production reads take the lock.
 *
 * `CLOUDFLARE_ENV` is removed from wrangler's environment, so only the
 * flags above choose the environment. Each process (the helper or
 * `cli.js`) is started in its own process group, so a Ctrl-C reaches
 * this command alone and the statement or trigger in flight finishes;
 * the command stops after it. A failure is thrown with wrangler's own
 * code and text (`wranglerFailure`), so an overload reads as
 * `[code: 7429]`.
 *
 * The exec, the path of `cli.js` and the lock's guard, wait and log are
 * injectable, so the tests check the arguments without a subprocess.
 *
 * @version v0.11.1
 */

import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import {
  assertProductionReadCap,
  D1CommandError,
  D1ReadInterrupted,
  guardOf,
  isReadOnlySql,
  runLockedReadAsync,
  wranglerFailure,
  type D1RunOptions,
} from "../d1-cli";
import { wranglerCliPath } from "../export-cli/d1";
import { d1Args } from "../tenant-storage";
import { PUBLISH_WORKFLOWS, type D1Answer, type Target } from "./run";

/** Runs a command and resolves with its stdout, or rejects with an error carrying `stdout` and `stderr`. */
export type PublishExec = (command: string, args: string[], env: Record<string, string | undefined>) => Promise<string>;

const defaultExec: PublishExec = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn(command, args, {
      env: env as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (err: Error) => reject(Object.assign(err, { stdout, stderr })));
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`wrangler exited with ${code ?? signal}`), { stdout, stderr, status: code }));
    });
  });

/**
 * Wrangler's answer when a workflow instance does not exist, as wrangler
 * 4.71.0 prints it: `workflows.api.error.instance.not_found [code: 10400]`.
 */
export const INSTANCE_ABSENT = /instance\.not_found|\[code: 10400\]/;

/** Terminal colour and cursor codes, removed before wrangler's output is read. */
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** Everything a failed exec printed, without colour codes. */
const rawOutput = (err: unknown) => {
  const e = (err ?? {}) as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const text = (v: unknown) => (typeof v === "string" ? v : v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : "");
  return [text(e.stdout), text(e.stderr), text(e.message)].join("\n").replace(ANSI, "");
};

const failureText = (err: unknown) => {
  const f = wranglerFailure(err);
  return `${f.code === null ? "" : `[code: ${f.code}] `}${f.text}`;
};

/** What `publishWrangler` passes on to the production read lock; see the module header. */
export interface PublishReadLockOptions {
  guard?: D1RunOptions["guard"];
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** True once a Ctrl-C should cancel a read that has not been sent. */
  interrupted?: () => boolean;
}

/** The D1 runner and workflow trigger for `target`. */
export function publishWrangler(
  target: Target,
  exec: PublishExec = defaultExec,
  cli: string = wranglerCliPath(),
  lock: PublishReadLockOptions = {},
) {
  const base = ["--no-warnings", "--experimental-vm-modules", cli];
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CLOUDFLARE_ENV;
  const envFlags = target === "staging" ? ["--env", "staging"] : [];
  const own = (workflow: string) => {
    if (workflow !== PUBLISH_WORKFLOWS[target]) throw new Error(`${workflow} is not ${target}'s publish workflow`);
  };
  return {
    d1: async (sql: string): Promise<D1Answer> => {
      const args = [...d1Args(target), "--json", "--command", sql];
      const productionRead = target === "production" && isReadOnlySql(sql);
      if (productionRead) assertProductionReadCap(sql);
      const g = productionRead ? guardOf(lock.guard) : null;
      let out: string;
      try {
        out = g
          ? await runLockedReadAsync({ ...g, wrangler: [process.execPath, ...base] }, args, (command, a) => exec(command, a, env), {
              wait: lock.wait,
              log: lock.log,
              interrupted: lock.interrupted,
            })
          : await exec(process.execPath, [...base, ...args.slice(1)], env);
      } catch (err) {
        // A stop at the time limit is final: its message says so, and it is never sent again.
        if (err instanceof D1CommandError || err instanceof D1ReadInterrupted) throw new Error(err.message);
        throw new Error(`wrangler d1 execute failed ${failureText(err)}`);
      }
      const start = out.search(/[[{]/);
      if (start < 0) throw new Error(`wrangler produced no JSON output: ${out.slice(0, 200)}`);
      const parsed = JSON.parse(out.slice(start)) as Array<{ results?: Record<string, unknown>[]; meta?: { changes?: unknown } }>;
      const changes = parsed[0]?.meta?.changes;
      return { results: parsed[0]?.results ?? [], changes: typeof changes === "number" ? changes : null };
    },
    trigger: async (workflow: string, params: string, id: string): Promise<string> => {
      own(workflow);
      const args = [...base, "workflows", "trigger", workflow, params, "--id", id, ...envFlags];
      try {
        return await exec(process.execPath, args, env);
      } catch (err) {
        throw new Error(failureText(err));
      }
    },
    describe: async (workflow: string, id: string): Promise<"exists" | "absent" | "unknown"> => {
      own(workflow);
      if (!id) throw new Error("describe needs the instance id");
      const args = [...base, "workflows", "instances", "describe", workflow, id, ...envFlags];
      try {
        await exec(process.execPath, args, env);
        return "exists";
      } catch (err) {
        return INSTANCE_ABSENT.test(rawOutput(err)) ? "absent" : "unknown";
      }
    },
  };
}

// @version v0.11.1
