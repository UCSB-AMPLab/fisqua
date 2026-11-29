/**
 * Tests — the operator command that sets a federation's preservation
 *
 * This suite pins `scripts/commands/set-federation-preservation.ts`. The
 * database is an in-memory SQLite with a stand-in `federations` table, to
 * which the real migration 0130 is applied. Nothing here reaches D1 or a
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
 *     endpoint with no path, a secret prefix, a second-copy type;
 *   - turning preservation on needs a bucket, an endpoint and a secret
 *     prefix, recorded or given; a second-copy type needs its root;
 *   - a bucket or secret prefix another federation records is refused;
 *   - an unknown federation stops the command;
 *   - the arguments: `--federation`, `--target staging|production`, and
 *     `--confirm-production` for `--apply` against production.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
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

const migration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0130_preservation_registry.sql", import.meta.url)),
  "utf8",
);

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL)");
  db.exec(migration.split("--> statement-breakpoint").join("\n"));
  db.prepare("INSERT INTO federations (id, slug, name) VALUES (?, ?, ?), (?, ?, ?)").run(
    "fed-1", "testfed", "Test federation",
    "fed-2", "otherfed", "Other federation",
  );
  const statements: string[] = [];
  const lines: string[] = [];
  let beforeWrite: (() => void) | null = null;
  const providers = {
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

const FULL = [
  "--federation", "testfed",
  "--target", "staging",
  "--enable",
  "--bucket", "test-preservation",
  "--endpoint", "https://s3.us-west-000.backblazeb2.test.example",
  "--second-copy-type", "dropbox",
  "--second-copy-root", "/Test Copia seguridad",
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
    expect(out).toContain("preservation_second_copy_root: (none) -> /Test Copia seguridad");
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
      preservation_second_copy_root: "/Test Copia seguridad",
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
      ["--second-copy-root", "/sl.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
      ["--second-copy-root", "/K001aBcDeFgHiJkLmNoPqRsTuVwXyZ01234"],
      ["--endpoint", "https://keyid:secretvalue@s3.test.example"],
      ["--second-copy-root", "/x -----BEGIN PRIVATE KEY-----"],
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
      "/Imagenes/Copia seguridad AHR",
      "/AMPL/Copia seguridad SBMAL",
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
    expect(() => parseArgs([...base, "--enable", "--disable"])).toThrow(/--enable or --disable/);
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

// @version v0.10.0
