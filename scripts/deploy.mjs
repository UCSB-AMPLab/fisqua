#!/usr/bin/env node
/**
 * Deploy — build and deploy one environment, refusing the ambiguous forms
 *
 * This script builds and deploys one environment: `npm run deploy` deploys
 * production and `npm run deploy:staging` deploys staging. Both come
 * through it; it builds, refuses the ambiguous forms below, and then runs
 * `wrangler deploy`.
 *
 * The React Router build writes a single resolved configuration to
 * build/server/wrangler.json, chosen by the `CLOUDFLARE_ENV` variable at
 * build time, and `wrangler deploy` follows a redirect to that file. A
 * production build records no target environment, and wrangler then
 * ignores an `--env` flag, so `wrangler deploy --env staging` after a
 * production build deploys the production Worker. This script therefore:
 *
 *   - refuses `--env` / `-e` in its arguments and points at
 *     `deploy:staging`;
 *   - refuses a production deploy while `CLOUDFLARE_ENV` is set, since
 *     the build would resolve that environment instead;
 *   - builds with `CLOUDFLARE_ENV=staging` for staging and with it unset
 *     for production;
 *   - checks that the built configuration names the expected Worker
 *     (`fisqua` or `fisqua-staging`) before deploying;
 *   - deploys staging with `CLOUDFLARE_ENV=staging`, so wrangler also
 *     checks the build's target environment;
 *   - refuses any WRANGLER_CI_* variable, which wrangler applies after
 *     `--name` and could send the build to another Worker;
 *   - removes the previous build's configuration before building, so a
 *     build that writes none cannot leave an older one to be deployed;
 *   - deploys the checked file, named with `-c` and the Worker name with
 *     `--name`, so nothing between the check and the deploy can choose
 *     another configuration or Worker;
 *   - checks that the build pins the account the Workers belong to, and
 *     keeps CLOUDFLARE_ACCOUNT_ID out of wrangler's environment, so no
 *     cached or configured account can take its place;
 *   - runs wrangler with an allowlisted environment and `--env-file
 *     /dev/null`, so no inherited variable and no .env file can override
 *     the Worker name after the check;
 *   - refuses to deploy while the target's D1 database (`fisqua-db` or
 *     `fisqua-staging-db`) has a migration in drizzle/ it has not
 *     applied, unless `--apply-migrations` or `--resume-held` (below)
 *     applies it; the refusal reads the hold (unless 0147 itself is
 *     pending) and names `--resume-held`, with who set the hold and
 *     when, while it is on, and `--apply-migrations` otherwise; and when
 *     `wrangler d1 migrations list` fails or prints output it cannot
 *     read, because a Drizzle select of a column the database lacks
 *     returns the column's name as its value instead of an error. A dry
 *     run runs this check too, and no flag skips it. A
 *     check that fails or cannot be read is run again after 20 s and
 *     after 60 s, printing wrangler's errors each time, because wrangler
 *     sometimes refuses the account or finds D1 overloaded for a moment;
 *     the deploy itself is never run again;
 *   - after the migrations check, counts the live export runs on the
 *     same database (`wrangler d1 execute --json`), and refuses to deploy
 *     unless there are none. A run is live by the rule the publish route
 *     (app/routes/api.publish.tsx) uses to refuse a second publish: its
 *     status is `pending` or `running` and its last heartbeat (or its
 *     start, or its creation, when it has written no heartbeat) is less
 *     than `PUBLISH_STALE_AFTER_MS`, six hours, old. A pending or running
 *     run silent for longer is stale: it is counted and reported, and
 *     does not block. The count fails closed: a query that fails, or
 *     output that does not read as one whole-number live count and one
 *     stale count, refuses the deploy, and a refusal by D1 as overloaded
 *     (7429) is named as such. A failed or unreadable count is run again
 *     after the same waits as the migrations check; a live count above 0
 *     is an answer and is not. A dry run counts too. An export run
 *     started between this check and the deploy is not fenced;
 *   - runs both checks against production, which are reads, through the
 *     production read lock that every command-line production read takes
 *     (`scripts/lib/d1-production-lock-run.mjs`; `runD1` in
 *     `scripts/lib/d1-cli.ts` takes it the same way): the helper binds
 *     127.0.0.1:47393 (`PRODUCTION_LOCK_PORT`), waits until 1 s
 *     (`PRODUCTION_READ_GAP_MS`) has passed since the last production read
 *     ended, recorded in `d1-production.last` in `$XDG_CACHE_HOME/fisqua/`
 *     or `~/.cache/fisqua/`, and runs wrangler's `wrangler-dist/cli.js`
 *     with node directly, so the process that sends the query holds the
 *     port, stopping it after 5 minutes (`PRODUCTION_ATTEMPT_TIMEOUT_MS`).
 *     This script cannot import the TypeScript module, so the values are
 *     repeated here and a test keeps them equal to its. While another
 *     process holds the port the check says so once, waits 1 s and tries
 *     again, and such a try is not an attempt; a check stopped at the time
 *     limit refuses the deploy and is not run again. The staging checks
 *     run wrangler's bin as before, with no lock.
 *
 * Pending migrations and the preservation hold. Without
 * `--apply-migrations`, pending migrations refuse the deploy, and the
 * refusal names the flag. With it, the script applies them itself and
 * holds preservation while it does: between the apply and the deploy,
 * the Worker that predates the migrations would otherwise keep answering
 * preservation callbacks and starting runs, and a row it writes then
 * lacks the columns the migrations add. The hold is the one row of
 * `preservation_hold` (migration 0147); while it is set, Fisqua starts
 * no preservation run or copy retry and answers every preservation
 * callback 503, which the runner retries
 * (`app/lib/preservation/hold.server.ts`).
 * The hold protects deploys after 0.12.0; a Worker older than 0.12.0 does not read it.
 * After every check above has passed, the export-run count included, the
 * script:
 *
 *   1. applies migration 0147 on its own (`wrangler d1 execute --file`),
 *      when it is pending, because the hold cannot be set before its
 *      table exists; the file creates the table only if it does not
 *      exist, so step 3 runs it again without error and records it;
 *   2. sets the hold (HOLD_SET_SQL, with the time and `deploy:<user>`),
 *      which succeeds only while the hold is off and moves its
 *      generation on by one; a hold already on refuses the deploy, with
 *      when and by whom it was set, since another deploy may hold it;
 *   3. applies every pending migration (`wrangler d1 migrations
 *      apply`);
 *   4. deploys;
 *   5. lifts the hold at the generation it set (HOLD_LIFT_SQL), and only
 *      that one: a hold at another generation is reported, not lifted.
 *
 * Each write is a `wrangler d1` command on the target's database, run
 * after the one before has ended, with CI=1 so wrangler does not prompt,
 * `--env staging` on staging, and wrangler's bin (the production read
 * lock is for reads). A hold statement or the 0147 file that fails, or
 * that D1 refuses as overloaded (7429, named as such), is sent again
 * after the same waits as the checks. A set that an earlier attempt
 * already made is then reported as a hold already on; a lift that an
 * earlier attempt already made is recognised by the read that follows
 * it (the hold off at the same generation). The migrations and the
 * deploy are not run again. A failure from step 2 onward leaves the
 * hold as it is, and the script prints what the database and the Worker
 * hold and names `--resume-held` as the recovery (`npm run deploy --
 * --resume-held`, `npm run deploy:staging -- --resume-held`). A lift that
 * fails names `--lift-hold`, which builds and checks nothing and deploys
 * nothing: it reads the hold's current generation and lifts that one, as
 * the operator's deliberate recovery, and writes nothing when the hold
 * is off. With
 * nothing pending, `--apply-migrations` changes nothing. It is refused
 * on a dry run, which writes nothing.
 *
 * With nothing pending, after the export-run count, the script reads the
 * hold (HOLD_READ_SQL, through the read lock on production, sent again
 * like the checks) and refuses to deploy while it is on, a dry run
 * included: a hold still on means an earlier sequence stopped part-way,
 * and the operator decides what happens next. The refusal says since
 * when and by whom, and names `--resume-held` and the lift. A read that
 * fails or that it cannot read refuses too. Every message states the
 * hold as `set by <who> at <time>`, so an operator can recognise their
 * own earlier attempt.
 *
 * `--resume-held` is the way on from a hold left on: it runs whenever
 * the hold is on. It applies any pending migrations under that hold,
 * deploys, and lifts the generation it found, so the hold is never
 * lifted in between and the previous Worker never meets a migrated or
 * partly migrated database with the hold off. With nothing pending it
 * deploys and lifts. It is refused when the hold is off, and with
 * `--apply-migrations`, `--lift-hold` or `--dry-run`. A failure leaves
 * the hold on and names `--resume-held` again.
 *
 * Only the arguments in ALLOWED_ARGS reach `wrangler deploy`; any other
 * is refused, because wrangler flags such as `--name`, `-c`/`--config`,
 * `--cwd` or `--script` would deploy a configuration or Worker other
 * than the one checked. `--apply-migrations`, `--resume-held` and
 * `--lift-hold` are the script's own and never reach wrangler. `--message` takes the next
 * argument as its value whatever it looks like, and wrangler receives it
 * as `--message=<value>`.
 *
 * Usage:
 *   node scripts/deploy.mjs production [--dry-run] [--message <text>] [--apply-migrations]
 *   node scripts/deploy.mjs staging [--dry-run] [--message <text>] [--apply-migrations]
 *   node scripts/deploy.mjs production|staging --resume-held [--message <text>]
 *   node scripts/deploy.mjs production|staging --lift-hold
 *
 * @version v0.12.0
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** @type {Record<string, { workerName: string, database: string, cloudflareEnv: string | undefined }>} */
const TARGETS = {
  production: { workerName: "fisqua", database: "fisqua-db", cloudflareEnv: undefined },
  staging: { workerName: "fisqua-staging", database: "fisqua-staging-db", cloudflareEnv: "staging" },
};

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

