/**
 * Tests — the command line's publish, wrangler providers
 *
 * This suite pins `scripts/lib/publish-cli/wrangler.ts`, the providers
 * behind `scripts/fisqua.ts publish start` and `publish status` that
 * reach D1 and Workflows through wrangler. It sits beside
 * `publish-cli.test.ts`, which drives the run itself through injected
 * providers, and is split from it to keep each file under the
 * repository's line cap. Here the exec is a fake that records the
 * command, arguments and environment it is given, so no port is bound
 * and no wrangler is started.
 *
 *   - the providers: a production read is capped and sent through the
 *     production read lock's helper, while writes, staging and the
 *     workflow calls go straight to wrangler;
 *   - the production read lock: a read waits while the port is held,
 *     stops at the time limit, and passes the helper's exit codes
 *     through as the lock's own outcomes.
 *
 * These tests clear the suite's `FISQUA_D1_PRODUCTION_GUARD=off`, so
 * the lock is exercised for real against the fake exec.
 *
 * @version v0.11.1
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LOCK_BUSY_EXIT,
  LOCK_POLL_MS,
  LOCK_TIMEOUT_EXIT,
  PRODUCTION_ATTEMPT_TIMEOUT_MS,
  PRODUCTION_LOCK_HELPER,
  PRODUCTION_LOCK_PORT,
  PRODUCTION_READ_GAP_MS,
} from "../../scripts/lib/d1-cli";
import { publishWrangler } from "../../scripts/lib/publish-cli/wrangler";

describe("the wrangler providers", () => {
  const cli = "/w/cli.js";
  const record = () => {
    const calls: Array<{ command: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const exec = async (command: string, args: string[], env: Record<string, string | undefined>) => {
      calls.push({ command, args, env });
      return '[{"results":[{"a":1}],"success":true,"meta":{"changes":1}}]';
    };
    return { calls, exec };
  };

  it("triggers staging's workflow with the staging environment", async () => {
    const { calls, exec } = record();
    await publishWrangler("staging", exec, cli).trigger("publish-export-staging", '{"exportId":"r"}', "r");
    expect(calls[0].command).toBe(process.execPath);
    expect(calls[0].args).toEqual([
      "--no-warnings", "--experimental-vm-modules", cli,
      "workflows", "trigger", "publish-export-staging", '{"exportId":"r"}', "--id", "r", "--env", "staging",
    ]);
  });

  it("triggers production's workflow with no environment", async () => {
    const { calls, exec } = record();
    await publishWrangler("production", exec, cli).trigger("publish-export", '{"exportId":"r"}', "r");
    expect(calls[0].args).toEqual([
      "--no-warnings", "--experimental-vm-modules", cli, "workflows", "trigger", "publish-export", '{"exportId":"r"}', "--id", "r",
    ]);
  });

  it("refuses a workflow that is not the target's", async () => {
    const { exec } = record();
    await expect(publishWrangler("production", exec, cli).trigger("publish-export-staging", "{}", "r")).rejects.toThrow(/not production's/);
  });

  it("describes the instance by name and id, with the staging environment", async () => {
    const { calls, exec } = record();
    expect(await publishWrangler("staging", exec, cli).describe("publish-export-staging", "r")).toBe("exists");
    expect(calls[0].args).toEqual([
      "--no-warnings", "--experimental-vm-modules", cli,
      "workflows", "instances", "describe", "publish-export-staging", "r", "--env", "staging",
    ]);
  });

  it("reads a describe failure as absent only when wrangler says the instance is not found", async () => {
    const failing = (stderr: string) => async () => {
      throw Object.assign(new Error("Command failed"), { stdout: "", stderr });
    };
    // What wrangler 4.71.0 prints on staging for an id that does not exist.
    const notFound =
      "\n ⛅️ wrangler 4.71.0\n───────────────────\n" +
      "✘ [ERROR] A request to the Cloudflare API (/accounts/a/workflows/publish-export-staging/instances/00000000-0000-0000-0000-000000000000) failed.\n" +
      "  workflows.api.error.instance.not_found [code: 10400]\n";
    const staging = publishWrangler("staging", failing(notFound), cli);
    expect(await staging.describe("publish-export-staging", "00000000-0000-0000-0000-000000000000")).toBe("absent");
    const unknown = await publishWrangler("production", failing("✘ [ERROR] fetch failed"), cli).describe("publish-export", "r");
    expect(unknown).toBe("unknown");
    // Wording that only resembles it is not an answer.
    const near = await publishWrangler("production", failing("✘ [ERROR] Instance not found"), cli).describe("publish-export", "r");
    expect(near).toBe("unknown");
  });

  it("reads the not-found answer through terminal colour codes", async () => {
    const coloured =
      "\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mA request to the Cloudflare API failed.\u001b[0m\n" +
      "  workflows.api.error.instance\u001b[0m.not_found \u001b[2m[code: 10400]\u001b[0m\n";
    const exec = async () => {
      throw Object.assign(new Error("Command failed"), { stdout: "", stderr: coloured });
    };
    expect(await publishWrangler("staging", exec, cli).describe("publish-export-staging", "r")).toBe("absent");
    const codeOnly = async () => {
      throw Object.assign(new Error("Command failed"), { stdout: "", stderr: "\u001b[2m[code: 10400]\u001b[0m" });
    };
    expect(await publishWrangler("staging", codeOnly, cli).describe("publish-export-staging", "r")).toBe("absent");
  });

  it("sends a statement to the target's database and reads its rows and changes", async () => {
    const { calls, exec } = record();
    const out = await publishWrangler("staging", exec, cli).d1("SELECT 1");
    expect(out).toEqual({ results: [{ a: 1 }], changes: 1 });
    expect(calls[0].args).toEqual([
      "--no-warnings", "--experimental-vm-modules", cli,
      "d1", "execute", "fisqua-staging-db", "--env", "staging", "--remote", "--json", "--command", "SELECT 1",
    ]);
    expect(calls[0].env.CLOUDFLARE_ENV).toBeUndefined();
  });

  it("reports wrangler's code on a failure", async () => {
    const exec = async () => {
      throw Object.assign(new Error("Command failed"), { stdout: '{"error":{"text":"D1 DB is overloaded","code":7429}}', stderr: "" });
    };
    await expect(publishWrangler("production", exec, cli).d1("SELECT 1")).rejects.toThrow(/\[code: 7429\]/);
  });
});

describe("the wrangler providers: production reads take the read lock", () => {
  const cli = "/w/cli.js";
  const ANSWER = '[{"results":[{"a":1}],"success":true,"meta":{"changes":0}}]';
  // The import suite's config turns the lock and pacing off; these tests turn them back on.
  const SWITCH = "FISQUA_D1_PRODUCTION_GUARD";
  const asConfigured = process.env[SWITCH];
  const dirs: string[] = [];
  beforeEach(() => {
    delete process.env[SWITCH];
  });
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    if (asConfigured === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = asConfigured;
  });

  /** A guard over a fresh directory on a port of its own, a recording wait and log, and a scripted exec. */
  const guarded = (answers: Array<string | Error> = []) => {
    const dir = mkdtempSync(path.join(tmpdir(), "publish-guard-"));
    dirs.push(dir);
    const calls: Array<{ command: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const waited: number[] = [];
    const lines: string[] = [];
    const exec = async (command: string, args: string[], env: Record<string, string | undefined>) => {
      calls.push({ command, args, env });
      const next = answers.length > 0 ? answers.shift()! : ANSWER;
      if (next instanceof Error) throw next;
      return next;
    };
    const options = {
      guard: { dir, port: 47998, timeoutMs: 300_000 },
      wait: async (ms: number) => {
        waited.push(ms);
        if (waited.length > 50) throw new Error("waited more than 50 times");
      },
      log: (l: string) => void lines.push(l),
    };
    return { dir, calls, waited, lines, exec, options };
  };
  /** An error shaped like the one the publish exec rejects with for a process that exited with `status`. */
  const exitError = (status: number, stderr = "") =>
    Object.assign(new Error(`wrangler exited with ${status}`), { status, stdout: "", stderr });
  const PRODUCTION_D1 = ["d1", "execute", "fisqua-db", "--remote", "--json", "--command"];

  it("sends a production read through the lock helper, with the guard's port, time limit, pacing file and gap", async () => {
    const g = guarded();
    const sql = "SELECT id FROM export_runs WHERE id = 'r'";
    const out = await publishWrangler("production", g.exec, cli, g.options).d1(sql);
    expect(out).toEqual({ results: [{ a: 1 }], changes: 0 });
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0].command).toBe(process.execPath);
    expect(g.calls[0].args).toEqual([
      PRODUCTION_LOCK_HELPER, "47998", "300000", path.join(g.dir, "d1-production.last"), String(PRODUCTION_READ_GAP_MS),
      process.execPath, "--no-warnings", "--experimental-vm-modules", cli, ...PRODUCTION_D1, sql,
    ]);
    expect(g.calls[0].env.CLOUDFLARE_ENV).toBeUndefined();
    expect(g.waited).toEqual([]);
  });

  it("uses the read lock's own port by default", async () => {
    const g = guarded();
    await publishWrangler("production", g.exec, cli, { ...g.options, guard: { dir: g.dir } }).d1("SELECT 1");
    expect(g.calls[0].args.slice(1, 3)).toEqual([String(PRODUCTION_LOCK_PORT), String(PRODUCTION_ATTEMPT_TIMEOUT_MS)]);
  });

  it("waits and tries again while another process holds the port, saying so once", async () => {
    const g = guarded([exitError(LOCK_BUSY_EXIT), exitError(LOCK_BUSY_EXIT), exitError(LOCK_BUSY_EXIT)]);
    const out = await publishWrangler("production", g.exec, cli, g.options).d1("SELECT 1");
    expect(out.results).toEqual([{ a: 1 }]);
    expect(g.calls).toHaveLength(4);
    expect(g.waited).toEqual([LOCK_POLL_MS, LOCK_POLL_MS, LOCK_POLL_MS]);
    expect(g.lines.filter((l) => /waiting/i.test(l))).toHaveLength(1);
    expect(g.lines.join("\n")).toContain("127.0.0.1:47998");
  });

  it("ends the wait for the port on Ctrl-C and sends nothing more", async () => {
    const g = guarded([exitError(LOCK_BUSY_EXIT), exitError(LOCK_BUSY_EXIT), exitError(LOCK_BUSY_EXIT)]);
    let pressed = false;
    const wait = async (ms: number) => {
      g.waited.push(ms);
      // Ctrl-C arrives during the second wait.
      if (g.waited.length === 2) pressed = true;
    };
    const p = publishWrangler("production", g.exec, cli, { ...g.options, wait, interrupted: () => pressed });
    await expect(p.d1("SELECT 1")).rejects.toThrow(/Ctrl-C.*not sent/);
    expect(g.calls).toHaveLength(2);
    expect(g.waited).toHaveLength(2);
  });

  it("sends no production read once Ctrl-C has been pressed", async () => {
    const g = guarded();
    const p = publishWrangler("production", g.exec, cli, { ...g.options, interrupted: () => true });
    await expect(p.d1("SELECT 1")).rejects.toThrow(/Ctrl-C.*not sent/);
    expect(g.calls).toEqual([]);
  });

  it("stops a read the helper ran past its time limit and does not send it again", async () => {
    const g = guarded([exitError(LOCK_TIMEOUT_EXIT, "The production D1 read ran longer than 300000 ms and was stopped.")]);
    await expect(publishWrangler("production", g.exec, cli, g.options).d1("SELECT 1")).rejects.toThrow(/time limit/);
    expect(g.calls).toHaveLength(1);
  });

  it("passes on wrangler's code when the read itself fails", async () => {
    const g = guarded([Object.assign(new Error("wrangler exited with 1"), { status: 1, stdout: '{"error":{"text":"D1 DB is overloaded","code":7429}}', stderr: "" })]);
    await expect(publishWrangler("production", g.exec, cli, g.options).d1("SELECT 1")).rejects.toThrow(/\[code: 7429\]/);
    expect(g.calls).toHaveLength(1);
  });

  it("refuses a production read above the cap, or with a LIMIT that is not plain, before anything is sent", async () => {
    const g = guarded();
    const p = publishWrangler("production", g.exec, cli, g.options);
    await expect(p.d1("SELECT id FROM export_runs LIMIT 1001")).rejects.toThrow(/capped at 1,000 rows/);
    await expect(p.d1("SELECT id FROM export_runs LIMIT ?")).rejects.toThrow(/LIMIT only as/);
    expect(g.calls).toEqual([]);
  });

  it("keeps the cap when the lock is switched off, and then sends the read directly", async () => {
    process.env[SWITCH] = "off";
    const g = guarded();
    const p = publishWrangler("production", g.exec, cli, g.options);
    await expect(p.d1("SELECT id FROM export_runs LIMIT 5000")).rejects.toThrow(/capped/);
    await p.d1("SELECT 1");
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0].args[0]).toBe("--no-warnings");
  });

  it("sends production writes as before: no helper, no cap, no wait", async () => {
    const g = guarded();
    const p = publishWrangler("production", g.exec, cli, g.options);
    await p.d1("INSERT INTO export_runs (id) VALUES ('r')");
    await p.d1("UPDATE export_runs SET status = 'error' WHERE id = 'r'");
    expect(g.calls.map((c) => c.args.slice(0, 4))).toEqual([
      ["--no-warnings", "--experimental-vm-modules", cli, "d1"],
      ["--no-warnings", "--experimental-vm-modules", cli, "d1"],
    ]);
    expect(g.waited).toEqual([]);
  });

  it("sends staging reads directly", async () => {
    const g = guarded();
    await publishWrangler("staging", g.exec, cli, g.options).d1("SELECT id FROM export_runs LIMIT 5000");
    expect(g.calls[0].args[0]).toBe("--no-warnings");
  });

  it("leaves the workflow calls outside the lock", async () => {
    const g = guarded();
    const p = publishWrangler("production", g.exec, cli, g.options);
    await p.trigger("publish-export", "{}", "r");
    await p.describe("publish-export", "r");
    expect(g.calls.map((c) => c.args[0])).toEqual(["--no-warnings", "--no-warnings"]);
  });
});

// @version v0.11.1
