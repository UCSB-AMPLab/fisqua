/**
 * Tests — the operator command that sets a federation's preservation
 *
 * This suite pins `scripts/commands/set-federation-preservation.ts`. The
 * database is an in-memory SQLite with a stand-in `federations` table, to
 * which the real migrations 0130 and 0144 are applied. Nothing here reaches D1 or a
 * shell: every statement goes through the injected row reader, which the
 * suite records.
 *
 *   - a dry run reads, prints each column it would change, old value and
 *     new, and sends no statement but SELECTs;
 *   - an apply writes exactly those columns, guarded on every column it
 *     read, those it checked but does not change included, and stops when
 *     the row changed in between;
 *   - a value that looks like a key or secret is refused, whichever flag
 *     carries it, and is never printed; an endpoint with a user name or
 *     password is refused in any URL form;
 *   - values of the wrong form are refused: a bucket name, an https
 *     endpoint with no path, a secret prefix, a second-copy type; so is
 *     a secret prefix whose runner secret names the spec validation
 *     rejects (a prefix the runner reserves, or a name too long), by the
 *     spec validation's own rule, and the command keeps no copy of the
 *     reserved prefixes;
 *   - turning preservation on needs a bucket, an endpoint and a secret
 *     prefix, recorded or given; a second-copy type needs its root;
 *   - a bucket or secret prefix another federation records is refused;
 *   - an unknown federation stops the command;
 *   - the copy policy: `--min-copies`, `--min-location-types` and a
 *     `--policy-file` of cadences are merged over the stored policy, or
 *     the default, so setting one field keeps the rest; each field it
 *     changes is shown old and new on a dry run, and the whole policy is
 *     written in the same guarded UPDATE; a policy that does not validate
 *     is refused before anything is read, one the stored policy makes
 *     invalid before anything is written, and a key-like value in the
 *     file is refused unprinted;
 *   - the Dropbox root namespace: `--dropbox-root-namespace` takes 1 to 20
 *     digits, is shown on a dry run and written on `--apply`, and is
 *     refused unless the second copy's type is dropbox;
 *     `--clear-dropbox-root-namespace` clears it, not together with the
 *     flag that sets it, and a change of type away from dropbox needs it;
 *     a namespace is not set, changed or cleared while the federation has
 *     a Dropbox copy registered, in any state, also one registered after
 *     the read, and B2 copies or another federation's do not stop it; nor
 *     are the second copy's type, the namespace or the root changed
 *     while a preservation run of
 *     the federation is open (its token neither revoked nor expired),
 *     also one opened after the read, and a closed or expired run or
 *     another federation's does not stop it;
 *   - the arguments: `--federation`, `--target staging|production`, and
 *     `--confirm-production` for `--apply` against production.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  looksLikeSecret,
  parseArgs,
  runSetFederationPreservation,
  type SetPreservationOptions,
} from "../../scripts/commands/set-federation-preservation";
import { preservationSecretPrefixProblem } from "../../app/lib/pipeline/run-spec";
import { DEFAULT_PRESERVATION_POLICY } from "../../app/lib/preservation/policy";

const migration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0130_preservation_registry.sql", import.meta.url)),
  "utf8",
);
const namespaceMigration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0144_federation_dropbox_root_namespace.sql", import.meta.url)),
  "utf8",
);

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL)");
  db.exec(migration.split("--> statement-breakpoint").join("\n"));
  db.exec(namespaceMigration);
  // Stand-ins for the registry's objects and copies (migration 0141's, which replace 0130's), the columns the command reads.
  db.exec("DROP TABLE IF EXISTS preservation_copies");
  db.exec("CREATE TABLE preservation_objects (id TEXT PRIMARY KEY NOT NULL, federation_id TEXT NOT NULL)");
  db.exec("CREATE TABLE preservation_copies (id TEXT PRIMARY KEY NOT NULL, object_id TEXT NOT NULL, location_type TEXT NOT NULL, state TEXT NOT NULL)");
  // Stand-ins for the preservation runs (migration 0142's intake rows and their pipeline runs), the columns the command reads.
  db.exec("CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, token_revoked_at INTEGER, token_expires_at INTEGER NOT NULL)");
  db.exec("CREATE TABLE preservation_intake_runs (tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, federation_id TEXT NOT NULL, PRIMARY KEY (tenant_id, run_id))");
  db.prepare("INSERT INTO federations (id, slug, name) VALUES (?, ?, ?), (?, ?, ?)").run(
    "fed-1", "testfed", "Test federation",
    "fed-2", "otherfed", "Other federation",
  );
  const statements: string[] = [];
  const lines: string[] = [];
  let beforeWrite: (() => void) | null = null;
  const providers = {
    now: () => NOW,
    rows: async (sql: string) => {
      statements.push(sql);
      if (!/^\s*SELECT/i.test(sql) && beforeWrite) beforeWrite();
      return db.prepare(sql).all() as Record<string, unknown>[];
    },
  };
  const row = (id = "fed-1") => db.prepare("SELECT * FROM federations WHERE id = ?").get(id) as Record<string, unknown>;
  return {
    db,
    providers,
    statements,
    lines,
    log: (line: string) => lines.push(line),
    row,
    setBeforeWrite: (f: () => void) => {
      beforeWrite = f;
    },
  };
}

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

/** A preservation run of `federation`, open unless its token is revoked or expired. */
function seedPreservationRun(db: DatabaseSync, id: string, federation: string, o: { revoked?: boolean; expired?: boolean } = {}) {
  db.prepare("INSERT INTO pipeline_runs VALUES (?, 'tenant-1', ?, ?)").run(id, o.revoked ? NOW - 1 : null, o.expired ? NOW - 1 : NOW + 1000);
  db.prepare("INSERT INTO preservation_intake_runs VALUES ('tenant-1', ?, ?)").run(id, federation);
}