const [target, ...args] = process.argv.slice(2);
const spec = TARGETS[target];
if (!spec) fail(`the first argument must be "production" or "staging", not ${JSON.stringify(target)}`);

/** Flags passed through to wrangler; `--message` takes the next argument as its value. */
const ALLOWED_ARGS = new Set(["--dry-run", "--message"]);
let applyMigrations = false;
let liftHold = false;
let resumeHeld = false;
/**
 * The arguments wrangler receives. A message goes as `--message=<value>`,
 * one argument, so wrangler cannot read a value that looks like a flag
 * as a flag of its own.
 * @type {string[]}
 */
const passthrough = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--message") {
    if (i + 1 >= args.length) fail(`--message needs a value`);
    passthrough.push(`--message=${args[++i]}`);
    continue;
  }
  // The script's own flags, which never reach wrangler.
  if (arg === "--apply-migrations") {
    applyMigrations = true;
    continue;
  }
  if (arg === "--lift-hold") {
    liftHold = true;
    continue;
  }
  if (arg === "--resume-held") {
    resumeHeld = true;
    continue;
  }
  if (arg === "--env" || arg === "-e" || arg.startsWith("--env=") || arg.startsWith("-e=")) {
    fail(
      `refusing ${arg}: the build, not wrangler, chooses the environment. ` +
        `Use "npm run deploy:staging" for staging and "npm run deploy" for production.`,
    );
  }
  if (!ALLOWED_ARGS.has(arg)) {
    fail(
      `refusing ${JSON.stringify(arg)}: only ${[...ALLOWED_ARGS].join(", ")} are passed to wrangler, ` +
        `so the deploy cannot target a configuration or Worker other than the one checked.`,
    );
  }
  passthrough.push(arg);
}

