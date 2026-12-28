/**
 * Tests — the deploy scripts choose the environment at build time
 *
 * This suite checks that the deploy scripts choose the environment at
 * build time. A production build records no target environment, so
 * wrangler ignores `--env` when it deploys that build and `npm run deploy
 * -- --env staging` would deploy the production Worker. The suite checks
 * that `deploy` and `deploy:staging` both go through scripts/deploy.mjs
 * with their target named, and that the script refuses, before it builds
 * anything, an `--env` flag, a production deploy while `CLOUDFLARE_ENV` is
 * set, and every wrangler flag outside its allowlist — `--name`,
 * `-c`/`--config`, `--cwd` and `--script` would each deploy a
 * configuration or Worker other than the one it checks.
 *
 * The migrations gate runs the script for real against a copy of it in a
 * temporary directory, with a stub `npm` on PATH that writes the built
 * configuration and a stub wrangler beside it that records each call and
 * prints the `d1 migrations list` output the test chose, or each of a
 * sequence of outputs in turn, so a check that fails and then passes can
 * be run. The waits between attempts are set to zero through
 * FISQUA_DEPLOY_CHECK_WAITS_MS. Nothing reaches Cloudflare.
 *
 * The export-run gate runs the same way: the stub answers each `d1
 * execute` call with the next of the outputs the test chose (by default
 * a count of 0), and the suite checks that the script counts the pending
 * and running export runs on the target's database after the migrations
 * check, deploys only on a count of 0, and refuses on any other count,
 * on a failed query (naming the overload on a 7429) and on output it
 * cannot read.
 *
 * The production read lock: the sandbox holds a stand-in for
 * `scripts/lib/d1-production-lock-run.mjs` that records its arguments and
 * either exits with a code the test chose or runs the command, and a
 * stand-in for wrangler's `cli.js` beside the bin. The suite checks that
 * both production checks go through the helper with runD1's port, time
 * limit, pacing file and gap and run `cli.js`, that a held port is waited
 * for without counting as an attempt, that a check stopped at the time
 * limit refuses at once, and that staging runs the bin with no helper.
 * The real port is never bound here.
 *
 * The preservation hold: with pending migrations the script refuses
 * and names `--apply-migrations`. With the flag, the stub answers each
 * write with the outcome the test chose, and the suite checks that the
 * script runs the checks, applies migration 0147 on its own (`d1
 * execute --file`) when it is pending, sets the hold, applies the
 * migrations, deploys and lifts the hold, in that order, on the
 * target's database with CI=1 and, on staging, `--env staging`, the
 * writes through wrangler's bin; that the hold statement records when
 * and by whom; that a live export run stops it before any write; that
 * a hold statement refused as overloaded is sent again; and that on
 * each failure it stops, leaves the hold as it is, and prints the state
 * of the database and the Worker and the command that lifts the hold.
 * `--lift-hold` sends the lift alone, with no build, check or deploy.
 * With nothing pending, the script reads the hold after the checks
 * (through the read lock on production) and refuses to deploy while it
 * is on, saying since when and by whom and naming the lift; a read that
 * fails is sent again, and one it cannot read refuses. `--message`
 * takes the next argument as its value whatever it looks like, and
 * hands it to wrangler as `--message=<value>`. `--resume-held` runs
 * whenever the hold is on: it applies any pending migrations under that
 * hold, deploys, and lifts the generation it found, with no hold
 * statement before the deploy, so after a partial apply it finishes the
 * sequence without the hold ever being lifted in between; it is refused
 * when the hold is off. Every failure after the hold is set names
 * `--resume-held`, and none names a lift followed by an apply; a hold
 * is stated as `set by <who> at <time>`. Every failure message is run
 * against the state it leaves: each deploy command it names, run in that
 * state, succeeds.
 *
 * @version v0.12.0
 */
import { afterEach, describe, it, expect } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  LOCK_BUSY_EXIT,
  LOCK_POLL_MS,
  LOCK_TIMEOUT_EXIT,
  PRODUCTION_ATTEMPT_TIMEOUT_MS,
  PRODUCTION_LOCK_PORT,
  PRODUCTION_READ_GAP_MS,
} from "../../scripts/lib/d1-cli";

const root = fileURLToPath(new URL("../..", import.meta.url));
const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { scripts: Record<string, string> };
const script = fileURLToPath(new URL("../../scripts/deploy.mjs", import.meta.url));

function runDeploy(args: string[], env: Record<string, string | undefined> = {}) {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) if (v !== undefined) childEnv[k] = v;
  if (env.CLOUDFLARE_ENV === undefined) delete childEnv.CLOUDFLARE_ENV;
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: childEnv as NodeJS.ProcessEnv, cwd: root });
}

describe("deploy scripts in package.json", () => {
  it("deploys production through scripts/deploy.mjs", () => {
    expect(pkg.scripts.deploy).toBe("node scripts/deploy.mjs production");
  });

  it("deploys staging through scripts/deploy.mjs", () => {
    expect(pkg.scripts["deploy:staging"]).toBe("node scripts/deploy.mjs staging");
  });
});