const FULL = [
  "--federation", "testfed",
  "--target", "staging",
  "--enable",
  "--bucket", "test-preservation",
  "--endpoint", "https://s3.us-west-000.backblazeb2.test.example",
  "--second-copy-type", "dropbox",
  "--second-copy-root", "Test Copia seguridad",
  "--secret-prefix", "PRESERVATION_TESTFED",
];

const options = (argv: string[]): SetPreservationOptions => parseArgs(argv);

describe("set-federation-preservation", () => {
  it("prints the change on a dry run and writes nothing", async () => {
    const t = setup();
    const before = t.row();
    await runSetFederationPreservation(options(FULL), t.providers, t.log);
    expect(t.row()).toEqual(before);
    expect(t.statements.length).toBeGreaterThan(0);
    for (const s of t.statements) expect(s).toMatch(/^\s*SELECT/i);
    const out = t.lines.join("\n");
    expect(out).toContain("preservation_enabled: 0 -> 1");
    expect(out).toContain("preservation_bucket: (none) -> test-preservation");
    expect(out).toContain("preservation_endpoint: (none) -> https://s3.us-west-000.backblazeb2.test.example");
    expect(out).toContain("preservation_second_copy_type: (none) -> dropbox");
    expect(out).toContain("preservation_second_copy_root: (none) -> Test Copia seguridad");
    expect(out).toContain("preservation_secret_prefix: (none) -> PRESERVATION_TESTFED");
    expect(out).toMatch(/Dry run: nothing was written/);
  });

  it("writes the change on --apply, and only to that federation", async () => {
    const t = setup();
    const other = t.row("fed-2");
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    expect(t.row()).toMatchObject({
      preservation_enabled: 1,
      preservation_bucket: "test-preservation",
      preservation_endpoint: "https://s3.us-west-000.backblazeb2.test.example",
      preservation_second_copy_type: "dropbox",
      preservation_second_copy_root: "Test Copia seguridad",
      preservation_secret_prefix: "PRESERVATION_TESTFED",
      preservation_policy: null,
    });
    expect(t.row("fed-2")).toEqual(other);
  });

  it("reports no change and writes nothing when the record already holds the values", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    t.statements.length = 0;
    t.lines.length = 0;
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    for (const s of t.statements) expect(s).toMatch(/^\s*SELECT/i);
    expect(t.lines.join("\n")).toMatch(/No change/);
  });

  it("turns preservation off with --disable and leaves the destination", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    await runSetFederationPreservation(
      options(["--federation", "testfed", "--target", "staging", "--disable", "--apply"]),
      t.providers,
      t.log,
    );
    expect(t.row()).toMatchObject({ preservation_enabled: 0, preservation_bucket: "test-preservation" });
  });

  it("stops without writing when the record changed after it was read", async () => {
    const t = setup();
    t.setBeforeWrite(() => {
      t.db.prepare("UPDATE federations SET preservation_bucket = 'changed-meanwhile' WHERE id = 'fed-1'").run();
    });
    await expect(runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log)).rejects.toThrow(
      /changed/,
    );
    expect(t.row()).toMatchObject({ preservation_enabled: 0, preservation_bucket: "changed-meanwhile" });
  });

  it("refuses an enable-only run when a destination column it checked changed after the read", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL.filter((a) => a !== "--enable"), "--apply"]), t.providers, t.log);
    t.setBeforeWrite(() => {
      t.db.prepare("UPDATE federations SET preservation_bucket = NULL WHERE id = 'fed-1'").run();
    });
    await expect(
      runSetFederationPreservation(
        options(["--federation", "testfed", "--target", "staging", "--enable", "--apply"]),
        t.providers,
        t.log,
      ),
    ).rejects.toThrow(/changed/);
    expect(t.row()).toMatchObject({ preservation_enabled: 0, preservation_bucket: null });
  });

  it("guards on the stored values as they are, an empty string included", async () => {
    const t = setup();
    await runSetFederationPreservation(
      options(FULL.filter((a, i, all) => a !== "--enable" && !["--second-copy-type", "--second-copy-root"].includes(a) && !["--second-copy-type", "--second-copy-root"].includes(all[i - 1])).concat("--apply")),
      t.providers,
      t.log,
    );
    t.db.prepare("UPDATE federations SET preservation_second_copy_root = '' WHERE id = 'fed-1'").run();
    await runSetFederationPreservation(
      options(["--federation", "testfed", "--target", "staging", "--enable", "--apply"]),
      t.providers,
      t.log,
    );
    expect(t.row()).toMatchObject({ preservation_enabled: 1, preservation_second_copy_root: "" });
  });

  it("refuses an endpoint with credentials in any URL form, before printing or writing it", async () => {
    const endpoint = "https:username:password@s3.test.example";
    let message = "";
    try {
      parseArgs(["--federation", "testfed", "--target", "staging", "--endpoint", endpoint]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/looks like a key or secret/);
    expect(message).not.toContain("password");
    // The run checks the values it is given too, not only parseArgs.
    const t = setup();
    const before = t.row();
    const opts: SetPreservationOptions = {
      federation: "testfed",
      target: "staging",
      apply: true,
      confirmProduction: false,
      enabled: null,
      values: { preservation_endpoint: endpoint },
    };
    await expect(runSetFederationPreservation(opts, t.providers, t.log)).rejects.toThrow(/looks like a key or secret/);
    expect(t.lines.join("\n")).not.toContain("password");
    expect(t.row()).toEqual(before);
    for (const s of t.statements) expect(s).not.toContain("password");
  });

  it("refuses a value that looks like a key or secret, and does not print it", async () => {
    const secrets = [
      ["--bucket", "0012a3b4c5d6e7f80000000001"],
      ["--secret-prefix", "AKIAABCDEFGHIJKLMNOP"],
      ["--second-copy-root", "sl.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
      ["--second-copy-root", "K001aBcDeFgHiJkLmNoPqRsTuVwXyZ01234"],
      ["--endpoint", "https://keyid:secretvalue@s3.test.example"],
      ["--second-copy-root", "x -----BEGIN PRIVATE KEY-----"],
    ];
    for (const [flag, value] of secrets) {
      const argv = ["--federation", "testfed", "--target", "staging", flag, value];
      let message = "";
      try {
        await runSetFederationPreservation(options(argv), setup().providers, () => {});
      } catch (e) {
        message = (e as Error).message;
      }
      try {
        parseArgs(argv);
      } catch (e) {
        message = message || (e as Error).message;
      }
      expect(message, `${flag} ${value}`).toMatch(/looks like a key or secret/);
      expect(message).not.toContain(value);
    }
  });

  it("tells a key-like value from the names and addresses it takes", () => {
    for (const v of [
      "zasqua-preservation",
      "ampl-preservation",
      "https://s3.us-west-004.backblazeb2.com",
      "Archivos Comunes/Imagenes/Preservación",
      "Preservación staging",
      "FEDERATION_NEOGRANADINA_PRESERVATION",
      "PRESERVATION_AMPL",
    ]) {
      expect(looksLikeSecret(v), v).toBe(false);
    }
    expect(looksLikeSecret("a".repeat(8) + "Z9".repeat(14))).toBe(true);
    expect(looksLikeSecret("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")).toBe(true);
  });

  it("refuses values of the wrong form", () => {
    const base = ["--federation", "testfed", "--target", "staging"];
    expect(() => parseArgs([...base, "--bucket", "Not_A_Bucket"])).toThrow(/bucket/);
    expect(() => parseArgs([...base, "--endpoint", "http://s3.test.example"])).toThrow(/https/);
    expect(() => parseArgs([...base, "--endpoint", "https://s3.test.example/path"])).toThrow(/https/);
    expect(() => parseArgs([...base, "--secret-prefix", "lower_case"])).toThrow(/secret prefix/);
    expect(() => parseArgs([...base, "--second-copy-type", "gdrive"])).toThrow(/second-copy-type/);
    expect(() => parseArgs([...base, "--second-copy-root", "  "])).toThrow(/second-copy-root/);
    for (const root of ["/Archivos Comunes/Imagenes/Preservación", "Preservación/", "a/../b", "a\\b", "a//b"]) {
      expect(() => parseArgs([...base, "--second-copy-root", root]), root).toThrow(/relative path/);
    }
    expect(parseArgs([...base, "--second-copy-root", "Archivos Comunes/Imagenes/Preservación"])).toBeTruthy();
    expect(() => parseArgs([...base, "--enable", "--disable"])).toThrow(/--enable or --disable/);
  });

  it("refuses a secret prefix whose runner secret names the spec validation rejects, by the spec's own rule", () => {
    const base = ["--federation", "testfed", "--target", "staging"];
    for (const prefix of ["GITHUB_ARCHIVE", "ACTIONS_X", "RUNNER_ARCHIVE", "RCLONE_REMOTE", "PIPELINE_COPY", "GITHUB"]) {
      expect(preservationSecretPrefixProblem(prefix), prefix).not.toBeNull();
      expect(() => parseArgs([...base, "--secret-prefix", prefix]), prefix).toThrow(/runner secret names .* rejects/);
    }
    // A name too long for the spec's pattern is refused the same way.
    const long = `P${"Q".repeat(100)}`;
    expect(preservationSecretPrefixProblem(long)).not.toBeNull();
    expect(() => parseArgs([...base, "--secret-prefix", long])).toThrow(/runner secret names .* rejects/);
    for (const prefix of ["PRESERVATION_TESTFED", "ARCHIVE_GITHUB", "GITHUBARCHIVE"]) {
      expect(preservationSecretPrefixProblem(prefix), prefix).toBeNull();
      expect(parseArgs([...base, "--secret-prefix", prefix]).values.preservation_secret_prefix).toBe(prefix);
    }
  });

  it("keeps the reserved prefixes in one place, the spec validation's", () => {
    const source = readFileSync(fileURLToPath(new URL("../../scripts/commands/set-federation-preservation.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/"(GITHUB|ACTIONS|RUNNER|RCLONE|PIPELINE)_"/);
    expect(source).toContain("preservationSecretPrefixProblem");
  });

  it("refuses to turn preservation on without a complete destination", async () => {
    const t = setup();
    await expect(
      runSetFederationPreservation(
        options(["--federation", "testfed", "--target", "staging", "--enable", "--bucket", "test-preservation"]),
        t.providers,
        t.log,
      ),
    ).rejects.toThrow(/preservation_endpoint.*preservation_secret_prefix|needs/);
  });

  it("refuses a second-copy type without its root", async () => {
    const t = setup();
    await expect(
      runSetFederationPreservation(
        options(["--federation", "testfed", "--target", "staging", "--second-copy-type", "dropbox"]),
        t.providers,
        t.log,
      ),
    ).rejects.toThrow(/second-copy/);
  });

  it("refuses a bucket or secret prefix another federation records", async () => {
    const t = setup();
    t.db.prepare("UPDATE federations SET preservation_bucket = 'test-preservation', preservation_secret_prefix = 'PRESERVATION_OTHER' WHERE id = 'fed-2'").run();
    await expect(runSetFederationPreservation(options(FULL), t.providers, t.log)).rejects.toThrow(/otherfed/);
    await expect(
      runSetFederationPreservation(
        options(["--federation", "testfed", "--target", "staging", "--secret-prefix", "PRESERVATION_OTHER"]),
        t.providers,
        t.log,
      ),
    ).rejects.toThrow(/otherfed/);
  });

  it("stops on an unknown federation", async () => {
    const t = setup();
    await expect(
      runSetFederationPreservation(options(["--federation", "nofed", "--target", "staging", "--disable"]), t.providers, t.log),
    ).rejects.toThrow(/nofed/);
  });

  it("parses the target and needs --confirm-production to apply against production", () => {
    expect(() => parseArgs(["--target", "staging", "--disable"])).toThrow(/--federation/);
    expect(() => parseArgs(["--federation", "testfed", "--disable"])).toThrow(/--target/);
    expect(() => parseArgs(["--federation", "testfed", "--target", "local", "--disable"])).toThrow(/--target/);
    expect(() => parseArgs(["--federation", "testfed", "--target", "production", "--disable", "--apply"])).toThrow(
      /--confirm-production/,
    );
    expect(parseArgs(["--federation", "testfed", "--target", "production", "--disable"]).apply).toBe(false);
    const ok = parseArgs(["--federation", "testfed", "--target", "production", "--disable", "--apply", "--confirm-production"]);
    expect(ok).toMatchObject({ federation: "testfed", target: "production", apply: true, enabled: false });
    expect(() => parseArgs(["--federation", "testfed", "--target", "staging"])).toThrow(/nothing to set/);
    expect(() => parseArgs(["--federation", "testfed", "--target", "staging", "--unknown"])).toThrow(/Unknown argument/);
  });
});

describe("set-federation-preservation: the copy policy", () => {
  const base = ["--federation", "testfed", "--target", "staging"];
  const stored = (t: ReturnType<typeof setup>) => {
    const v = t.row().preservation_policy;
    return v === null ? null : JSON.parse(String(v));
  };
  const files = (map: Record<string, string>) => (p: string) => {
    if (!(p in map)) throw new Error(`ENOENT: ${p}`);
    return map[p];
  };

  it("shows each policy field it would change, old and new, on a dry run, and writes nothing", async () => {
    const t = setup();
    await runSetFederationPreservation(parseArgs([...base, "--min-copies", "2", "--min-location-types", "2"]), t.providers, t.log);
    for (const s of t.statements) expect(s).toMatch(/^\s*SELECT/i);
    const out = t.lines.join("\n");
    expect(out).toContain("preservation_policy.minCopies: 3 -> 2");
    expect(out).not.toContain("minLocationTypes");
    expect(out).toMatch(/Dry run: nothing was written/);
    expect(stored(t)).toBeNull();
  });

  it("writes the whole policy, the stored one or the default with the change, in the guarded UPDATE", async () => {
    const t = setup();
    await runSetFederationPreservation(parseArgs([...base, "--min-copies", "2", "--min-location-types", "2", "--apply"]), t.providers, t.log);
    expect(stored(t)).toEqual({ ...DEFAULT_PRESERVATION_POLICY, minCopies: 2, minLocationTypes: 2 });
    expect(t.row()).toMatchObject({ preservation_enabled: 0, preservation_bucket: null });
    const update = t.statements.find((s) => /^\s*UPDATE/i.test(s))!;
    expect(update).toMatch(/preservation_policy IS NULL/);
    t.lines.length = 0;
    await runSetFederationPreservation(parseArgs([...base, "--min-copies", "2", "--apply"]), t.providers, t.log);
    expect(t.lines.join("\n")).toMatch(/No change/);
  });

  it("keeps the rest of the stored policy: the cadences of a policy file stay when only minCopies is set", async () => {
    const t = setup();
    const readFile = files({ "policy.json": JSON.stringify({ cadenceDays: { local: 30 }, locationCadenceDays: { dropbox: 60, nas: 14 } }) });
    await runSetFederationPreservation(parseArgs([...base, "--policy-file", "policy.json", "--apply"], readFile), t.providers, t.log);
    expect(stored(t)).toEqual({
      ...DEFAULT_PRESERVATION_POLICY,
      cadenceDays: { ...DEFAULT_PRESERVATION_POLICY.cadenceDays, local: 30 },
      locationCadenceDays: { dropbox: 60, nas: 14 },
    });
    await runSetFederationPreservation(parseArgs([...base, "--min-copies", "4", "--apply"]), t.providers, t.log);
    expect(stored(t)).toMatchObject({ minCopies: 4, cadenceDays: { local: 30 }, locationCadenceDays: { dropbox: 60, nas: 14 } });
    // The flags win over the file.
    const both = parseArgs([...base, "--policy-file", "p.json", "--min-copies", "5"], files({ "p.json": '{"minCopies": 2}' }));
    expect(both.policy).toMatchObject({ minCopies: 5 });
  });

  it("refuses a policy that does not validate before anything is read", () => {
    const refused: Array<[string[], Record<string, string>, RegExp]> = [
      [["--min-copies", "0"], {}, /minCopies/],
      [["--min-copies", "two"], {}, /--min-copies takes a whole number/],
      [["--min-copies", "2.5"], {}, /--min-copies takes a whole number/],
      [["--min-copies", "2", "--min-location-types", "3"], {}, /minLocationTypes/],
      [["--policy-file", "p.json"], { "p.json": '{"minCopies": 2, "copies": 2}' }, /copies/],
      [["--policy-file", "p.json"], { "p.json": '{"locationCadenceDays": {"dropbox": 200}}' }, /dropbox|179/i],
      [["--policy-file", "p.json"], { "p.json": "{not json" }, /p\.json is not JSON/],
      [["--policy-file", "p.json"], { "p.json": "[2]" }, /p\.json must hold a JSON object/],
    ];
    for (const [args, map, reason] of refused) {
      expect(() => parseArgs([...base, ...args], files(map)), args.join(" ")).toThrow(reason);
    }
  });

  it("refuses a policy that the stored one makes invalid, after the read and before any write", async () => {
    const t = setup();
    t.db.prepare("UPDATE federations SET preservation_policy = ? WHERE id = 'fed-1'")
      .run(JSON.stringify({ ...DEFAULT_PRESERVATION_POLICY, minCopies: 3, minLocationTypes: 3 }));
    await expect(runSetFederationPreservation(parseArgs([...base, "--min-copies", "2", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/minLocationTypes/);
    for (const s of t.statements) expect(s).toMatch(/^\s*SELECT/i);
  });

  it("refuses a key-like value given to a count flag without printing it", () => {
    const key = "AKIA1234567890ABCDEF";
    for (const flag of ["--min-copies", "--min-location-types"]) {
      let message = "";
      try {
        parseArgs([...base, flag, key]);
      } catch (e) {
        message = String((e as Error).message);
      }
      expect(message).toMatch(/looks like a key or secret/);
      expect(message).not.toContain(key);
    }
  });

  it("refuses a key-like value in any argument before using it, without printing it", () => {
    const key = "AKIA1234567890ABCDEF";
    for (const args of [
      ["--federation", key, "--target", "staging", "--disable"],
      ["--federation", "testfed", "--target", "staging", "--disable", key],
      ["--federation", "testfed", "--target", "staging", "--policy-file", key],
    ]) {
      let message = "";
      try {
        parseArgs(args, () => {
          throw new Error(`ENOENT: ${key}`);
        });
      } catch (e) {
        message = String((e as Error).message);
      }
      expect(message).toMatch(/looks like a key or secret/);
      expect(message).not.toContain(key);
    }
  });

  it("refuses a key-like value in the policy file without printing it", () => {
    const key = "K001abcdefghijklmnopqrstuvwxyzABC";
    const readFile = files({ "p.json": JSON.stringify({ minCopies: key }) });
    let message = "";
    try {
      parseArgs([...base, "--policy-file", "p.json"], readFile);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/key or secret/);
    expect(message).not.toContain(key);
  });

  it("stops without writing when the stored policy changed after it was read", async () => {
    const t = setup();
    t.setBeforeWrite(() => t.db.exec(`UPDATE federations SET preservation_policy = '${JSON.stringify({ ...DEFAULT_PRESERVATION_POLICY, minCopies: 5 })}' WHERE id = 'fed-1'`));
    await expect(runSetFederationPreservation(parseArgs([...base, "--min-copies", "2", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/changed after it was read/);
    expect(stored(t)).toMatchObject({ minCopies: 5 });
  });

  it("takes the policy flags as something to set", () => {
    expect(parseArgs([...base, "--min-copies", "2"]).policy).toEqual({ minCopies: 2 });
    expect(() => parseArgs([...base, "--min-copies", "2", "--apply", "--target", "production"])).toThrow(/--confirm-production/);
  });
});

describe("set-federation-preservation: the Dropbox root namespace", () => {
  const base = ["--federation", "testfed", "--target", "staging"];

  it("shows the namespace on a dry run and writes it on --apply", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--dropbox-root-namespace", "1234567890"]), t.providers, t.log);
    expect(t.lines.join("\n")).toContain("preservation_second_copy_root_namespace: (none) -> 1234567890");
    expect(t.row().preservation_second_copy_root_namespace).toBeNull();
    await runSetFederationPreservation(options([...FULL, "--dropbox-root-namespace", "1234567890", "--apply"]), t.providers, t.log);
    expect(t.row().preservation_second_copy_root_namespace).toBe("1234567890");
  });

  it("sets the namespace alone against a recorded Dropbox second copy", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    await runSetFederationPreservation(options([...base, "--dropbox-root-namespace", "42", "--apply"]), t.providers, t.log);
    expect(t.row()).toMatchObject({ preservation_second_copy_type: "dropbox", preservation_second_copy_root_namespace: "42" });
  });

  it("refuses a namespace that is not 1 to 20 digits", () => {
    for (const bad of ["abc", "12a4", "-1", "1.5", "123456789012345678901"]) {
      expect(() => parseArgs([...base, "--dropbox-root-namespace", bad])).toThrow(/namespace id, 1 to 20 digits/);
    }
    expect(parseArgs([...base, "--dropbox-root-namespace", "12345678901234567890"]).values)
      .toEqual({ preservation_second_copy_root_namespace: "12345678901234567890" });
  });

  it("refuses a namespace unless the second copy is on Dropbox", async () => {
    const none = setup();
    await expect(runSetFederationPreservation(options([...base, "--dropbox-root-namespace", "42"]), none.providers, none.log))
      .rejects.toThrow(/second copy of type dropbox/);
    const b2 = setup();
    await expect(runSetFederationPreservation(
      options([...base, "--second-copy-type", "b2", "--second-copy-root", "Test root", "--dropbox-root-namespace", "42"]),
      b2.providers, b2.log,
    )).rejects.toThrow(/second copy of type dropbox/);
  });

  it("clears the namespace, and needs it cleared to change the type away from dropbox", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--dropbox-root-namespace", "42", "--apply"]), t.providers, t.log);
    await expect(runSetFederationPreservation(options([...base, "--second-copy-type", "nas", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/clear-dropbox-root-namespace/);
    expect(t.row().preservation_second_copy_root_namespace).toBe("42");
    t.lines.length = 0;
    await runSetFederationPreservation(options([...base, "--clear-dropbox-root-namespace", "--apply"]), t.providers, t.log);
    expect(t.lines.join("\n")).toContain("preservation_second_copy_root_namespace: 42 -> (none)");
    expect(t.row().preservation_second_copy_root_namespace).toBeNull();
  });

  it("refuses a namespace change while the federation has a Dropbox copy, in any state", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    t.db.exec("INSERT INTO preservation_objects VALUES ('obj-1', 'fed-1'), ('obj-2', 'fed-2')");
    t.db.exec("INSERT INTO preservation_copies VALUES ('c-1', 'obj-1', 'b2', 'present'), ('c-2', 'obj-2', 'dropbox', 'present')");
    // Only B2 copies here, and another federation's Dropbox copy: allowed.
    await runSetFederationPreservation(options([...base, "--dropbox-root-namespace", "42", "--apply"]), t.providers, t.log);
    expect(t.row().preservation_second_copy_root_namespace).toBe("42");
    t.db.exec("INSERT INTO preservation_copies VALUES ('c-3', 'obj-1', 'dropbox', 'retired')");
    for (const argv of [["--dropbox-root-namespace", "43"], ["--clear-dropbox-root-namespace"]]) {
      await expect(runSetFederationPreservation(options([...base, ...argv, "--apply"]), t.providers, t.log))
        .rejects.toThrow(/has Dropbox copies registered/);
    }
    expect(t.row().preservation_second_copy_root_namespace).toBe("42");
    // Another column may still change.
    await runSetFederationPreservation(options([...base, "--min-copies", "2", "--apply"]), t.providers, t.log);
  });

  it("refuses setting a namespace when the Dropbox copy is registered after the read", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    t.db.exec("INSERT INTO preservation_objects VALUES ('obj-1', 'fed-1')");
    t.setBeforeWrite(() => t.db.exec("INSERT INTO preservation_copies VALUES ('c-1', 'obj-1', 'dropbox', 'present')"));
    await expect(runSetFederationPreservation(options([...base, "--dropbox-root-namespace", "42", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/changed after it was read/);
    expect(t.row().preservation_second_copy_root_namespace).toBeNull();
  });

  it("refuses a change of the Dropbox root while the federation has a Dropbox copy, in any state", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    t.db.exec("INSERT INTO preservation_objects VALUES ('obj-1', 'fed-1'), ('obj-2', 'fed-2')");
    t.db.exec("INSERT INTO preservation_copies VALUES ('c-1', 'obj-1', 'b2', 'present'), ('c-2', 'obj-2', 'dropbox', 'present')");
    // Only B2 copies here, and another federation's Dropbox copy: allowed.
    await runSetFederationPreservation(options([...base, "--second-copy-root", "Moved Root", "--apply"]), t.providers, t.log);
    expect(t.row().preservation_second_copy_root).toBe("Moved Root");
    t.db.exec("INSERT INTO preservation_copies VALUES ('c-3', 'obj-1', 'dropbox', 'retired')");
    await expect(runSetFederationPreservation(options([...base, "--second-copy-root", "Other Root", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/has Dropbox copies registered/);
    expect(t.row().preservation_second_copy_root).toBe("Moved Root");
    // The same root given again is no change.
    await runSetFederationPreservation(options([...base, "--second-copy-root", "Moved Root", "--min-copies", "2", "--apply"]), t.providers, t.log);
  });

  it("refuses a change of the Dropbox root when the Dropbox copy is registered after the read", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    t.db.exec("INSERT INTO preservation_objects VALUES ('obj-1', 'fed-1')");
    t.setBeforeWrite(() => t.db.exec("INSERT INTO preservation_copies VALUES ('c-1', 'obj-1', 'dropbox', 'present')"));
    await expect(runSetFederationPreservation(options([...base, "--second-copy-root", "Moved Root", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/changed after it was read/);
    expect(t.row().preservation_second_copy_root).toBe("Test Copia seguridad");
  });

  it("refuses a change of the Dropbox root or namespace while a preservation run of the federation is open", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    // Closed, expired, and another federation's: none stops the change.
    seedPreservationRun(t.db, "run-closed", "fed-1", { revoked: true });
    seedPreservationRun(t.db, "run-expired", "fed-1", { expired: true });
    seedPreservationRun(t.db, "run-other", "fed-2");
    await runSetFederationPreservation(options([...base, "--dropbox-root-namespace", "42", "--apply"]), t.providers, t.log);
    expect(t.row().preservation_second_copy_root_namespace).toBe("42");
    seedPreservationRun(t.db, "run-open", "fed-1");
    for (const argv of [["--dropbox-root-namespace", "43"], ["--clear-dropbox-root-namespace"], ["--second-copy-root", "Moved Root"]]) {
      await expect(runSetFederationPreservation(options([...base, ...argv, "--apply"]), t.providers, t.log))
        .rejects.toThrow(/preservation run open/);
    }
    expect(t.row()).toMatchObject({ preservation_second_copy_root_namespace: "42", preservation_second_copy_root: "Test Copia seguridad" });
    // Another column may still change.
    await runSetFederationPreservation(options([...base, "--min-copies", "2", "--apply"]), t.providers, t.log);
  });

  it("refuses a change of the second copy's type alone while a preservation run of the federation is open", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    seedPreservationRun(t.db, "run-open", "fed-1");
    await expect(runSetFederationPreservation(options([...base, "--second-copy-type", "nas", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/preservation run open/);
    expect(t.row().preservation_second_copy_type).toBe("dropbox");
  });

  it("refuses a change of the Dropbox namespace when a preservation run opens after the read", async () => {
    const t = setup();
    await runSetFederationPreservation(options([...FULL, "--apply"]), t.providers, t.log);
    t.setBeforeWrite(() => seedPreservationRun(t.db, "run-open", "fed-1"));
    await expect(runSetFederationPreservation(options([...base, "--dropbox-root-namespace", "42", "--apply"]), t.providers, t.log))
      .rejects.toThrow(/changed after it was read/);
    expect(t.row().preservation_second_copy_root_namespace).toBeNull();
  });

  it("refuses both namespace flags together", () => {
    expect(() => parseArgs([...base, "--dropbox-root-namespace", "42", "--clear-dropbox-root-namespace"]))
      .toThrow(/not both/);
    expect(parseArgs([...base, "--clear-dropbox-root-namespace"]).clearRootNamespace).toBe(true);
  });
});

// @version v0.12.0