if (liftHold && args.length !== 1) {
  fail(`--lift-hold lifts the preservation hold and does nothing else, so it takes no other argument.`);
}
if (resumeHeld && (applyMigrations || passthrough.includes("--dry-run"))) {
  fail(
    `--resume-held deploys over the preservation hold and then lifts it, so it takes neither --apply-migrations nor --dry-run.`,
  );
}
if (applyMigrations && passthrough.includes("--dry-run")) {
  fail(`refusing --apply-migrations with --dry-run: a dry run writes nothing, and --apply-migrations writes to ${spec.database}.`);
}

if (target === "production" && process.env.CLOUDFLARE_ENV) {
  fail(
    `refusing a production deploy while CLOUDFLARE_ENV=${process.env.CLOUDFLARE_ENV} is set. ` +
      `Unset it, or use "npm run deploy:staging" for staging.`,
  );
}

// Wrangler reads WRANGLER_CI_* variables (WRANGLER_CI_OVERRIDE_NAME and
// others) after it resolves --name and -c, so any of them could deploy
// the checked build under another Worker. They are refused here rather
// than dropped silently, so the caller sees why.
const ciOverrides = Object.keys(process.env).filter((k) => k.startsWith("WRANGLER_CI_"));
if (ciOverrides.length > 0) {
  fail(
    `refusing to deploy while ${ciOverrides.join(", ")} is set: wrangler applies it after the checked ` +
      `Worker name and could deploy this build to another Worker. Unset it and run again.`,
  );
}

/** The waits before the second and third attempt at the check. */
const DEFAULT_CHECK_WAITS_MS = [20_000, 60_000];
// The tests set FISQUA_DEPLOY_CHECK_WAITS_MS to "0,0" so they do not sleep.
const waitsSetting = process.env.FISQUA_DEPLOY_CHECK_WAITS_MS;
if (waitsSetting !== undefined && !/^\d+,\d+$/.test(waitsSetting)) {
  fail(`FISQUA_DEPLOY_CHECK_WAITS_MS must be two whole numbers of milliseconds, such as "20000,60000", not ${JSON.stringify(waitsSetting)}.`);
}
const checkWaitsMs = waitsSetting === undefined ? DEFAULT_CHECK_WAITS_MS : waitsSetting.split(",").map(Number);

const childEnv = { ...process.env };
if (spec.cloudflareEnv) childEnv.CLOUDFLARE_ENV = spec.cloudflareEnv;
else delete childEnv.CLOUDFLARE_ENV;

/**
 * @param {string} command
 * @param {string[]} args
 */
function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", env: childEnv });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const builtPath = fileURLToPath(new URL("../build/server/wrangler.json", import.meta.url));
/** The account the Worker belongs to; wrangler.jsonc pins it for every environment. */
const ACCOUNT_ID = "492ecadf9e992aecb0553ec14ebf90c7";
// --lift-hold deploys nothing, so it builds nothing.
if (!liftHold) {
  // A build that exits 0 without writing must not leave an older file to be checked and deployed.
  rmSync(builtPath, { force: true });

  run("npm", ["run", "build"]);

  const built = JSON.parse(readFileSync(builtPath, "utf8"));
  if (built.account_id !== ACCOUNT_ID) {
    fail(`the build names account ${JSON.stringify(built.account_id)}, not ${ACCOUNT_ID}; nothing was deployed.`);
  }
  if (built.name !== spec.workerName) {
    fail(`the build names the Worker "${built.name}", not "${spec.workerName}"; nothing was deployed.`);
  }
}

// Wrangler's inputs are its arguments, its environment and the dotenv files
// it loads. All three are fixed here: the arguments above, an environment
// holding only WRANGLER_ENV_ALLOWLIST (plus CLOUDFLARE_ENV for staging), and
// --env-file /dev/null, which replaces the .env and .env.local wrangler would
// otherwise load from the working directory.
/** Variables wrangler may receive: system paths and locale, and Cloudflare credentials. */
const WRANGLER_ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "LANG", "LC_ALL",
  "XDG_CONFIG_HOME",
  "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL",
];
/** @type {Record<string, string>} */
const wranglerEnv = {};
for (const name of WRANGLER_ENV_ALLOWLIST) {
  const value = process.env[name];
  if (value !== undefined) wranglerEnv[name] = value;
}
if (spec.cloudflareEnv) wranglerEnv.CLOUDFLARE_ENV = spec.cloudflareEnv;