describe("scripts/deploy.mjs refusals", () => {
  it.each([["--env", "staging"], ["--env=staging"], ["-e", "staging"]])("refuses %s", (...flag) => {
    const r = runDeploy(["production", ...flag]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("deploy:staging");
    expect(r.stdout).not.toContain("react-router build");
  });

  it("refuses a production deploy while CLOUDFLARE_ENV is set", () => {
    const r = runDeploy(["production"], { CLOUDFLARE_ENV: "staging" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CLOUDFLARE_ENV=staging");
  });

  it.each([
    ["--name", "fisqua"],
    ["--name=fisqua"],
    ["-c", "wrangler.jsonc"],
    ["--config", "wrangler.jsonc"],
    ["--cwd", ".."],
    ["--script", "other.js"],
  ])("refuses %s on a staging deploy", (...flag) => {
    const r = runDeploy(["staging", ...flag]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing");
    expect(r.stdout).not.toContain("react-router build");
  });

  it.each(["WRANGLER_CI_OVERRIDE_NAME", "WRANGLER_CI_MATCH_TAG", "WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST"])(
    "refuses a staging deploy while %s is set",
    (name) => {
      const r = runDeploy(["staging"], { [name]: "fisqua" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(name);
      expect(r.stdout).not.toContain("react-router build");
    },
  );

  it("refuses --message without a value", () => {
    const r = runDeploy(["staging", "--message"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--message needs a value");
  });

  it("deploys the checked file and Worker name, with no dotenv files and an allowlisted environment", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('[wranglerBin, "deploy", "-c", builtPath, "--name", spec.workerName, "--env-file", "/dev/null", ...passthrough]');
    expect(source).toContain("env: /** @type {NodeJS.ProcessEnv} */ (wranglerEnv)");
    expect(source).not.toMatch(/"npx", \["wrangler"/);
    const allow = source.slice(source.indexOf("const WRANGLER_ENV_ALLOWLIST"), source.indexOf("];", source.indexOf("const WRANGLER_ENV_ALLOWLIST")));
    expect(allow).not.toMatch(/"WRANGLER_/);
    expect(allow).not.toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(source).toContain("built.account_id !== ACCOUNT_ID");
  });

  it("refuses an unknown target", () => {
    const r = runDeploy(["preview"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('"production" or "staging"');
  });
});

/** What the stub wrangler does for `d1 migrations list`. */
type Listing = { stdout: string; status: number; stderr?: string; auto?: true };
/** A hold statement or read the stub answers from the hold row it keeps, as D1 would. */
const AUTO: Listing = { stdout: "", status: 0, auto: true };
/** The hold's row, as the stub keeps it. */
type HoldState = { held: number; generation: number; changed_at: number; changed_by: string } | null;

const NONE_PENDING: Listing = {
  stdout: "Resource location: remote\n\n\u2705 No migrations to apply!\n",
  status: 0,
};
const TWO_PENDING: Listing = {
  stdout:
    "Resource location: remote\n\nMigrations to be applied:\n" +
    "\u250c\u2500\u2500\u2510\n\u2502 Name \u2502\n" +
    "\u2502 0120_institution_records_licence_citations.sql \u2502\n" +
    "\u2502 0121_repository_credit_statements.sql \u2502\n\u2514\u2500\u2500\u2518\n",
  status: 0,
};

/** What the stub wrangler prints for `d1 execute --json` with the export-run count `n`. */
function exportRuns(live: number, stale = 0): Listing {
  return {
    stdout: JSON.stringify([{ results: [{ live, stale }], success: true, meta: { served_by: "test" } }], null, 2) + "\n",
    status: 0,
  };
}
const NO_EXPORT_RUNS = exportRuns(0);

/** Wrangler's answer, with --json, when D1 refuses the query as overloaded. */
const OVERLOADED: Listing = {
  stdout: JSON.stringify({
    error: {
      text: "A request to the Cloudflare API failed.",
      notes: [{ text: "D1 DB is overloaded. Too many resources consumed within a 10 second window. [code: 7429]" }],
    },
  }) + "\n",
  status: 1,
};

/** What the stub wrangler answers a write with: `d1 migrations apply`, `d1 execute --file`, the hold statement, `deploy`. */
type Writes = {
  apply?: Listing | Listing[];
  file?: Listing | Listing[];
  hold?: Listing | Listing[];
  deploy?: Listing | Listing[];
  /** What a read of the hold answers: one listing of a row (or none) is the hold's starting state; a sequence is read as given. */
  holdRead?: Listing | Listing[];
  /** The hold's starting state, when `holdRead` does not give it. */
  holdState?: HoldState;
};
const APPLIED: Listing = { stdout: "Migrations applied.\n", status: 0 };
const EXECUTED: Listing = { stdout: JSON.stringify([{ results: [], success: true, meta: {} }]) + "\n", status: 0 };
const DEPLOYED: Listing = { stdout: "Deployed.\n", status: 0 };
/** The read of the hold with the row `row`, or with no row. Passed alone as `holdRead`, it is the hold's starting state. */
function holdRow(row?: { held: number; generation?: number; changed_at: number; changed_by: string }): Listing {
  const full = row ? { generation: 3, ...row } : undefined;
  return { stdout: JSON.stringify([{ results: full ? [full] : [], success: true, meta: {} }]) + "\n", status: 0 };
}
/** The hold row a read listing gives, or undefined when it is not a read of one row or none. */
function holdStateOf(listing: Listing): HoldState | undefined {
  if (listing.status !== 0 || listing.auto) return undefined;
  try {
    const parsed = JSON.parse(listing.stdout) as Array<{ results: HoldState[] }>;
    const rows = parsed[0]?.results;
    return Array.isArray(rows) && rows.length <= 1 ? rows[0] ?? null : undefined;
  } catch {
    return undefined;
  }
}
const HOLD_OFF = holdRow();
const HELD_AT = Date.UTC(2026, 11, 8, 14, 30, 0);
const HOLD_ON = holdRow({ held: 1, changed_at: HELD_AT, changed_by: "deploy:alice" });
const FAILED: Listing = { stdout: "", stderr: "\u2718 [ERROR] something went wrong\n", status: 1 };
const HOLD_MIGRATION = "0147_preservation_hold.sql";
const PENDING_WITH_HOLD: Listing = {
  stdout:
    "Resource location: remote\n\nMigrations to be applied:\n" +
    "\u2502 0146_preservation_copy_namespace.sql \u2502\n\u2502 0147_preservation_hold.sql \u2502\n",
  status: 0,
};

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs a copy of scripts/deploy.mjs in a temporary tree with stub `npm`
 * and wrangler binaries, and returns the result with the wrangler calls.
 */
function runGated(
  target: "production" | "staging",
  listing: Listing | Listing[],
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = { FISQUA_DEPLOY_CHECK_WAITS_MS: "0,0" },
  exportCount: Listing | Listing[] = NO_EXPORT_RUNS,
  helperExits: number[] = [],
  writes: Writes = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "fisqua-deploy-gate-"));
  sandboxes.push(dir);
  mkdirSync(join(dir, "scripts"));
  copyFileSync(script, join(dir, "scripts/deploy.mjs"));
  writeFileSync(join(dir, "wrangler.jsonc"), "{}\n");
  writeFileSync(join(dir, "listing.json"), JSON.stringify(listing));
  writeFileSync(join(dir, "export-count.json"), JSON.stringify(exportCount));
  writeFileSync(join(dir, "apply.json"), JSON.stringify(writes.apply ?? APPLIED));
  writeFileSync(join(dir, "file.json"), JSON.stringify(writes.file ?? EXECUTED));
  writeFileSync(join(dir, "hold.json"), JSON.stringify(writes.hold ?? AUTO));
  writeFileSync(join(dir, "deploy.json"), JSON.stringify(writes.deploy ?? DEPLOYED));
  // A single read with a row (or none) is the hold's starting state; reads and writes then answer from it.
  const start = !Array.isArray(writes.holdRead) && writes.holdRead !== undefined ? holdStateOf(writes.holdRead) : undefined;
  writeFileSync(join(dir, "holdread.json"), JSON.stringify(start !== undefined || writes.holdRead === undefined ? AUTO : writes.holdRead));
  writeFileSync(join(dir, "hold-state.json"), JSON.stringify(start ?? writes.holdState ?? null));
  mkdirSync(join(dir, "drizzle"));
  writeFileSync(join(dir, "drizzle", HOLD_MIGRATION), "CREATE TABLE IF NOT EXISTS preservation_hold (id INTEGER);\n");

  mkdirSync(join(dir, "bin"));
  const npmStub = join(dir, "bin/npm");
  writeFileSync(
    npmStub,
    `#!${process.execPath}
const { mkdirSync, writeFileSync } = require("node:fs");
const out = ${JSON.stringify(join(dir, "build/server"))};
mkdirSync(out, { recursive: true });
const staging = process.env.CLOUDFLARE_ENV === "staging";
writeFileSync(out + "/wrangler.json", JSON.stringify({
  account_id: "492ecadf9e992aecb0553ec14ebf90c7",
  name: staging ? "fisqua-staging" : "fisqua",
}));
`,
  );
  chmodSync(npmStub, 0o755);

  mkdirSync(join(dir, "scripts/lib"));
  writeFileSync(join(dir, "helper.json"), JSON.stringify(helperExits));
  // A stand-in for the production read lock helper: records its arguments, exits with the next of
  // the codes the test chose without running anything, and otherwise runs the command it was given.
  writeFileSync(
    join(dir, "scripts/lib/d1-production-lock-run.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const argv = process.argv.slice(2);
const log = ${JSON.stringify(join(dir, "helper.log"))};
appendFileSync(log, JSON.stringify(argv) + "\\n");
const n = readFileSync(log, "utf8").trim().split("\\n").length;
const exits = JSON.parse(readFileSync(${JSON.stringify(join(dir, "helper.json"))}, "utf8"));
if (n <= exits.length) process.exit(exits[n - 1]);
const [, , , , command, ...args] = argv;
const r = spawnSync(command, args, { stdio: "inherit" });
process.exit(r.status ?? 1);
`,
  );

  mkdirSync(join(dir, "node_modules/wrangler/bin"), { recursive: true });
  mkdirSync(join(dir, "node_modules/wrangler/wrangler-dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules/wrangler/package.json"), JSON.stringify({ name: "wrangler", main: "wrangler-dist/cli.js" }));
  const stub = `const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const command = args.includes("--command") ? args[args.indexOf("--command") + 1] : "";
const kind = args[0] === "deploy" ? "deploy"
  : args[1] === "migrations" ? (args[2] === "apply" ? "apply" : "list")
  : args[1] === "execute" ? (args.includes("--file") ? "file" : command.startsWith("SELECT") && command.includes("preservation_hold") ? "holdread" : command.includes("preservation_hold") ? "hold" : "count")
  : "other";
const log = ${JSON.stringify(join(dir, "calls.log"))};
appendFileSync(log, JSON.stringify({ kind, args, ci: process.env.CI, cloudflareEnv: process.env.CLOUDFLARE_ENV, via: require("node:path").basename(__filename) }) + "\\n");
const files = { list: "listing.json", count: "export-count.json", apply: "apply.json", file: "file.json", hold: "hold.json", holdread: "holdread.json", deploy: "deploy.json" };
if (files[kind]) {
  const listings = [].concat(JSON.parse(readFileSync(${JSON.stringify(dir)} + "/" + files[kind], "utf8")));
  const n = readFileSync(log, "utf8").split("\\n").filter((l) => l.startsWith('{"kind":"' + kind + '"')).length;
  let listing = listings[Math.min(n, listings.length) - 1];
  if (listing.auto) {
    // The hold row, kept between calls: a read returns it, a set takes it on only while it is off, a lift only at its generation.
    const stateFile = ${JSON.stringify(join(dir, "hold-state.json"))};
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    let rows = [];
    if (kind === "holdread") rows = state ? [state] : [];
    else if (command.startsWith("INSERT INTO preservation_hold")) {
      const [, at, by] = command.match(/VALUES \\(1, 1, 1, (\\d+), '([^']*)'\\)/);
      if (!state || state.held === 0) {
        const next = { held: 1, generation: state ? state.generation + 1 : 1, changed_at: Number(at), changed_by: by };
        require("node:fs").writeFileSync(stateFile, JSON.stringify(next));
        rows = [{ generation: next.generation }];
      }
    } else if (command.startsWith("UPDATE preservation_hold")) {
      const [, at, by] = command.match(/changed_at = (\\d+), changed_by = '([^']*)'/);
      const generation = Number(command.match(/generation = (\\d+) RETURNING/)[1]);
      if (state && state.held === 1 && state.generation === generation) {
        require("node:fs").writeFileSync(stateFile, JSON.stringify({ ...state, held: 0, changed_at: Number(at), changed_by: by }));
        rows = [{ generation }];
      }
    }
    listing = { stdout: JSON.stringify([{ results: rows, success: true, meta: {} }]) + "\\n", status: 0 };
  }
  process.stdout.write(listing.stdout);
  if (listing.stderr) process.stderr.write(listing.stderr);
  process.exit(listing.status);
}
`;
  writeFileSync(join(dir, "node_modules/wrangler/bin/wrangler.js"), stub);
  writeFileSync(join(dir, "node_modules/wrangler/wrangler-dist/cli.js"), stub);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("WRANGLER_CI_")) env[k] = v;
  delete env.CLOUDFLARE_ENV;
  env.PATH = `${join(dir, "bin")}:${env.PATH ?? ""}`;
  env.XDG_CACHE_HOME = join(dir, "cache");
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [join(dir, "scripts/deploy.mjs"), target, ...extraArgs], {
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    cwd: dir,
  });
  const log = join(dir, "calls.log");
  const calls = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call)
    : [];
  const helperLog = join(dir, "helper.log");
  const helperCalls = existsSync(helperLog)
    ? readFileSync(helperLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[])
    : [];
  return { ...r, calls, helperCalls, dir };
}

type Call = { kind: string; args: string[]; ci?: string; cloudflareEnv?: string; via?: string };
const deployCalls = (calls: Call[]) => calls.filter((c) => c.kind === "deploy");
const listCalls = (calls: Call[]) => calls.filter((c) => c.kind === "list");
const countCalls = (calls: Call[]) => calls.filter((c) => c.kind === "count");
const applyCalls = (calls: Call[]) => calls.filter((c) => c.kind === "apply");
const fileCalls = (calls: Call[]) => calls.filter((c) => c.kind === "file");
const holdCalls = (calls: Call[]) => calls.filter((c) => c.kind === "hold");
const holdReadCalls = (calls: Call[]) => calls.filter((c) => c.kind === "holdread");
/** The value a hold statement writes to `held`: 1 sets the hold, 0 lifts it. */
const heldOf = (c: Call) => (c.args[c.args.indexOf("--command") + 1].startsWith("INSERT") ? "1" : "0");

describe("scripts/deploy.mjs refuses to deploy over unapplied migrations", () => {
  it("refuses while migrations are pending, names them and gives the command to apply them", () => {
    const r = runGated("production", TWO_PENDING);
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("0120_institution_records_licence_citations.sql");
    expect(r.stderr).toContain("0121_repository_credit_statements.sql");
    expect(r.stderr).toContain("--apply-migrations");
    expect([applyCalls(r.calls), fileCalls(r.calls), holdCalls(r.calls)]).toEqual([[], [], []]);
  });

  it("deploys when no migration is pending", () => {
    const r = runGated("production", NONE_PENDING);
    expect(r.status).toBe(0);
    const lists = listCalls(r.calls);
    expect(lists).toHaveLength(1);
    expect(lists[0].args.slice(0, 5)).toEqual(["d1", "migrations", "list", "fisqua-db", "--remote"]);
    expect(lists[0].args).toContain("--env-file");
    expect(lists[0].args).not.toContain("--env");
    expect(lists[0].ci).toBe("1");
    expect(deployCalls(r.calls)).toHaveLength(1);
  });

  it("checks before it deploys", () => {
    const r = runGated("production", NONE_PENDING);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread", "deploy"]);
  });

  it.each([
    ["empty output", { stdout: "", status: 0 }],
    ["an unknown message", { stdout: "Something else happened\n", status: 0 }],
    ["a pending list with no names", { stdout: "Migrations to be applied:\n\u250c\u2510\n", status: 0 }],
    ["both messages", { stdout: "\u2705 No migrations to apply!\nMigrations to be applied:\n0121_x.sql\n", status: 0 }],
  ])("refuses when the output cannot be classified (%s)", (_label, listing) => {
    const r = runGated("production", listing);
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("could not tell");
  });

  it("refuses when the check fails, even if the output looks clean", () => {
    const r = runGated("production", { stdout: NONE_PENDING.stdout, status: 1 });
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("exited with status 1");
  });

  it("checks the staging database with the staging environment", () => {
    const r = runGated("staging", NONE_PENDING);
    expect(r.status).toBe(0);
    const [list] = listCalls(r.calls);
    expect(list.args.slice(0, 5)).toEqual(["d1", "migrations", "list", "fisqua-staging-db", "--remote"]);
    expect(list.args.join(" ")).toContain("--env staging");
    expect(list.cloudflareEnv).toBe("staging");
    expect(deployCalls(r.calls)).toHaveLength(1);
  });

  it("names the staging command when staging has pending migrations", () => {
    const r = runGated("staging", TWO_PENDING);
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("npm run deploy:staging -- --apply-migrations");
  });

  it("runs the check on a dry run and refuses there too", () => {
    const r = runGated("production", TWO_PENDING, ["--dry-run"]);
    expect(r.status).toBe(1);
    expect(listCalls(r.calls)).toHaveLength(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
  });

  it("has no flag that skips the check", () => {
    for (const flag of ["--skip-migrations-check", "--force", "--no-check"]) {
      const r = runGated("production", TWO_PENDING, [flag]);
      expect(r.status).toBe(1);
      expect(r.calls).toHaveLength(0);
    }
  });
});

/** Wrangler's answer when the account check fails, which a later attempt can pass. */
const NOT_AUTHORIZED: Listing = {
  stdout: "",
  stderr: "\u2718 [ERROR] A request to the Cloudflare API failed. account not valid or not authorized [code: 7403]\n",
  status: 1,
};

describe("scripts/deploy.mjs checks the migrations again when the check fails", () => {
  it("deploys when the check fails twice and then passes, printing wrangler's error each time", () => {
    const r = runGated("production", [NOT_AUTHORIZED, NOT_AUTHORIZED, NONE_PENDING]);
    expect(r.status).toBe(0);
    expect(listCalls(r.calls)).toHaveLength(3);
    expect(deployCalls(r.calls)).toHaveLength(1);
    expect(r.stderr.match(/code: 7403/g)).toHaveLength(2);
    expect(r.stderr).toContain("checking again");
  });

  it("refuses after three failed checks and deploys nothing", () => {
    const r = runGated("production", [NOT_AUTHORIZED, NOT_AUTHORIZED, NOT_AUTHORIZED, NONE_PENDING]);
    expect(r.status).toBe(1);
    expect(listCalls(r.calls)).toHaveLength(3);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr.match(/code: 7403/g)).toHaveLength(3);
    expect(r.stderr).toContain("exited with status 1");
    expect(r.stderr).toContain("nothing was deployed");
  });

  it("checks again when the output cannot be read", () => {
    const r = runGated("production", [{ stdout: "", status: 0 }, NONE_PENDING]);
    expect(r.status).toBe(0);
    expect(listCalls(r.calls)).toHaveLength(2);
    expect(deployCalls(r.calls)).toHaveLength(1);
  });

  it("does not check again when migrations are pending", () => {
    const r = runGated("production", [TWO_PENDING, NONE_PENDING]);
    expect(r.status).toBe(1);
    expect(listCalls(r.calls)).toHaveLength(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
  });

  it("waits 20 s and then 60 s between attempts unless told otherwise", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("const DEFAULT_CHECK_WAITS_MS = [20_000, 60_000];");
  });

  it("refuses waits it cannot read", () => {
    const r = runGated("production", NONE_PENDING, [], { FISQUA_DEPLOY_CHECK_WAITS_MS: "soon" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("FISQUA_DEPLOY_CHECK_WAITS_MS");
    expect(deployCalls(r.calls)).toHaveLength(0);
  });
});

describe("scripts/deploy.mjs refuses to deploy while an export run is pending or running", () => {
  it("counts the pending and running export runs on the target database after the migrations check", () => {
    const r = runGated("production", NONE_PENDING);
    expect(r.status).toBe(0);
    const counts = countCalls(r.calls);
    expect(counts).toHaveLength(1);
    expect(counts[0].args.slice(0, 4)).toEqual(["d1", "execute", "fisqua-db", "--remote"]);
    expect(counts[0].args).toContain("--json");
    expect(counts[0].args).toContain("--env-file");
    expect(counts[0].args).not.toContain("--env");
    const command = counts[0].args[counts[0].args.indexOf("--command") + 1];
    const match = command.match(
      /^SELECT COALESCE\(SUM\(CASE WHEN COALESCE\(last_heartbeat_at, started_at, created_at\) > (\d+) THEN 1 ELSE 0 END\), 0\) AS live, COALESCE\(SUM\(CASE WHEN COALESCE\(last_heartbeat_at, started_at, created_at\) > \1 THEN 0 ELSE 1 END\), 0\) AS stale FROM export_runs WHERE status IN \('pending', 'running'\)$/,
    );
    expect(match).not.toBeNull();
    // The cutoff is the publish route's window back from the moment of the check.
    const cutoff = Number(match![1]);
    expect(Math.abs(Date.now() - PUBLISH_STALE_AFTER_MS - cutoff)).toBeLessThan(60_000);
    expect(counts[0].ci).toBe("1");
    expect(deployCalls(r.calls)).toHaveLength(1);
  });

  it("counts on the staging database with the staging environment", () => {
    const r = runGated("staging", NONE_PENDING);
    expect(r.status).toBe(0);
    const [count] = countCalls(r.calls);
    expect(count.args.slice(0, 4)).toEqual(["d1", "execute", "fisqua-staging-db", "--remote"]);
    expect(count.args.join(" ")).toContain("--env staging");
    expect(count.cloudflareEnv).toBe("staging");
  });

  it("refuses while export runs are pending or running, and does not count again", () => {
    const r = runGated("production", NONE_PENDING, [], undefined, [exportRuns(2), NO_EXPORT_RUNS]);
    expect(r.status).toBe(1);
    expect(countCalls(r.calls)).toHaveLength(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("2 export run(s) pending or running on fisqua-db");
    expect(r.stderr).toContain("nothing was deployed");
  });

  it("prints wrangler's raw answer and the reason in one line when it refuses", () => {
    const counted = runGated("production", NONE_PENDING, [], undefined, exportRuns(3));
    expect(counted.stdout).toContain('"live": 3');
    const reason = counted.stderr.split("\n").filter((l) => l.startsWith("deploy: "));
    expect(reason).toHaveLength(1);
    expect(reason[0]).toContain("3 export run(s) pending or running on fisqua-db, so nothing was deployed");

    const refused = runGated("production", NONE_PENDING, [], undefined, [OVERLOADED, OVERLOADED, OVERLOADED]);
    expect(refused.stdout).toContain("[code: 7429]");
    const final = refused.stderr.split("\n").filter((l) => l.startsWith("deploy: ")).at(-1);
    expect(final).toMatch(/because D1 is overloaded \(7429\).*nothing was deployed\.$/);
  });

  it("ignores stale runs by the publish route's rule, says how many, and deploys", () => {
    const r = runGated("production", NONE_PENDING, [], undefined, exportRuns(0, 2));
    expect(r.status).toBe(0);
    expect(deployCalls(r.calls)).toHaveLength(1);
    expect(r.stderr).toContain("ignored 2 stale export run(s) on fisqua-db");
  });

  it("refuses on a live run even when stale runs are ignored", () => {
    const r = runGated("production", NONE_PENDING, [], undefined, exportRuns(1, 4));
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("ignored 4 stale export run(s) on fisqua-db");
    expect(r.stderr).toContain("1 export run(s) pending or running on fisqua-db");
  });

  it("states that an export started after the check is not fenced", () => {
    const header = readFileSync(script, "utf8").split("*/")[0].replace(/\n\s*\*\s*/g, " ");
    expect(header).toMatch(/export run started between this check and the deploy is not fenced/);
  });

  it("refuses on staging too", () => {
    const r = runGated("staging", NONE_PENDING, [], undefined, exportRuns(1));
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("1 export run(s) pending or running on fisqua-staging-db");
  });

  it("refuses when the count stays refused as overloaded, and says so", () => {
    const r = runGated("production", NONE_PENDING, [], undefined, [OVERLOADED, OVERLOADED, OVERLOADED]);
    expect(r.status).toBe(1);
    expect(countCalls(r.calls)).toHaveLength(3);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("D1 is overloaded (7429)");
    expect(r.stderr).toContain("nothing was deployed");
  });

  it("deploys when the count fails and then answers 0", () => {
    const r = runGated("production", NONE_PENDING, [], undefined, [OVERLOADED, NO_EXPORT_RUNS]);
    expect(r.status).toBe(0);
    expect(countCalls(r.calls)).toHaveLength(2);
    expect(deployCalls(r.calls)).toHaveLength(1);
    expect(r.stderr).toContain("checking again");
  });

  it.each([
    ["empty output", { stdout: "", status: 0 }],
    ["text that is not JSON", { stdout: "n\n0\n", status: 0 }],
    ["no results", { stdout: JSON.stringify([{ results: [], success: true }]), status: 0 }],
    ["a count that is not a number", { stdout: JSON.stringify([{ results: [{ live: "0", stale: 0 }], success: true }]), status: 0 }],
    ["no stale count", { stdout: JSON.stringify([{ results: [{ live: 0 }], success: true }]), status: 0 }],
    ["the old single count", { stdout: JSON.stringify([{ results: [{ n: 0 }], success: true }]), status: 0 }],
    ["an unsuccessful result", { stdout: JSON.stringify([{ results: [{ live: 0, stale: 0 }], success: false }]), status: 0 }],
  ])("refuses when the output cannot be read (%s)", (_label, output) => {
    const r = runGated("production", NONE_PENDING, [], undefined, output);
    expect(r.status).toBe(1);
    expect(countCalls(r.calls)).toHaveLength(3);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("could not read");
  });

  it("refuses when the query fails for another reason", () => {
    const failed: Listing = { stdout: "", stderr: "\u2718 [ERROR] no such table: export_runs\n", status: 1 };
    const r = runGated("production", NONE_PENDING, [], undefined, failed);
    expect(r.status).toBe(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
    expect(r.stderr).toContain("exited with status 1");
    expect(r.stderr).not.toContain("overloaded");
  });

  it("does not count when migrations are pending", () => {
    const r = runGated("production", TWO_PENDING);
    expect(r.status).toBe(1);
    expect(countCalls(r.calls)).toHaveLength(0);
  });

  it("runs the count on a dry run and refuses there too", () => {
    const r = runGated("production", NONE_PENDING, ["--dry-run"], undefined, exportRuns(1));
    expect(r.status).toBe(1);
    expect(countCalls(r.calls)).toHaveLength(1);
    expect(deployCalls(r.calls)).toHaveLength(0);
  });
});

describe("scripts/deploy.mjs reads production D1 through the production read lock", () => {
  it("runs every production check through the lock helper, on its port, time limit, pacing file and gap", () => {
    const r = runGated("production", NONE_PENDING);
    expect(r.status).toBe(0);
    expect(r.helperCalls).toHaveLength(3);
    const cli = join(realpathSync(r.dir), "node_modules/wrangler/wrangler-dist/cli.js");
    for (const call of r.helperCalls) {
      expect(call.slice(0, 4)).toEqual([
        String(PRODUCTION_LOCK_PORT),
        String(PRODUCTION_ATTEMPT_TIMEOUT_MS),
        join(r.dir, "cache/fisqua/d1-production.last"),
        String(PRODUCTION_READ_GAP_MS),
      ]);
      expect(call.slice(4, 8)).toEqual([process.execPath, "--no-warnings", "--experimental-vm-modules", cli]);
    }
    expect(r.helperCalls.map((c) => c.slice(8, 11).join(" "))).toEqual(["d1 migrations list", "d1 execute fisqua-db", "d1 execute fisqua-db"]);
    expect(holdReadCalls(r.calls)[0].via).toBe("cli.js");
    // wrangler's cli.js runs the reads, so the helper's socket reaches the process that sends them.
    expect(listCalls(r.calls)[0].via).toBe("cli.js");
    expect(countCalls(r.calls)[0].via).toBe("cli.js");
    expect(deployCalls(r.calls)[0].via).toBe("wrangler.js");
  });

  it("waits while another process holds the read lock, and does not count the wait as an attempt", () => {
    const r = runGated("production", NONE_PENDING, [], { FISQUA_DEPLOY_CHECK_WAITS_MS: "0,0" }, NO_EXPORT_RUNS, [75, 75, 75]);
    expect(r.status).toBe(0);
    expect(r.helperCalls).toHaveLength(6);
    expect(listCalls(r.calls)).toHaveLength(1);
    expect(r.stderr.match(/another process is reading production D1/gi)).toHaveLength(1);
    expect(deployCalls(r.calls)).toHaveLength(1);
  });

  it("refuses when a production check runs past the time limit, and does not run it again", () => {
    const r = runGated("production", NONE_PENDING, [], { FISQUA_DEPLOY_CHECK_WAITS_MS: "0,0" }, NO_EXPORT_RUNS, [124]);
    expect(r.status).toBe(1);
    expect(r.helperCalls).toHaveLength(1);
    expect(r.stderr).toMatch(/time limit/);
    expect(r.stderr).toContain("nothing was deployed");
    expect(deployCalls(r.calls)).toHaveLength(0);
  });

  it("leaves staging alone: no helper, wrangler's bin as before", () => {
    const r = runGated("staging", NONE_PENDING);
    expect(r.status).toBe(0);
    expect(r.helperCalls).toHaveLength(0);
    for (const c of r.calls) expect(c.via).toBe("wrangler.js");
  });

  it("uses the read lock's values that runD1 uses", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('new URL("./lib/d1-production-lock-run.mjs", import.meta.url)');
    expect(source).toContain(`const PRODUCTION_LOCK_PORT = ${PRODUCTION_LOCK_PORT};`);
    expect(PRODUCTION_LOCK_PORT).toBe(47393);
    expect(LOCK_BUSY_EXIT).toBe(75);
    expect(LOCK_TIMEOUT_EXIT).toBe(124);
    expect(LOCK_POLL_MS).toBe(1000);
  });
});

/** The script's last message: from its last line of its own to the end, the commands it names included. */
const said = (stderr: string) => stderr.slice(Math.max(0, stderr.lastIndexOf("deploy: ")));

describe("scripts/deploy.mjs --apply-migrations holds preservation while it applies the migrations", () => {
  it("checks, sets the hold, applies, deploys and lifts the hold, in that order", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"]);
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "apply", "deploy", "hold"]);
    expect(holdCalls(r.calls).map(heldOf)).toEqual(["1", "0"]);
    const [apply] = applyCalls(r.calls);
    expect(apply.args.slice(0, 5)).toEqual(["d1", "migrations", "apply", "fisqua-db", "--remote"]);
    expect(apply.args).toContain("--env-file");
    expect(apply.args).not.toContain("--env");
    expect(apply.ci).toBe("1");
    for (const c of holdCalls(r.calls)) {
      expect(c.args.slice(0, 4)).toEqual(["d1", "execute", "fisqua-db", "--remote"]);
      expect(c.ci).toBe("1");
    }
    // Writes run wrangler's bin, not the read lock's helper.
    expect(r.helperCalls.map((c) => c.slice(8, 11).join(" "))).toEqual(["d1 migrations list", "d1 execute fisqua-db"]);
    for (const c of [...applyCalls(r.calls), ...holdCalls(r.calls)]) expect(c.via).toBe("wrangler.js");
    expect(deployCalls(r.calls)[0].args).not.toContain("--apply-migrations");
  });

  it("records when the hold changed and who changed it", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], { FISQUA_DEPLOY_CHECK_WAITS_MS: "0,0", USER: "alice" });
    const [set, lift] = holdCalls(r.calls).map((c) => c.args[c.args.indexOf("--command") + 1]);
    expect(set).toMatch(/^INSERT INTO preservation_hold \(id, held, generation, changed_at, changed_by\) VALUES \(1, 1, 1, \d{13}, 'deploy:alice'\) ON CONFLICT .* WHERE preservation_hold\.held = 0 RETURNING generation$/);
    // It lifts the generation it set, and no other.
    expect(lift).toMatch(/^UPDATE preservation_hold SET held = 0, changed_at = \d{13}, changed_by = 'deploy:alice' WHERE id = 1 AND held = 1 AND generation = 1 RETURNING generation$/);
  });

  it("applies migration 0147 on its own before it sets the hold, when it is pending", () => {
    const r = runGated("production", PENDING_WITH_HOLD, ["--apply-migrations"]);
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "file", "hold", "apply", "deploy", "hold"]);
    const [file] = fileCalls(r.calls);
    expect(file.args.slice(0, 4)).toEqual(["d1", "execute", "fisqua-db", "--remote"]);
    expect(file.args[file.args.indexOf("--file") + 1]).toBe(join(realpathSync(r.dir), "drizzle", HOLD_MIGRATION));
    expect(file.ci).toBe("1");
    expect(file.via).toBe("wrangler.js");
  });

  it("runs the same sequence on staging, against its database with --env staging", () => {
    const r = runGated("staging", PENDING_WITH_HOLD, ["--apply-migrations"]);
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "file", "hold", "apply", "deploy", "hold"]);
    for (const c of r.calls.filter((c) => c.kind !== "deploy")) {
      expect(c.args[1] === "migrations" ? c.args[3] : c.args[2]).toBe("fisqua-staging-db");
      expect(c.args.join(" ")).toContain("--env staging");
      expect(c.cloudflareEnv).toBe("staging");
    }
    expect(r.helperCalls).toHaveLength(0);
  });

  it("deploys with no hold when nothing is pending", () => {
    const r = runGated("production", NONE_PENDING, ["--apply-migrations"]);
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread", "deploy"]);
  });

  it("sets no hold and applies nothing while an export run is live", () => {
    const r = runGated("production", PENDING_WITH_HOLD, ["--apply-migrations"], undefined, exportRuns(1));
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count"]);
    expect(r.stderr).toContain("1 export run(s) pending or running on fisqua-db");
  });

  it("refuses --apply-migrations on a dry run before it builds", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations", "--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(r.stderr).toContain("--dry-run");
  });

  it("leaves the hold off and deploys nothing when migration 0147 cannot be applied", () => {
    const r = runGated("production", PENDING_WITH_HOLD, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { file: [FAILED, FAILED, FAILED] });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "file", "file", "file"]);
    expect(said(r.stderr)).toContain("the hold was not set");
    expect(said(r.stderr)).toContain("nothing was deployed");
  });

  it("sets the hold again after a refusal as overloaded, and says so when it cannot", () => {
    const again = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { hold: [OVERLOADED, AUTO] });
    expect(again.status).toBe(0);
    expect(again.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "hold", "apply", "deploy", "hold"]);

    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { hold: [OVERLOADED, OVERLOADED, OVERLOADED] });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "hold", "hold"]);
    const out = said(r.stderr);
    expect(out).toContain("D1 is overloaded (7429)");
    expect(out).toContain("the hold may be set");
    expect(out).toContain("no migration was applied");
    expect(out).toContain("nothing was deployed");
    expect(out).toContain("npm run deploy -- --resume-held");
    expect(out).toContain("npm run deploy -- --apply-migrations");
    expect(out).not.toContain("--lift-hold");
  });

  it("leaves the hold on when the migrations fail, and names --resume-held as the recovery", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { apply: FAILED });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "apply"]);
    const out = said(r.stderr);
    expect(out).toContain("the preservation hold is on");
    expect(out).toContain("some of the migrations may have been applied");
    expect(out).toContain("the previous Worker is still deployed");
    expect(out).toContain("npm run deploy -- --resume-held");
    expect(out).not.toContain("--lift-hold");
  });

  it("leaves the hold on when the deploy fails, and names --resume-held as the recovery", () => {
    const r = runGated("staging", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { deploy: FAILED });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "apply", "deploy"]);
    const out = said(r.stderr);
    expect(out).toContain("the preservation hold is on");
    expect(out).toContain("the migrations were applied");
    expect(out).toContain("the previous Worker is still deployed");
    expect(out).toContain("npm run deploy:staging -- --resume-held");
    expect(out).not.toContain("--lift-hold");
  });

  it("says the hold is still on when it cannot be lifted after the deploy", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], {
      hold: [AUTO, OVERLOADED, OVERLOADED, OVERLOADED],
    });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "apply", "deploy", "hold", "hold", "hold"]);
    const out = said(r.stderr);
    expect(out).toContain("the new Worker is deployed");
    expect(out).toContain("the preservation hold may still be on");
    expect(out).toContain("npm run deploy -- --lift-hold");
  });
});

describe("scripts/deploy.mjs refuses to deploy over a preservation hold left on", () => {
  it("reads the hold after the checks when nothing is pending, and deploys when it is off or has no row", () => {
    for (const holdRead of [HOLD_OFF, holdRow({ held: 0, changed_at: HELD_AT, changed_by: "deploy:alice" })]) {
      const r = runGated("production", NONE_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread", "deploy"]);
      const [read] = holdReadCalls(r.calls);
      expect(read.args.slice(0, 5)).toEqual(["d1", "execute", "fisqua-db", "--remote", "--json"]);
      expect(read.args[read.args.indexOf("--command") + 1]).toBe(
        "SELECT held, generation, changed_at, changed_by FROM preservation_hold WHERE id = 1",
      );
      expect(read.ci).toBe("1");
    }
  });

  it("refuses while the hold is on, saying since when and by whom, and names the lift", () => {
    const r = runGated("production", NONE_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread"]);
    const out = said(r.stderr);
    expect(out).toContain("the preservation hold on fisqua-db is on");
    expect(out).toContain(`set by deploy:alice at ${new Date(HELD_AT).toISOString()}`);
    expect(out).toContain("nothing was deployed");
    expect(out).toContain("npm run deploy -- --lift-hold");
  });

  it("refuses with --apply-migrations and on a dry run too, and on staging names its own lift", () => {
    expect(runGated("production", NONE_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON }).status).toBe(1);
    const dry = runGated("production", NONE_PENDING, ["--dry-run"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(dry.status).toBe(1);
    expect(deployCalls(dry.calls)).toHaveLength(0);
    const r = runGated("staging", NONE_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(1);
    const [read] = holdReadCalls(r.calls);
    expect(read.args.slice(0, 3)).toEqual(["d1", "execute", "fisqua-staging-db"]);
    expect(read.args.join(" ")).toContain("--env staging");
    expect(said(r.stderr)).toContain("npm run deploy:staging -- --lift-hold");
  });

  it("reads the hold again when the read fails, and refuses when it cannot be read", () => {
    const again = runGated("production", NONE_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead: [OVERLOADED, HOLD_OFF] });
    expect(again.status).toBe(0);
    expect(holdReadCalls(again.calls)).toHaveLength(2);
    for (const holdRead of [
      [OVERLOADED, OVERLOADED, OVERLOADED],
      { stdout: "not json\n", status: 0 },
      holdRow({ held: 2, changed_at: HELD_AT, changed_by: "x" }),
    ]) {
      const r = runGated("production", NONE_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead });
      expect(r.status).toBe(1);
      expect(deployCalls(r.calls)).toHaveLength(0);
      expect(said(r.stderr)).toContain("nothing was deployed");
    }
  });

  it("refuses to set a hold that is already on, saying since when and by whom, and applies and deploys nothing", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "holdread"]);
    expect(holdCalls(r.calls).map(heldOf)).toEqual(["1"]);
    const out = said(r.stderr);
    expect(out).toContain("the preservation hold on fisqua-db is already on");
    expect(out).toContain(`set by deploy:alice at ${new Date(HELD_AT).toISOString()}`);
    expect(out).toContain("No migration was applied, and nothing was deployed");
    expect(out).toContain("npm run deploy -- --resume-held");
    expect(out).not.toContain("--lift-hold");
  });

  it("sets the hold one generation on, and lifts that generation", () => {
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], {
      holdState: { held: 0, generation: 6, changed_at: HELD_AT, changed_by: "deploy:alice" },
    });
    expect(r.status).toBe(0);
    const [, lift] = holdCalls(r.calls).map((c) => c.args[c.args.indexOf("--command") + 1]);
    expect(lift).toMatch(/AND generation = 7 RETURNING generation$/);
    expect(said(r.stderr)).toContain("lifted the preservation hold on fisqua-db (generation 7)");
  });

  it("lifts nothing when the hold is at another generation by the time it lifts, and says so", () => {
    // The lift finds no row (another deploy's generation), and the read that follows shows that hold.
    const other = holdRow({ held: 1, generation: 9, changed_at: HELD_AT, changed_by: "deploy:bob" });
    const r = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], {
      hold: [AUTO, EXECUTED],
      holdRead: [other],
    });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "apply", "deploy", "hold", "holdread"]);
    const out = said(r.stderr);
    expect(out).toContain("no longer the one this deploy set (generation 1)");
    expect(out).toContain("on at generation 9");
    expect(out).toContain("set by deploy:bob");
    expect(out).toContain("nothing was lifted");
  });
});

describe("scripts/deploy.mjs refuses pending migrations by the state of the hold", () => {
  it("names --apply-migrations when the hold is off", () => {
    const r = runGated("production", TWO_PENDING);
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "holdread"]);
    expect(namedCommands(r.stderr)).toEqual(["npm run deploy -- --apply-migrations"]);
  });

  it.each(["production", "staging"] as const)("names --resume-held on %s when the hold is on, with who set it and when", (target) => {
    const r = runGated(target, TWO_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "holdread"]);
    const npm = target === "production" ? "npm run deploy" : "npm run deploy:staging";
    expect(namedCommands(r.stderr)).toEqual([`${npm} -- --resume-held`]);
    expect(said(r.stderr)).toContain(`set by deploy:alice at ${new Date(HELD_AT).toISOString()}`);
    expect([applyCalls(r.calls), holdCalls(r.calls), deployCalls(r.calls)]).toEqual([[], [], []]);
  });

  it("does not read the hold when migration 0147 is pending: its table may not exist, so the hold cannot be on", () => {
    const r = runGated("production", PENDING_WITH_HOLD);
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list"]);
    expect(namedCommands(r.stderr)).toEqual(["npm run deploy -- --apply-migrations"]);
  });
});

describe("scripts/deploy.mjs --resume-held", () => {
  it("deploys over the hold when nothing is pending, and then lifts it", () => {
    const r = runGated("production", NONE_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread", "deploy", "hold"]);
    expect(holdCalls(r.calls).map(heldOf)).toEqual(["0"]);
    expect(deployCalls(r.calls)[0].args).not.toContain("--resume-held");
    expect(said(r.stderr)).toContain("lifted the preservation hold on fisqua-db");
  });

  it("runs on staging against its own database, and takes a message", () => {
    const r = runGated("staging", NONE_PENDING, ["--resume-held", "--message", "--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(0);
    expect(deployCalls(r.calls)[0].args.slice(-1)).toEqual(["--message=--resume-held"]);
    expect(holdCalls(r.calls)[0].args.slice(0, 3)).toEqual(["d1", "execute", "fisqua-staging-db"]);
  });

  it("refuses when the hold is off: there is nothing to resume", () => {
    const r = runGated("production", NONE_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_OFF });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread"]);
    expect(said(r.stderr)).toContain("the preservation hold on fisqua-db is off");
  });

  it("after a partial apply, applies the rest under the hold it finds, deploys, and only then lifts that generation", () => {
    // The first run sets the hold (generation 1) and stops part-way through the migrations.
    const first = runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { apply: FAILED });
    expect(first.status).toBe(1);
    expect(first.calls.map((c) => c.kind)).toEqual(["list", "count", "hold", "apply"]);
    expect(namedCommands(first.stderr)).toEqual(["npm run deploy -- --resume-held"]);
    // The second run finds one migration still pending and the first run's hold on.
    const rest: Listing = { stdout: "Migrations to be applied:\n\u2502 0121_repository_credit_statements.sql \u2502\n", status: 0 };
    const r = runGated("production", rest, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], {
      holdState: { held: 1, generation: 1, changed_at: HELD_AT, changed_by: "deploy:alice" },
    });
    expect(r.status).toBe(0);
    // No hold statement before the deploy: the hold is neither set again nor lifted in between.
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread", "apply", "deploy", "hold"]);
    expect(holdCalls(r.calls).map(heldOf)).toEqual(["0"]);
    const lift = holdCalls(r.calls)[0].args[holdCalls(r.calls)[0].args.indexOf("--command") + 1];
    expect(lift).toMatch(/AND generation = 1 RETURNING generation$/);
    const [apply] = applyCalls(r.calls);
    expect(apply.args.slice(0, 5)).toEqual(["d1", "migrations", "apply", "fisqua-db", "--remote"]);
    expect(apply.ci).toBe("1");
    expect(said(r.stderr)).toContain("lifted the preservation hold on fisqua-db (generation 1)");
  });

  it("names --resume-held again when the apply under the found hold fails, and lifts nothing", () => {
    const r = runGated("production", TWO_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON, apply: FAILED });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.kind)).toEqual(["list", "count", "holdread", "apply"]);
    expect(namedCommands(r.stderr)).toEqual(["npm run deploy -- --resume-held"]);
  });

  it("refuses with --apply-migrations, --lift-hold or --dry-run before it builds", () => {
    for (const other of ["--apply-migrations", "--lift-hold", "--dry-run"]) {
      const r = runGated("production", NONE_PENDING, ["--resume-held", other], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
      expect(r.status, other).toBe(1);
      expect(r.calls, other).toHaveLength(0);
    }
  });
});

/** The deploy commands a failure message names: the npm script and, when given, the script's own flag. */
function namedCommands(stderr: string): string[] {
  return [...new Set([...said(stderr).matchAll(/npm run deploy(?::staging)?(?: -- --[a-z-]+)?/g)].map((m) => m[0]))];
}

/**
 * The state a failure leaves, as the stub answers it: the migrations still pending, and the hold. Each command
 * the message names is run in that state.
 */
type After = { listing: Listing; holdRead: Listing };
const runIn = (target: "production" | "staging", command: string, state: After) =>
  runGated(target, state.listing, command.includes(" -- ") ? [command.slice(command.indexOf(" -- ") + 4)] : [], undefined, NO_EXPORT_RUNS, [],
    { holdRead: state.holdRead });

describe("scripts/deploy.mjs names a command that works in the state each failure leaves", () => {
  const PENDING_HOLD_OFF: After = { listing: PENDING_WITH_HOLD, holdRead: HOLD_OFF };
  const PENDING_HOLD_ON: After = { listing: TWO_PENDING, holdRead: HOLD_ON };
  const CURRENT_HOLD_ON: After = { listing: NONE_PENDING, holdRead: HOLD_ON };
  const CURRENT_HOLD_OFF: After = { listing: NONE_PENDING, holdRead: HOLD_OFF };
  const PENDING_HOLD_OFF_TWO: After = { listing: TWO_PENDING, holdRead: HOLD_OFF };
  const cases: Array<{ name: string; target: "production" | "staging"; run: () => ReturnType<typeof runGated>; states: Record<string, After[]> }> = [
    {
      name: "pending migrations without the flag",
      target: "production",
      run: () => runGated("production", TWO_PENDING),
      states: { "npm run deploy -- --apply-migrations": [{ listing: TWO_PENDING, holdRead: HOLD_OFF }] },
    },
    {
      name: "pending migrations without the flag, under a hold left on",
      target: "staging",
      run: () => runGated("staging", TWO_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON }),
      states: { "npm run deploy:staging -- --resume-held": [PENDING_HOLD_ON] },
    },
    {
      name: "migration 0147 not applied",
      target: "production",
      run: () => runGated("production", PENDING_WITH_HOLD, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { file: [FAILED, FAILED, FAILED] }),
      states: { "npm run deploy -- --apply-migrations": [PENDING_HOLD_OFF] },
    },
    {
      name: "the hold not set",
      target: "production",
      run: () => runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { hold: [FAILED, FAILED, FAILED] }),
      states: {
        // The hold may or may not have been set: --resume-held when it is on, --apply-migrations when it is off.
        "npm run deploy -- --resume-held": [PENDING_HOLD_ON],
        "npm run deploy -- --apply-migrations": [PENDING_HOLD_OFF_TWO],
      },
    },
    {
      name: "a hold already on when the deploy sets it",
      target: "production",
      run: () => runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON }),
      states: { "npm run deploy -- --resume-held": [PENDING_HOLD_ON] },
    },
    {
      name: "the migrations failed part-way",
      target: "production",
      run: () => runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { apply: FAILED }),
      // Some migrations still pending, or none: --resume-held works in both, with the hold left on.
      states: { "npm run deploy -- --resume-held": [PENDING_HOLD_ON, CURRENT_HOLD_ON] },
    },
    {
      name: "the deploy failed after the migrations",
      target: "staging",
      run: () => runGated("staging", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { deploy: FAILED }),
      states: { "npm run deploy:staging -- --resume-held": [CURRENT_HOLD_ON] },
    },
    {
      name: "the hold not lifted after the deploy",
      target: "production",
      run: () => runGated("production", TWO_PENDING, ["--apply-migrations"], undefined, NO_EXPORT_RUNS, [], { hold: [AUTO, FAILED, FAILED, FAILED] }),
      states: { "npm run deploy -- --lift-hold": [CURRENT_HOLD_ON] },
    },
    {
      name: "a hold left on",
      target: "production",
      run: () => runGated("production", NONE_PENDING, [], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON }),
      states: { "npm run deploy -- --lift-hold": [CURRENT_HOLD_ON], "npm run deploy -- --resume-held": [CURRENT_HOLD_ON] },
    },
    {
      name: "the resumed deploy failed",
      target: "production",
      run: () => runGated("production", NONE_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON, deploy: FAILED }),
      states: { "npm run deploy -- --resume-held": [CURRENT_HOLD_ON] },
    },
    {
      name: "the hold not lifted after the resumed deploy",
      target: "production",
      run: () => runGated("production", NONE_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON, hold: [FAILED, FAILED, FAILED] }),
      states: { "npm run deploy -- --lift-hold": [CURRENT_HOLD_ON] },
    },
    {
      name: "nothing to resume",
      target: "production",
      run: () => runGated("production", NONE_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_OFF }),
      states: { "npm run deploy": [CURRENT_HOLD_OFF] },
    },
    {
      name: "the apply under a resumed hold failed",
      target: "production",
      run: () => runGated("production", TWO_PENDING, ["--resume-held"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON, apply: FAILED }),
      states: { "npm run deploy -- --resume-held": [PENDING_HOLD_ON, CURRENT_HOLD_ON] },
    },
    {
      name: "nothing to resume while migrations are pending",
      target: "production",
      run: () => runGated("production", TWO_PENDING, ["--resume-held"]),
      states: { "npm run deploy -- --apply-migrations": [PENDING_HOLD_OFF_TWO] },
    },
    {
      name: "a lift that failed",
      target: "production",
      run: () => runGated("production", NONE_PENDING, ["--lift-hold"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON, hold: [FAILED, FAILED, FAILED] }),
      states: { "npm run deploy -- --lift-hold": [CURRENT_HOLD_ON] },
    },
  ];

  it.each(cases.map((c) => [c.name, c] as const))("after %s", (_name, c) => {
    const failed = c.run();
    expect(failed.status).toBe(1);
    expect(namedCommands(failed.stderr).sort()).toEqual(Object.keys(c.states).sort());
    for (const [command, states] of Object.entries(c.states)) {
      for (const state of states) expect(runIn(c.target, command, state).status, `${command} in ${state.listing.stdout}`).toBe(0);
    }
  });
});

describe("scripts/deploy.mjs --message", () => {
  it("takes the next argument as its value even when it looks like a flag, and hands it to wrangler as one argument", () => {
    for (const value of ["--apply-migrations", "--lift-hold", "--env", "--name", "--dry-run", "plain text"]) {
      const r = runGated("production", NONE_PENDING, ["--message", value]);
      expect(r.status, value).toBe(0);
      expect(r.calls.map((c) => c.kind), value).toEqual(["list", "count", "holdread", "deploy"]);
      const args = deployCalls(r.calls)[0].args;
      expect(args.slice(-1), value).toEqual([`--message=${value}`]);
    }
  });

  it("does not apply migrations for a message that reads --apply-migrations", () => {
    const r = runGated("production", TWO_PENDING, ["--message", "--apply-migrations"]);
    expect(r.status).toBe(1);
    expect([applyCalls(r.calls), holdCalls(r.calls), deployCalls(r.calls)]).toEqual([[], [], []]);
  });

  it("still refuses --message with no value after it", () => {
    for (const args of [["--message"], ["--apply-migrations", "--message"]]) {
      const r = runGated("production", NONE_PENDING, args);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--message needs a value");
      expect(r.calls).toHaveLength(0);
    }
  });
});

describe("scripts/deploy.mjs --lift-hold", () => {
  it("reads the hold's generation and lifts that one, and does nothing else: no build, no check, no deploy", () => {
    const r = runGated("production", TWO_PENDING, ["--lift-hold"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["holdread", "hold"]);
    expect(holdCalls(r.calls).map(heldOf)).toEqual(["0"]);
    expect(holdCalls(r.calls)[0].args.at(holdCalls(r.calls)[0].args.indexOf("--command") + 1)).toMatch(/AND generation = 3 RETURNING/);
    expect(existsSync(join(r.dir, "build/server/wrangler.json"))).toBe(false);
    expect(said(r.stderr)).toContain("lifted the preservation hold on fisqua-db (generation 3)");
  });

  it("writes nothing when the hold is already off", () => {
    const r = runGated("production", TWO_PENDING, ["--lift-hold"]);
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.kind)).toEqual(["holdread"]);
    expect(said(r.stderr)).toContain("already off");
  });

  it("lifts the staging hold on the staging database", () => {
    const r = runGated("staging", TWO_PENDING, ["--lift-hold"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON });
    expect(r.status).toBe(0);
    const [lift] = holdCalls(r.calls);
    expect(lift.args.slice(0, 3)).toEqual(["d1", "execute", "fisqua-staging-db"]);
    expect(lift.args.join(" ")).toContain("--env staging");
  });

  it("refuses other arguments with it, and a production lift while CLOUDFLARE_ENV is set", () => {
    expect(runGated("production", TWO_PENDING, ["--lift-hold", "--apply-migrations"]).status).toBe(1);
    expect(runGated("production", TWO_PENDING, ["--lift-hold", "--dry-run"]).status).toBe(1);
    const r = runGated("production", TWO_PENDING, ["--lift-hold"], { FISQUA_DEPLOY_CHECK_WAITS_MS: "0,0", CLOUDFLARE_ENV: "staging" });
    expect(r.status).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it("fails when the hold cannot be lifted, and says so", () => {
    const r = runGated("production", TWO_PENDING, ["--lift-hold"], undefined, NO_EXPORT_RUNS, [], { holdRead: HOLD_ON, hold: [FAILED, FAILED, FAILED] });
    expect(r.status).toBe(1);
    expect(holdCalls(r.calls)).toHaveLength(3);
    expect(said(r.stderr)).toContain("the preservation hold may still be on");
  });
});

/** The value of `const PUBLISH_STALE_AFTER_MS = <expr>;` in a source file, evaluated. */
function staleWindow(source: string): number {
  const m = source.match(/const PUBLISH_STALE_AFTER_MS = ([\d\s*_]+);/);
  if (!m) throw new Error("PUBLISH_STALE_AFTER_MS not found");
  return Number(Function(`"use strict"; return (${m[1]});`)());
}
const PUBLISH_STALE_AFTER_MS = staleWindow(readFileSync(`${root}/app/lib/export/publish-run.ts`, "utf8"));

describe("scripts/deploy.mjs counts a run as live by the publish route's rule", () => {
  // The route's statement and stale window, shared with the command line.
  const route = readFileSync(`${root}/app/lib/export/publish-run.ts`, "utf8");
  const deploy = readFileSync(script, "utf8");

  it("uses the same stale window as the publish route", () => {
    expect(staleWindow(deploy)).toBe(PUBLISH_STALE_AFTER_MS);
  });

  it("uses the same statuses and heartbeat columns as the publish route", () => {
    expect(route).toContain("r.status IN ('pending', 'running')");
    expect(route).toContain("COALESCE(r.last_heartbeat_at, r.started_at, r.created_at) > ?9");
    expect(route).toContain("now - PUBLISH_STALE_AFTER_MS");
    expect(deploy).toContain("status IN ('pending', 'running')");
    expect(deploy).toContain("COALESCE(last_heartbeat_at, started_at, created_at) > ${cutoff}");
    expect(deploy).toContain("const cutoff = Date.now() - PUBLISH_STALE_AFTER_MS;");
  });
});

// @version v0.12.0
