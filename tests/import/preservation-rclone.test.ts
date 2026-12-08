/**
 * Tests — reading bags through rclone without exposing the B2 key
 *
 * This suite pins `scripts/lib/preservation-cli/rclone.ts`. The rclone
 * store is driven with a fake exec and a fake Keychain, so nothing here
 * reaches the Keychain, rclone or the network:
 *
 *   - each call reads the key id and the key from the Keychain service
 *     `fisqua-ops` again, and hands them to rclone only in the
 *     environment of that call, as an rclone remote of type b2;
 *   - no argument of any call holds the key id or the key, no call is
 *     verbose, every call passes `--config /dev/null`, and no rclone
 *     variable of the operator's environment reaches rclone, the dump
 *     and log ones among them: only the remote's three are set;
 *   - a failed call's message carries neither the key id nor the key,
 *     even when rclone's stderr repeats them, and names the signal that
 *     stopped rclone when it has no exit status;
 *   - output that is not the JSON rclone gives is a failed call, named as
 *     such, never a language error;
 *   - the three operations: the folders under a prefix, a folder's
 *     objects with their sizes (and, when asked, each one's
 *     modification time and the backend's id, which rclone gives only
 *     without `--no-modtime`), and one file's bytes;
 *   - a Keychain entry that is missing stops the call before rclone
 *     starts;
 *   - a hashsum downloads each object (`--download`), as many at a time
 *     as asked (`--transfers`, which governs downloads, and `--checkers`
 *     held to the same number), and a hashsum that fails part way gives the hashes rclone
 *     printed before it stopped, its message redacted;
 *   - a Dropbox store passes the operator's rclone config file, given as
 *     a fixture path here, and names the configured remote; it sets and
 *     inherits no `RCLONE_*` variable and never reads the Keychain;
 *     `rclone config file` gives that file's path; with a Dropbox root
 *     namespace every call also passes `--dropbox-root-namespace <id>`,
 *     and without one every call names the remote with an empty
 *     `root_namespace` parameter (`dropbox,root_namespace='':`), so a
 *     namespace in the operator's remote cannot take its place; an id
 *     that is not 1 to 20 digits is refused before rclone starts; `readDropboxRootNamespace` gives the
 *     namespace a federation with a Dropbox second copy records, or
 *     null.
 *
 * The local store over the fixture bags is the same interface, read
 * from the filesystem.
 *
 * Every value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import {
  KEYCHAIN_SERVICE,
  OPS_REMOTE,
  localBagStore,
  rcloneBagStore,
  rcloneConfigFile,
  rcloneDropboxStore,
  readDropboxRootNamespace,
  type RcloneExec,
} from "../../scripts/lib/preservation-cli/rclone";
import { readErrorClass } from "../../scripts/lib/preservation-cli/check";

const KEY_ID = "test-key-id-0001";
const KEY = "test-application-key-secret";
const FIXTURES = fileURLToPath(new URL("./fixtures/preservation-bags", import.meta.url));

function fakes(outputs: Record<string, string>, keychainValues: Record<string, string | null> = {}) {
  const calls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
  const reads: string[] = [];
  const keychain = {
    read(service: string, account: string) {
      reads.push(`${service}/${account}`);
      if (account in keychainValues) return keychainValues[account];
      return account === "B2_APPLICATION_KEY_ID" ? KEY_ID : KEY;
    },
  };
  const exec: RcloneExec = (args, env) => {
    calls.push({ args, env });
    const out = outputs[args[2]]; // after `--config /dev/null`
    if (out === undefined) throw new Error(`unexpected rclone ${args[2]}`);
    return Buffer.from(out, "utf8");
  };
  return { calls, reads, keychain, exec };
}

const BASE_ENV = {
  PATH: "/usr/bin",
  RCLONE_VERBOSE: "2",
  RCLONE_LOG_LEVEL: "DEBUG",
  RCLONE_DUMP: "headers",
  RCLONE_DUMP_BODIES: "true",
  RCLONE_DUMP_HEADERS: "true",
  RCLONE_STATS_LOG_LEVEL: "DEBUG",
  RCLONE_B2_VERSIONS: "true",
  [`RCLONE_CONFIG_${OPS_REMOTE.toUpperCase()}_KEY`]: "stale-value",
};

describe("the rclone store", () => {
  it("lists folders, objects and reads a file, with the key only in each call's environment", async () => {
    const f = fakes({
      lsjson: "[]",
      cat: "BagIt-Version: 1.0\n",
    });
    const store = rcloneBagStore("test-bucket", { keychain: f.keychain, exec: f.exec, baseEnv: BASE_ENV });
    f.calls.length = 0;
    // The folders under a prefix.
    const dirsStore = rcloneBagStore("test-bucket", {
      keychain: f.keychain,
      baseEnv: BASE_ENV,
      exec: (args, env) => {
        f.calls.push({ args, env });
        if (args.includes("--dirs-only")) return Buffer.from(JSON.stringify([{ Path: "bag-a", Name: "bag-a", IsDir: true }]));
        if (args.includes("-R")) return Buffer.from(JSON.stringify([{ Path: "data/a.tif", Size: 12, IsDir: false }]));
        return Buffer.from("BagIt-Version: 1.0\n");
      },
    });
    expect(await dirsStore.listDirectories("co-ahr/")).toEqual(["bag-a"]);
    expect(await dirsStore.listObjects("co-ahr/bag-a")).toEqual([{ path: "data/a.tif", size: 12 }]);
    expect(Buffer.from(await dirsStore.cat("co-ahr/bag-a/bagit.txt")).toString("utf8")).toBe("BagIt-Version: 1.0\n");
    expect(store.location).toBe("b2:test-bucket");

    expect(f.calls).toHaveLength(3);
    for (const call of f.calls) {
      const joined = call.args.join(" ");
      expect(joined).not.toContain(KEY);
      expect(joined).not.toContain(KEY_ID);
      expect(call.args.some((a) => /^-v+$/.test(a) || a === "--verbose" || a.startsWith("--dump") || a.startsWith("--log-level"))).toBe(false);
      // No config file: rclone keeps its configuration in memory only.
      expect(call.args.slice(0, 2)).toEqual(["--config", "/dev/null"]);
      expect(call.args.filter((a) => a.startsWith("--config"))).toHaveLength(1);
      expect(call.args.some((a) => a.startsWith(`${OPS_REMOTE}:test-bucket/`))).toBe(true);
      const prefix = `RCLONE_CONFIG_${OPS_REMOTE.toUpperCase()}_`;
      expect(Object.keys(call.env).filter((k) => k.startsWith(prefix)).sort()).toEqual(
        [`${prefix}ACCOUNT`, `${prefix}KEY`, `${prefix}TYPE`].sort(),
      );
      expect(call.env[`${prefix}TYPE`]).toBe("b2");
      expect(call.env[`${prefix}ACCOUNT`]).toBe(KEY_ID);
      expect(call.env[`${prefix}KEY`]).toBe(KEY);
      expect(call.env.RCLONE_VERBOSE).toBeUndefined();
      expect(call.env.RCLONE_LOG_LEVEL).toBeUndefined();
      expect(call.env.RCLONE_DUMP).toBeUndefined();
      // Every inherited rclone variable is gone; only the remote's three are set.
      expect(Object.keys(call.env).filter((k) => k.startsWith("RCLONE_")).sort()).toEqual(
        [`${prefix}ACCOUNT`, `${prefix}KEY`, `${prefix}TYPE`].sort(),
      );
      expect(call.env.PATH).toBe("/usr/bin");
    }
    // The Keychain is read on every call, both entries, from fisqua-ops.
    expect(f.reads.filter((r) => r.startsWith(`${KEYCHAIN_SERVICE}/`))).toHaveLength(6);
    expect(new Set(f.reads)).toEqual(new Set([`${KEYCHAIN_SERVICE}/B2_APPLICATION_KEY_ID`, `${KEYCHAIN_SERVICE}/B2_APPLICATION_KEY`]));
  });

  it("stops before rclone starts when a Keychain entry is missing", async () => {
    const f = fakes({ lsjson: "[]" }, { B2_APPLICATION_KEY: null });
    const store = rcloneBagStore("test-bucket", { keychain: f.keychain, exec: f.exec, baseEnv: BASE_ENV });
    await expect(store.listDirectories("")).rejects.toThrow(/fisqua-ops.*B2_APPLICATION_KEY/);
    expect(f.calls).toHaveLength(0);
  });

  it("never puts the key in the message of a failed call", async () => {
    const f = fakes({});
    const store = rcloneBagStore("test-bucket", {
      keychain: f.keychain,
      baseEnv: BASE_ENV,
      exec: () => {
        throw Object.assign(new Error(`Command failed: rclone ... ${KEY}`), {
          status: 3,
          stderr: Buffer.from(`directory not found (account ${KEY_ID}, key ${KEY})`),
        });
      },
    });
    const err = await store.listObjects("co-ahr/missing").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("directory not found");
    expect((err as Error).message).not.toContain(KEY);
    expect((err as Error).message).not.toContain(KEY_ID);
  });
});

describe("hashsum", () => {
  it("downloads and hashes every object, as many at a time as asked", async () => {
    const f = fakes({});
    const H = "a".repeat(64);
    const store = rcloneBagStore("test-bucket", {
      keychain: f.keychain,
      baseEnv: BASE_ENV,
      exec: (args, env) => {
        f.calls.push({ args, env });
        return Buffer.from(`${H}  data/a.tif\n${H}  bagit.txt\n`);
      },
    });
    const result = await store.hashsum("co-ahr/bag-a", { transfers: 2 });
    expect(result).toEqual({ hashes: new Map([["data/a.tif", H], ["bagit.txt", H]]), complete: true, error: null });
    expect(f.calls[0].args).toEqual([
      "--config", "/dev/null", "hashsum", "sha256", "--download", "--transfers", "2", "--checkers", "2", `${OPS_REMOTE}:test-bucket/co-ahr/bag-a/`,
    ]);
  });

  it("gives what was hashed before a failure, with the key redacted", async () => {
    const f = fakes({});
    const H = "b".repeat(64);
    const store = rcloneBagStore("test-bucket", {
      keychain: f.keychain,
      baseEnv: BASE_ENV,
      exec: () => {
        throw Object.assign(new Error(`Command failed ${KEY}`), {
          status: 1,
          stdout: Buffer.from(`${H}  data/a.tif\n`),
          stderr: Buffer.from(`ERROR : data/b.tif: failed to open (key ${KEY})`),
        });
      },
    });
    const result = await store.hashsum("co-ahr/bag-a/", { transfers: 1 });
    expect(result.complete).toBe(false);
    expect(result.hashes).toEqual(new Map([["data/a.tif", H]]));
    expect(result.error).toContain("data/b.tif");
    expect(result.error).not.toContain(KEY);
  });
  it("names the signal that stopped rclone, so the failure reads as a stop", async () => {
    const f = fakes({});
    const store = rcloneBagStore("test-bucket", {
      keychain: f.keychain,
      baseEnv: BASE_ENV,
      exec: () => {
        throw Object.assign(new Error("Command failed"), { status: null, signal: "SIGKILL", stdout: Buffer.from(""), stderr: Buffer.from("") });
      },
    });
    const message = await store.hashFile("co-ahr/obj-a/v1/content/0001.jpg").then(() => "", (err: Error) => err.message);
    expect(message).toMatch(/signal SIGKILL/);
    expect(readErrorClass(message)).toBe("interrupted");
  });

  it("classes a failure with a signal as a stop before any word of rclone's stderr", () => {
    expect(readErrorClass("rclone hashsum co-ahr/obj-a/ failed (signal SIGINT): ERROR : v1/content/a.tif: i/o timeout")).toBe("interrupted");
    expect(readErrorClass("rclone cat co-ahr/obj-a/inventory.json failed (signal SIGTERM): 403 Forbidden")).toBe("interrupted");
    expect(readErrorClass("rclone cat co-ahr/obj-a/inventory.json failed (exit 1): 403 Forbidden")).toBe("refused");
  });

  it("hashes one object on its own", async () => {
    const f = fakes({});
    const H = "c".repeat(64);
    const store = rcloneBagStore("test-bucket", {
      keychain: f.keychain,
      baseEnv: BASE_ENV,
      exec: (args, env) => {
        f.calls.push({ args, env });
        return Buffer.from(`${H}  0001.jpg\n`);
      },
    });
    expect(await store.hashFile("co-ahr/obj-a/v1/content/0001.jpg")).toBe(H);
    expect(f.calls[0].args).toEqual([
      "--config", "/dev/null", "hashsum", "sha256", "--download", `${OPS_REMOTE}:test-bucket/co-ahr/obj-a/v1/content/0001.jpg`,
    ]);
  });
});

describe("the Dropbox store", () => {
  const CONFIG = "/fixture/rclone/rclone.conf";

  it("names the config file and the remote, and inherits no rclone variable", async () => {
    const f = fakes({});
    const reads: string[] = [];
    const store = rcloneDropboxStore("Copia seguridad AHR/", {
      remote: "dropbox",
      configFile: CONFIG,
      baseEnv: BASE_ENV,
      exec: (args, env) => {
        f.calls.push({ args, env });
        return Buffer.from(args[2] === "lsjson" ? "[]" : "");
      },
    });
    expect(store.location).toBe("dropbox:Copia seguridad AHR");
    await store.listObjects("co-ahr/bag-a");
    await store.hashsum("co-ahr/bag-a", { transfers: 1 });
    await store.cat("co-ahr/bag-a/bagit.txt");
    expect(f.calls).toHaveLength(3);
    for (const call of f.calls) {
      expect(call.args.slice(0, 2)).toEqual(["--config", CONFIG]);
      expect(call.args.filter((a) => a.startsWith("--config"))).toHaveLength(1);
      expect(call.args[call.args.length - 1].startsWith("dropbox,root_namespace='':Copia seguridad AHR/co-ahr/bag-a")).toBe(true);
      expect(call.args.some((a) => /^-v+$/.test(a) || a === "--verbose" || a.startsWith("--dump") || a.startsWith("--log-level"))).toBe(false);
      expect(Object.keys(call.env).filter((k) => k.startsWith("RCLONE_"))).toEqual([]);
      expect(call.env.PATH).toBe("/usr/bin");
    }
    expect(reads).toEqual([]);
    expect(f.reads).toEqual([]);
  });

  it("passes the root namespace on every call when one is given, and an empty one otherwise", async () => {
    for (const rootNamespace of ["1234567890", null, undefined]) {
      const calls: string[][] = [];
      const store = rcloneDropboxStore("Test team folder/Preservación", {
        remote: "dropbox",
        configFile: CONFIG,
        ...(rootNamespace === undefined ? {} : { rootNamespace }),
        baseEnv: BASE_ENV,
        exec: (args) => {
          calls.push(args);
          return Buffer.from(args.includes("lsjson") ? "[]" : "");
        },
      });
      await store.listDirectories("");
      await store.listObjects("co-ahr/obj-a");
      await store.hashsum("co-ahr/obj-a", { transfers: 1 });
      await store.cat("co-ahr/obj-a/inventory.json");
      expect(calls).toHaveLength(4);
      for (const args of calls) {
        expect(args.slice(0, 2)).toEqual(["--config", CONFIG]);
        if (rootNamespace) {
          expect(args.slice(2, 4)).toEqual(["--dropbox-root-namespace", rootNamespace]);
          expect(args.filter((a) => a === "--dropbox-root-namespace")).toHaveLength(1);
          expect(args.at(-1)!.startsWith("dropbox:Test team folder/Preservación")).toBe(true);
        } else {
          // rclone ignores an empty `--dropbox-root-namespace`; a parameter of the remote's name overrides its config.
          expect(args.some((a) => a.startsWith("--dropbox-root-namespace"))).toBe(false);
          expect(args.at(-1)!.startsWith("dropbox,root_namespace='':Test team folder/Preservación")).toBe(true);
        }
      }
    }
  });

  it("refuses a root namespace that is not 1 to 20 digits before rclone starts", () => {
    for (const bad of ["abc", "12 34", "123456789012345678901", "--config"]) {
      expect(() => rcloneDropboxStore("Test root", {
        remote: "dropbox",
        configFile: CONFIG,
        rootNamespace: bad,
        exec: () => {
          throw new Error("rclone started");
        },
      })).toThrow(/1 to 20 digits/);
    }
  });

  it("reads the root namespace a federation with a Dropbox second copy records", async () => {
    const answer = (row: Record<string, unknown> | null) => {
      const seen: string[] = [];
      return { seen, rows: async (sql: string) => (seen.push(sql), row ? [row] : []) };
    };
    const set = answer({ preservation_second_copy_type: "dropbox", preservation_second_copy_root_namespace: "42" });
    expect(await readDropboxRootNamespace(set.rows, "test'fed")).toBe("42");
    expect(set.seen[0]).toContain("WHERE slug = 'test''fed'");
    expect(await readDropboxRootNamespace(answer({ preservation_second_copy_type: "dropbox", preservation_second_copy_root_namespace: null }).rows, "testfed")).toBeNull();
    expect(await readDropboxRootNamespace(answer({ preservation_second_copy_type: "b2", preservation_second_copy_root_namespace: "42" }).rows, "testfed")).toBeNull();
    expect(await readDropboxRootNamespace(answer(null).rows, "testfed")).toBeNull();
    await expect(readDropboxRootNamespace(answer({ preservation_second_copy_type: "dropbox", preservation_second_copy_root_namespace: "4x2" }).rows, "testfed"))
      .rejects.toThrow(/1 to 20 digits/);
  });

  it("finds the operator's config file with rclone config file, inheriting no rclone variable", () => {
    const calls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
    const file = rcloneConfigFile({
      baseEnv: { ...BASE_ENV, RCLONE_CONFIG: "/elsewhere.conf" },
      exec: (args, env) => {
        calls.push({ args, env });
        return Buffer.from(`Configuration file is stored at:\n${CONFIG}\n`);
      },
    });
    expect(file).toBe(CONFIG);
    expect(calls[0].args).toEqual(["config", "file"]);
    expect(Object.keys(calls[0].env).filter((k) => k.startsWith("RCLONE_"))).toEqual([]);
  });

  it("a B2 store still keeps its configuration in memory", async () => {
    const f = fakes({ lsjson: "[]" });
    const store = rcloneBagStore("test-bucket", { keychain: f.keychain, exec: f.exec, baseEnv: BASE_ENV });
    await store.listObjects("co-ahr/bag-a");
    expect(f.calls[0].args.slice(0, 2)).toEqual(["--config", "/dev/null"]);
  });

  it("turns output that cannot be parsed into a failed call", async () => {
    const f = fakes({ lsjson: "[{not json" });
    const store = rcloneBagStore("test-bucket", { keychain: f.keychain, exec: f.exec, baseEnv: BASE_ENV });
    const err = await store.listObjects("co-ahr/bag-a").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect((err as Error).message).toMatch(/rclone lsjson co-ahr\/bag-a\/ returned output that could not be read/);
    const notArray = rcloneBagStore("test-bucket", { keychain: f.keychain, exec: () => Buffer.from('{"Path":"x"}'), baseEnv: BASE_ENV });
    await expect(notArray.listDirectories("")).rejects.toThrow(/could not be read/);
  });
});

describe("the local store", () => {
  it("lists a folder's objects with their modification times and the backend's ids when asked", async () => {
    const calls: string[][] = [];
    const store = rcloneBagStore("test-bucket", {
      keychain: { read: () => "test-value" },
      baseEnv: BASE_ENV,
      exec: (args) => {
        calls.push(args);
        return Buffer.from(JSON.stringify([{ Path: "v1/content/a.tif", Size: 12, ModTime: "2026-11-28T12:00:00.123456789Z", ID: "4_z-file-id" }]));
      },
    });
    expect(await store.listObjects("co-test/x", true, { versions: true })).toEqual([
      { path: "v1/content/a.tif", size: 12, modTime: "2026-11-28T12:00:00.123456789Z", id: "4_z-file-id" },
    ]);
    expect(calls[0]).not.toContain("--no-modtime");
    expect(await store.listObjects("co-test/x")).toEqual([{ path: "v1/content/a.tif", size: 12 }]);
    expect(calls[1]).toContain("--no-modtime");
  });

  it("reads the fixture bags through the same interface", async () => {
    const store = localBagStore(FIXTURES, "b2:test-bucket");
    expect(await store.listDirectories("co-ahr/")).toEqual([
      "co-ahr-not-t003-captures",
      "co-ahr-not-t003-captures-2022-24",
      "co-ahr-not-t004-captures",
      "co-ahr-transition-fondo-notarial",
    ]);
    const objects = await store.listObjects("co-ahr/co-ahr-not-t004-captures");
    expect(objects.map((o) => o.path)).toEqual([
      "bag-info.txt",
      "bagit.txt",
      "data/base/000001.jpg",
      "data/corrections/000001.jpg",
      "manifest-sha256.txt",
      "tagmanifest-sha256.txt",
    ]);
    expect(Buffer.from(await store.cat("co-ahr/co-ahr-not-t004-captures/bagit.txt")).toString("utf8")).toContain("BagIt-Version: 1.0");
  });
});

// @version v0.11.1