const wranglerBin = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

// The production read lock; the values are runD1's (scripts/lib/d1-cli.ts).
const PRODUCTION_LOCK_HELPER = fileURLToPath(new URL("./lib/d1-production-lock-run.mjs", import.meta.url));
const PRODUCTION_LOCK_PORT = 47393;
const PRODUCTION_READ_GAP_MS = 1_000;
const PRODUCTION_ATTEMPT_TIMEOUT_MS = 5 * 60_000;
const LOCK_POLL_MS = 1_000;
const LOCK_BUSY_EXIT = 75;
const LOCK_TIMEOUT_EXIT = 124;
const productionLastFile = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "fisqua", "d1-production.last");

/** Wrangler's `cli.js`, which the helper runs with node directly so that it holds the lock's socket. */
function wranglerCli() {
  const pkgUrl = new URL("../node_modules/wrangler/package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgUrl, "utf8"));
  return fileURLToPath(new URL(pkg.main ?? "wrangler-dist/cli.js", pkgUrl));
}

/**
 * Runs one `wrangler d1 …` read of the target's database: on production
 * through the production read lock, waiting while another process holds
 * it; on staging through wrangler's bin. A production read stopped at the
 * time limit refuses the deploy.
 * @param {string[]} d1Args the arguments after `wrangler`
 * @param {import("node:child_process").SpawnSyncOptionsWithStringEncoding} options
 */
function readD1(d1Args, options) {
  if (target !== "production") return spawnSync(process.execPath, [wranglerBin, ...d1Args], options);
  const helperArgs = [
    PRODUCTION_LOCK_HELPER,
    String(PRODUCTION_LOCK_PORT),
    String(PRODUCTION_ATTEMPT_TIMEOUT_MS),
    productionLastFile,
    String(PRODUCTION_READ_GAP_MS),
    process.execPath,
    "--no-warnings",
    "--experimental-vm-modules",
    wranglerCli(),
    ...d1Args,
  ];
  let said = false;
  for (;;) {
    const result = spawnSync(process.execPath, helperArgs, options);
    if (result.status === LOCK_BUSY_EXIT) {
      if (!said) {
        console.error(`deploy: another process is reading production D1 (it holds 127.0.0.1:${PRODUCTION_LOCK_PORT}); waiting for it to finish.`);
        said = true;
      }
      sleep(LOCK_POLL_MS);
      continue;
    }
    if (result.status === LOCK_TIMEOUT_EXIT) {
      process.stdout.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
      fail(
        `"wrangler ${d1Args.slice(0, 4).join(" ")}" ran past its time limit of ${PRODUCTION_ATTEMPT_TIMEOUT_MS / 1000} s ` +
          `and was stopped; it is not run again, and nothing was deployed.`,
      );
    }
    return result;
  }
}

// The migrations the code expects are the files in drizzle/, which the
// source wrangler.jsonc names as each database's migrations_dir; the
// built configuration is not used here because it sits in build/server/.
// Wrangler 4 prints "No migrations to apply!" when nothing is pending and
// "Migrations to be applied:" followed by a table of file names otherwise.
// Any other outcome, including a non-zero exit, refuses the deploy: a check
// that could not run has not shown the database to be current.
const sourceConfig = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
const envArgs = spec.cloudflareEnv ? ["--env", spec.cloudflareEnv] : [];
/** The npm script that deploys the target, as the operator runs it. */
const npmDeploy = target === "production" ? "npm run deploy" : `npm run deploy:${target}`;
const liftCommand = `${npmDeploy} -- --lift-hold`;
const resumeCommand = `${npmDeploy} -- --resume-held`;
/**
 * CI=1 keeps wrangler from prompting; the environment is otherwise the deploy's.
 * @type {Record<string, string>}
 */
const listEnv = { ...wranglerEnv, CI: "1" };

/** @param {number} ms */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * One run of `wrangler d1 migrations list`: the pending file names, or the
 * reason the check could not tell, as the refusal would state it.
 * @returns {{ pending: string[] } | { problem: string }}
 */
function listMigrations() {
  const listed = readD1(
    ["d1", "migrations", "list", spec.database, "--remote", "-c", sourceConfig, ...envArgs, "--env-file", "/dev/null"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: /** @type {NodeJS.ProcessEnv} */ (listEnv) },
  );
  process.stdout.write(listed.stdout ?? "");
  process.stderr.write(listed.stderr ?? "");
  if (listed.status !== 0) {
    return {
      problem:
        `"wrangler d1 migrations list ${spec.database} --remote" exited with status ${listed.status ?? listed.signal}, ` +
        `so the database's migrations could not be checked`,
    };
  }
  const listing = (listed.stdout ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  const nonePending = listing.includes("No migrations to apply!");
  const pendingHeader = listing.indexOf("Migrations to be applied:");
  const pending = pendingHeader === -1 ? [] : [...listing.slice(pendingHeader).matchAll(/\b\d+_[\w.-]*\.sql\b/g)].map((m) => m[0]);
  if (nonePending === (pendingHeader !== -1) || (pendingHeader !== -1 && pending.length === 0)) {
    return {
      problem: `could not tell from "wrangler d1 migrations list ${spec.database} --remote" whether migrations are pending`,
    };
  }
  return { pending };
}

/**
 * Runs `check` until it gives an answer, three attempts in all, waiting
 * `checkWaitsMs` between attempts; refuses the deploy with the last
 * problem when none of them does. Wrangler sometimes fails a check for a
 * moment (a 7403 for the account, a 7429 when D1 is overloaded) and
 * passes it a minute later. An answer, whatever it says, is not run again.
 * @template T
 * @param {() => T | { problem: string }} check
 * @returns {T}
 */
function untilAnswered(check) {
  const checked = attempted(check, "checking");
  if (isProblem(checked)) {
    const { problem } = checked;
    fail(
      problem.startsWith("could not")
        ? `${problem}; nothing was deployed. Run it yourself and check the output.`
        : `${problem}; nothing was deployed.`,
    );
  }
  return /** @type {T} */ (checked);
}

/**
 * @param {unknown} x
 * @returns {x is { problem: string }}
 */
function isProblem(x) {
  return typeof x === "object" && x !== null && "problem" in x;
}

/**
 * Runs `step` until it gives an answer, three attempts in all, waiting
 * `checkWaitsMs` between attempts and saying so (`doing` names what is
 * tried again); returns the answer or the last problem.
 * @template T
 * @param {() => T | { problem: string }} step
 * @param {string} doing
 * @returns {T | { problem: string }}
 */
function attempted(step, doing) {
  const attempts = checkWaitsMs.length + 1;
  let result = step();
  for (let attempt = 1; isProblem(result) && attempt < attempts; attempt++) {
    const ms = checkWaitsMs[attempt - 1];
    console.error(`deploy: ${result.problem}; ${doing} again in ${ms / 1000} s (attempt ${attempt + 1} of ${attempts}).`);
    sleep(ms);
    result = step();
  }
  return result;
}

/**
 * The preservation hold's statements (migration 0147); `:at` is the time
 * in milliseconds and `:by` who changed the hold. A test runs them
 * against the table. HOLD_SET_SQL sets the hold only while it is off,
 * one generation on, and returns the new generation; it returns no row
 * when the hold is already on. HOLD_LIFT_SQL lifts the hold only at
 * `:generation`, and returns no row when the hold is off or at another
 * generation.
 */
const HOLD_SET_SQL = "INSERT INTO preservation_hold (id, held, generation, changed_at, changed_by) VALUES (1, 1, 1, :at, ':by') ON CONFLICT (id) DO UPDATE SET held = 1, generation = preservation_hold.generation + 1, changed_at = excluded.changed_at, changed_by = excluded.changed_by WHERE preservation_hold.held = 0 RETURNING generation";
const HOLD_LIFT_SQL = "UPDATE preservation_hold SET held = 0, changed_at = :at, changed_by = ':by' WHERE id = 1 AND held = 1 AND generation = :generation RETURNING generation";
/** The read of the hold's row. */
const HOLD_READ_SQL = "SELECT held, generation, changed_at, changed_by FROM preservation_hold WHERE id = 1";
/** The migration that creates the hold's table, which the script applies on its own before it sets the hold. */
const HOLD_MIGRATION = "0147_preservation_hold.sql";
const holdMigrationPath = fileURLToPath(new URL(`../drizzle/${HOLD_MIGRATION}`, import.meta.url));

/** Who changes the hold: `deploy:` and the operator's user name, in characters SQL needs no quoting for. */
function holdActor() {
  let name = process.env.USER ?? "";
  if (name === "") {
    try {
      name = userInfo().username;
    } catch {
      name = "unknown";
    }
  }
  return `deploy:${name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "unknown"}`;
}

/**
 * One `wrangler d1 execute` write on the target's database, through
 * wrangler's bin with CI=1: an answer, with the rows of a `--json`
 * statement (null when the output holds none), or the reason it failed,
 * naming an overload (7429) as such.
 * @param {string[]} what the arguments after the database and `--remote`
 * @returns {{ ok: true, rows: Record<string, unknown>[] | null } | { problem: string }}
 */
function executeWrite(what) {
  const done = spawnSync(
    process.execPath,
    [wranglerBin, "d1", "execute", spec.database, "--remote", ...what, "-c", sourceConfig, ...envArgs, "--env-file", "/dev/null"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: /** @type {NodeJS.ProcessEnv} */ (listEnv) },
  );
  process.stdout.write(done.stdout ?? "");
  process.stderr.write(done.stderr ?? "");
  if (done.status === 0) {
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(done.stdout ?? "");
    } catch {
      parsed = undefined;
    }
    const first = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : undefined;
    return { ok: true, rows: first && first.success === true && Array.isArray(first.results) ? first.results : null };
  }
  const overloaded = /\b7429\b|overloaded/i.test(`${done.stdout ?? ""}\n${done.stderr ?? ""}`);
  return {
    problem:
      `"wrangler d1 execute ${spec.database} --remote" exited with status ${done.status ?? done.signal}` +
      (overloaded ? ` because D1 is overloaded (7429)` : ``),
  };
}

/** @param {Record<string, unknown>[] | null} rows */
const generationOf = (rows) => (rows !== null && rows.length === 1 && Number.isInteger(rows[0].generation) ? /** @type {number} */ (rows[0].generation) : null);

/**
 * Sets the preservation hold, three attempts in all: its new generation,
 * `{ alreadyOn: true }` when the hold was on already, or the problem.
 * @returns {{ generation: number } | { alreadyOn: true } | { problem: string }}
 */
function setHold() {
  return attempted(() => {
    const done = executeWrite(["--json", "--command", HOLD_SET_SQL.replace(":at", String(Date.now())).replace(":by", holdActor())]);
    if (isProblem(done)) return done;
    const generation = generationOf(done.rows);
    if (generation !== null) return { generation };
    if (done.rows !== null && done.rows.length === 0) return /** @type {{ alreadyOn: true }} */ ({ alreadyOn: true });
    return { problem: `could not read the generation from "wrangler d1 execute ${spec.database} --remote"` };
  }, "setting the preservation hold");
}

/**
 * Lifts the preservation hold at `generation`, three attempts in all:
 * `{ lifted: true }`, also when an earlier attempt lifted it; the hold as
 * it stands when it is at another generation or was not set
 * (`{ notLifted: row }`); or the problem.
 * @param {number} generation
 * @returns {{ lifted: true } | { notLifted: { held: number, generation: number, changed_at: number, changed_by: string } | null } | { problem: string }}
 */
function liftHoldAt(generation) {
  return attempted(() => {
    const done = executeWrite([
      "--json", "--command",
      HOLD_LIFT_SQL.replace(":at", String(Date.now())).replace(":by", holdActor()).replace(":generation", String(generation)),
    ]);
    if (isProblem(done)) return done;
    if (generationOf(done.rows) === generation) return /** @type {{ lifted: true }} */ ({ lifted: true });
    if (done.rows === null || done.rows.length !== 0) {
      return { problem: `could not read the answer to the lift from "wrangler d1 execute ${spec.database} --remote"` };
    }
    const read = readHold();
    if (isProblem(read)) return read;
    if (read.row !== null && read.row.held === 0 && read.row.generation === generation) return /** @type {{ lifted: true }} */ ({ lifted: true });
    return { notLifted: read.row };
  }, "lifting the preservation hold");
}

/**
 * The hold as a message states it.
 * @param {{ held: number, generation: number, changed_at: number, changed_by: string } | null} row
 */
const holdStated = (row) =>
  row === null ? "off, never set" :
    `${row.held === 1 ? "on" : "off"} at generation ${row.generation}, ${row.held === 1 ? "set" : "lifted"} by ${row.changed_by} at ${new Date(row.changed_at).toISOString()}`;

if (liftHold) {
  // The operator's recovery: the generation is the hold's own, read now.
  const { row } = untilAnswered(readHold);
  if (row === null || row.held === 0) {
    console.error(`deploy: the preservation hold on ${spec.database} is already off (${holdStated(row)}); nothing to lift.`);
    process.exit(0);
  }
  const lifted = liftHoldAt(row.generation);
  if (isProblem(lifted)) fail(`${lifted.problem}, so the preservation hold may still be on. Run "${liftCommand}" again.`);
  if ("notLifted" in lifted) {
    fail(`the preservation hold on ${spec.database} changed while it was being lifted; it is ${holdStated(lifted.notLifted)}. Run "${liftCommand}" again.`);
  }
  console.error(`deploy: lifted the preservation hold on ${spec.database} (generation ${row.generation}).`);
  process.exit(0);
}

const { pending } = untilAnswered(listMigrations);
if (pending.length > 0 && !applyMigrations && !resumeHeld) {
  // The refusal names the command that works with the hold as it stands: --apply-migrations sets the hold and refuses
  // while it is on, so a hold left on names --resume-held. While 0147 is pending the hold's table may not exist, and the
  // hold cannot be on.
  const held = pending.includes(HOLD_MIGRATION) ? null : untilAnswered(readHold).row;
  if (held !== null && held.held === 1) {
    fail(
      `${spec.database} has ${pending.length} unapplied migration(s): ${pending.join(", ")}, and the preservation hold is ` +
        `${holdStated(held)}: an earlier deploy stopped before it lifted it. Nothing was deployed. Run:\n\n  ${resumeCommand}\n\n` +
        `which applies them under that hold, deploys and lifts it.`,
    );
  }
  fail(
    `${spec.database} has ${pending.length} unapplied migration(s): ${pending.join(", ")}. ` +
      `The code expects them, so nothing was deployed. Deploy with:\n\n  ${npmDeploy} -- --apply-migrations\n\n` +
      `which holds preservation, applies them, deploys and lifts the hold.`,
  );
}

// An export run is a Workflow of this Worker (PUBLISH_EXPORT), and no
// deploy goes ahead while one is live. The count is a read of the target's
// database with the migrations check's environment; with --json wrangler
// prints an array of results on success, and an object with an `error` on
// failure.
/**
 * How long a pending or running export run counts as live after its last
 * heartbeat: the value of PUBLISH_STALE_AFTER_MS in
 * app/routes/api.publish.tsx, which a test keeps equal to it.
 */
const PUBLISH_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * One run of the export-run count: the live and stale counts, or the
 * reason they could not be read, as the refusal would state it.
 * @returns {{ live: number, stale: number } | { problem: string }}
 */
function countExportRuns() {
  const cutoff = Date.now() - PUBLISH_STALE_AFTER_MS;
  const fresh = `COALESCE(last_heartbeat_at, started_at, created_at) > ${cutoff}`;
  const query =
    `SELECT COALESCE(SUM(CASE WHEN ${fresh} THEN 1 ELSE 0 END), 0) AS live, ` +
    `COALESCE(SUM(CASE WHEN ${fresh} THEN 0 ELSE 1 END), 0) AS stale ` +
    `FROM export_runs WHERE status IN ('pending', 'running')`;
  const counted = readD1(
    ["d1", "execute", spec.database, "--remote", "--json", "--command", query, "-c", sourceConfig, ...envArgs, "--env-file", "/dev/null"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: /** @type {NodeJS.ProcessEnv} */ (listEnv) },
  );
  process.stdout.write(counted.stdout ?? "");
  process.stderr.write(counted.stderr ?? "");
  const output = `${counted.stdout ?? ""}\n${counted.stderr ?? ""}`;
  if (counted.status !== 0) {
    const overloaded = /\b7429\b|overloaded/i.test(output);
    return {
      problem:
        `"wrangler d1 execute ${spec.database} --remote" exited with status ${counted.status ?? counted.signal}` +
        (overloaded ? ` because D1 is overloaded (7429)` : ``) +
        `, so the pending and running export runs could not be counted`,
    };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(counted.stdout ?? "");
  } catch {
    parsed = undefined;
  }
  const first = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : undefined;
  const rows = first && first.success === true && Array.isArray(first.results) ? first.results : [];
  const live = rows.length === 1 ? rows[0]?.live : undefined;
  const stale = rows.length === 1 ? rows[0]?.stale : undefined;
  /** @param {unknown} v */
  const isCount = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (!isCount(live) || !isCount(stale)) {
    return {
      problem: `could not read a count of export runs from "wrangler d1 execute ${spec.database} --remote"`,
    };
  }
  return { live: /** @type {number} */ (live), stale: /** @type {number} */ (stale) };
}

const exportRuns = untilAnswered(countExportRuns);
if (exportRuns.stale > 0) {
  console.error(
    `deploy: ignored ${exportRuns.stale} stale export run(s) on ${spec.database}: pending or running, ` +
      `with no heartbeat for ${PUBLISH_STALE_AFTER_MS / 3_600_000} h, as the publish route ignores them.`,
  );
}
if (exportRuns.live !== 0) {
  fail(
    `${exportRuns.live} export run(s) pending or running on ${spec.database}, so nothing was deployed. ` +
      `Wait for them to finish and deploy again.`,
  );
}

/** Runs `wrangler deploy` of the checked build; its exit status. */
function deploy() {
  const deployed = spawnSync(
    process.execPath,
    [wranglerBin, "deploy", "-c", builtPath, "--name", spec.workerName, "--env-file", "/dev/null", ...passthrough],
    { stdio: "inherit", env: /** @type {NodeJS.ProcessEnv} */ (wranglerEnv) },
  );
  return deployed.status ?? 1;
}

/**
 * One read of the preservation hold on the target's database, with the
 * checks' environment and, on production, the read lock: the row, or
 * null for none, or the reason it could not be read.
 * @returns {{ row: { held: number, generation: number, changed_at: number, changed_by: string } | null } | { problem: string }}
 */
function readHold() {
  const read = readD1(
    ["d1", "execute", spec.database, "--remote", "--json", "--command", HOLD_READ_SQL, "-c", sourceConfig, ...envArgs, "--env-file", "/dev/null"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: /** @type {NodeJS.ProcessEnv} */ (listEnv) },
  );
  process.stdout.write(read.stdout ?? "");
  process.stderr.write(read.stderr ?? "");
  if (read.status !== 0) {
    const overloaded = /\b7429\b|overloaded/i.test(`${read.stdout ?? ""}\n${read.stderr ?? ""}`);
    return {
      problem:
        `"wrangler d1 execute ${spec.database} --remote" exited with status ${read.status ?? read.signal}` +
        (overloaded ? ` because D1 is overloaded (7429)` : ``) +
        `, so the preservation hold could not be read`,
    };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(read.stdout ?? "");
  } catch {
    parsed = undefined;
  }
  const first = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : undefined;
  const rows = first && first.success === true && Array.isArray(first.results) ? first.results : null;
  const row = rows !== null && rows.length === 1 ? rows[0] : null;
  if (rows === null || rows.length > 1 || (row !== null && (![0, 1].includes(row.held) || !Number.isInteger(row.generation) ||
    typeof row.changed_at !== "number" || typeof row.changed_by !== "string"))) {
    return { problem: `could not read the preservation hold from "wrangler d1 execute ${spec.database} --remote"` };
  }
  return { row };
}

/**
 * Applies every pending migration under a hold that is on; on a failure,
 * leaves the hold on and names `--resume-held`, which applies the rest
 * under the same hold.
 */
function applyUnderHold() {
  const applied = spawnSync(
    process.execPath,
    [wranglerBin, "d1", "migrations", "apply", spec.database, "--remote", "-c", sourceConfig, ...envArgs, "--env-file", "/dev/null"],
    { stdio: ["ignore", "inherit", "inherit"], env: /** @type {NodeJS.ProcessEnv} */ (listEnv) },
  );
  if (applied.status !== 0) {
    fail(
      `"wrangler d1 migrations apply ${spec.database} --remote" exited with status ${applied.status ?? applied.signal}, ` +
        `so some of the migrations may have been applied: the preservation hold is on, and the previous Worker is still ` +
        `deployed. Run:\n\n  ${resumeCommand}\n\nwhich applies the rest under the same hold, deploys and lifts it.\n`,
    );
  }
}

/** Deploys under a hold that is on; on a failure, leaves the hold on and names `--resume-held`. */
function deployUnderHold() {
  const status = deploy();
  if (status !== 0) {
    fail(
      `"wrangler deploy" exited with status ${status}: the migrations were applied, the preservation hold is on, and the ` +
        `previous Worker is still deployed. Run:\n\n  ${resumeCommand}\n\nwhich deploys with the hold kept on and then lifts it.\n`,
    );
  }
}

/**
 * Lifts the hold at `generation` once the new Worker is deployed; a hold
 * at another generation is reported, not lifted.
 * @param {number} generation
 * @param {string} whose "this deploy set" or "this resume found"
 */
function liftAfterDeploy(generation, whose) {
  const lifted = liftHoldAt(generation);
  if (isProblem(lifted)) {
    fail(
      `${lifted.problem}: the migrations were applied and the new Worker is deployed, and the preservation hold may still be on. ` +
        `Lift it with:\n\n  ${liftCommand}\n`,
    );
  }
  if ("notLifted" in lifted) {
    fail(
      `the migrations were applied and the new Worker is deployed, but the preservation hold is no longer the one ${whose} ` +
        `(generation ${generation}); it is ${holdStated(lifted.notLifted)}, and nothing was lifted. If no other deploy is ` +
        `running, lift it with:\n\n  ${liftCommand}\n`,
    );
  }
  console.error(`deploy: lifted the preservation hold on ${spec.database} (generation ${generation}).`);
}

if (resumeHeld) {
  // The operator's recovery from a sequence that stopped with the hold on: any pending migrations are applied under
  // that hold, the Worker is deployed, and the generation found is lifted. The hold is never lifted in between.
  const { row } = untilAnswered(readHold);
  if (row === null || row.held !== 1) {
    fail(
      `the preservation hold on ${spec.database} is ${holdStated(row)}, so there is nothing to resume and nothing was ` +
        `deployed. Deploy with "${pending.length > 0 ? `${npmDeploy} -- --apply-migrations` : npmDeploy}".`,
    );
  }
  console.error(
    `deploy: the preservation hold on ${spec.database} is ${holdStated(row)}; ` +
      (pending.length > 0 ? `applying ${pending.length} migration(s) and deploying under it.` : `deploying under it.`),
  );
  if (pending.length > 0) applyUnderHold();
  deployUnderHold();
  liftAfterDeploy(row.generation, "this resume found");
  process.exit(0);
}

if (pending.length === 0) {
  // A hold still on means an earlier sequence stopped part-way: the
  // operator decides what happens next, so nothing is deployed over it.
  const { row } = untilAnswered(readHold);
  if (row !== null && row.held === 1) {
    fail(
      `the preservation hold on ${spec.database} is ${holdStated(row)}: an earlier deploy stopped before it lifted it, so ` +
        `nothing was deployed. Check what that deploy left. To deploy this Worker with the hold kept on until it is ` +
        `deployed, and lifted then, run:\n\n  ${resumeCommand}\n\nTo lift the hold without deploying:\n\n  ${liftCommand}\n`,
    );
  }
  process.exit(deploy());
}

// The hold sequence (header). Until the hold is set, a failure leaves
// the hold off and deploys nothing.
if (pending.includes(HOLD_MIGRATION)) {
  const created = attempted(() => executeWrite(["--file", holdMigrationPath]), `applying ${HOLD_MIGRATION}`);
  if (isProblem(created)) {
    fail(
      `${created.problem}, so ${HOLD_MIGRATION} may or may not be applied; the hold was not set, no other migration ` +
        `was applied, and nothing was deployed. Run again:\n\n  ${npmDeploy} -- --apply-migrations\n`,
    );
  }
  console.error(`deploy: applied ${HOLD_MIGRATION} to ${spec.database}, so the hold can be set.`);
}
const set = setHold();
if (isProblem(set)) {
  fail(
    `${set.problem}, so the hold may be set; no migration was applied after it, and nothing was deployed. If the hold ` +
      `is on, run:\n\n  ${resumeCommand}\n\nwhich applies the migrations under it, deploys and lifts it. If it is off, run ` +
      `again:\n\n  ${npmDeploy} -- --apply-migrations\n`,
  );
}
if ("alreadyOn" in set) {
  // Another deploy holds it, or an earlier one stopped part-way: the operator decides.
  const { row } = untilAnswered(readHold);
  fail(
    `the preservation hold on ${spec.database} is already on (${holdStated(row)}): another deploy holds it, or an earlier ` +
      `one, perhaps your own attempt, stopped before it lifted it. No migration was applied, and nothing was deployed. ` +
      `Once no other deploy is running, run:\n\n  ${resumeCommand}\n\nwhich applies the migrations under that hold, ` +
      `deploys and lifts it.\n`,
  );
}
/** The generation this deploy set, and the only one it lifts. */
const heldGeneration = set.generation;
console.error(`deploy: set the preservation hold on ${spec.database} (generation ${heldGeneration}).`);

applyUnderHold();
deployUnderHold();
liftAfterDeploy(heldGeneration, "this deploy set");
