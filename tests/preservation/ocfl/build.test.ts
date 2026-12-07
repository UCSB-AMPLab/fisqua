/**
 * Tests — building and serialising an OCFL inventory, its sidecar and
 * the declarations
 *
 * This suite pins `app/lib/preservation/ocfl/build.ts`, `sidecar.ts` and
 * `declarations.ts`:
 *
 *   - a three-version build: a file unchanged across versions is stored
 *     once, at the content path of the version that first added its
 *     digest; a changed file is stored again in the version that changed
 *     it; a file removed from a version leaves its content where it was;
 *     two logical files with one digest are stored once; the result
 *     validates, with only the warnings that follow from SHA-256 (W004)
 *     and an id that is not a URI (W005);
 *   - bad input is refused;
 *   - serialisation: keys in a stable order, two-space JSON, a trailing
 *     newline, and round trips through parse;
 *   - the sidecar: its name, its text, and the check of a sidecar
 *     against the inventory's bytes (E059, E060, E061);
 *   - the object and storage root declarations.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { buildInventory, inventoryDigest, serialiseInventory, type BuildInput } from "../../../app/lib/preservation/ocfl/build";
import { parseInventory, validateInventory } from "../../../app/lib/preservation/ocfl/inventory";
import { checkSidecar, sidecarName, sidecarText } from "../../../app/lib/preservation/ocfl/sidecar";
import { OBJECT_DECLARATION, STORAGE_ROOT_DECLARATION } from "../../../app/lib/preservation/ocfl/declarations";

const h = (c: string) => c.repeat(64);
const A = h("a");
const B = h("b");
const B2 = h("2");
const C = h("c");
const M1 = h("1");
const M2 = h("3");

const user = { name: "Neogranadina", address: "mailto:preservation@example.org" };

function threeVersions(): BuildInput {
  return {
    id: "co-ahrb/co-ahrb-not-n1-001",
    versions: [
      {
        created: "2026-07-01T10:00:00Z",
        message: "Delivery 1",
        user,
        files: [
          { logicalPath: "captures/a.tif", contentPath: "captures/a.tif", sha256: A },
          { logicalPath: "captures/b.tif", contentPath: "captures/b.tif", sha256: B },
          { logicalPath: "metadata/original-paths.tsv", contentPath: "metadata/original-paths.tsv", sha256: M1 },
        ],
      },
      {
        created: "2026-08-01T10:00:00Z",
        message: "Rescan of b, and c",
        user,
        files: [
          { logicalPath: "captures/a.tif", contentPath: "captures/a.tif", sha256: A },
          { logicalPath: "captures/b.tif", contentPath: "captures/b.tif", sha256: B2 },
          { logicalPath: "captures/c.tif", contentPath: "captures/c.tif", sha256: C },
          { logicalPath: "metadata/original-paths.tsv", contentPath: "metadata/original-paths.tsv", sha256: M2 },
        ],
      },
      {
        created: "2026-09-01T10:00:00Z",
        message: "Remove c; d is a copy of a",
        user,
        files: [
          { logicalPath: "captures/a.tif", contentPath: "captures/a.tif", sha256: A },
          { logicalPath: "captures/b.tif", contentPath: "captures/b.tif", sha256: B2 },
          { logicalPath: "captures/d.tif", contentPath: "captures/d.tif", sha256: A },
          { logicalPath: "metadata/original-paths.tsv", contentPath: "metadata/original-paths.tsv", sha256: M2 },
        ],
      },
    ],
  };
}

describe("buildInventory", () => {
  it("builds three versions as forward deltas", () => {
    const inv = buildInventory(threeVersions());
    expect(inv.id).toBe("co-ahrb/co-ahrb-not-n1-001");
    expect(inv.type).toBe("https://ocfl.io/1.1/spec/#inventory");
    expect(inv.digestAlgorithm).toBe("sha256");
    expect(inv.head).toBe("v3");
    expect(inv.contentDirectory).toBeUndefined();
    expect(inv.manifest).toEqual({
      [A]: ["v1/content/captures/a.tif"],
      [B]: ["v1/content/captures/b.tif"],
      [M1]: ["v1/content/metadata/original-paths.tsv"],
      [B2]: ["v2/content/captures/b.tif"],
      [C]: ["v2/content/captures/c.tif"],
      [M2]: ["v2/content/metadata/original-paths.tsv"],
    });
    expect(Object.keys(inv.versions)).toEqual(["v1", "v2", "v3"]);
    expect(inv.versions.v3.state).toEqual({
      [A]: ["captures/a.tif", "captures/d.tif"],
      [B2]: ["captures/b.tif"],
      [M2]: ["metadata/original-paths.tsv"],
    });
    expect(inv.versions.v2.message).toBe("Rescan of b, and c");
    expect(inv.versions.v2.user).toEqual(user);
    expect(inv.versions.v1.created).toBe("2026-07-01T10:00:00Z");
    // No v3 content: every v3 digest was stored before.
    expect(Object.values(inv.manifest).flat().some((p) => p.startsWith("v3/"))).toBe(false);
  });

  it("validates, warning only for sha256 and the id", () => {
    const r = validateInventory(buildInventory(threeVersions()));
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.code).sort()).toEqual(["W004", "W005"]);
  });

  it("stores two files with one digest once, at the first file's path", () => {
    const input = threeVersions();
    input.versions = [input.versions[0]];
    input.versions[0].files.push({ logicalPath: "captures/a-copy.tif", contentPath: "captures/a-copy.tif", sha256: A });
    const inv = buildInventory(input);
    expect(inv.manifest[A]).toEqual(["v1/content/captures/a.tif"]);
    expect(inv.versions.v1.state[A]).toEqual(["captures/a-copy.tif", "captures/a.tif"]);
  });

  it("takes uppercase digests as lowercase", () => {
    const input = threeVersions();
    input.versions[0].files[0].sha256 = "A".repeat(64);
    const inv = buildInventory(input);
    expect(inv.manifest[A]).toEqual(["v1/content/captures/a.tif"]);
  });

  it("honours a content directory", () => {
    const inv = buildInventory({ ...threeVersions(), contentDirectory: "files" });
    expect(inv.contentDirectory).toBe("files");
    expect(inv.manifest[A]).toEqual(["v1/files/captures/a.tif"]);
    expect(validateInventory(inv).errors).toEqual([]);
  });

  it("refuses bad input", () => {
    const bad: Array<(i: BuildInput) => void> = [
      (i) => (i.versions[0].files[0].sha256 = "xyz"),
      (i) => (i.versions[0].files[0].logicalPath = "../a.tif"),
      (i) => (i.versions[0].files[0].contentPath = "/captures/a.tif"),
      (i) => (i.versions[0].files[1].logicalPath = "captures/a.tif"),
      (i) => (i.versions[0].files[1].logicalPath = "captures/a.tif/x"),
      (i) => (i.versions[0].created = "1 July"),
      (i) => (i.versions[0].created = "2026-07-01T10:00:60Z"),
      (i) => (i.versions = []),
      (i) => (i.id = ""),
      // A new digest whose content path a stored file already takes.
      (i) => (i.versions[1].files[2].contentPath = "captures/b.tif"),
    ];
    for (const breakIt of bad) {
      const input = threeVersions();
      breakIt(input);
      expect(() => buildInventory(input)).toThrow();
    }
  });
});

describe("serialiseInventory", () => {
  it("writes keys in a stable order, two-space JSON and a trailing newline", () => {
    const inv = buildInventory({
      id: "x",
      versions: [
        {
          created: "2026-07-01T10:00:00Z",
          message: "m",
          user: { name: "N" },
          files: [{ logicalPath: "f", contentPath: "f", sha256: A }],
        },
      ],
    });
    expect(serialiseInventory(inv)).toBe(
      [
        "{",
        `  "digestAlgorithm": "sha256",`,
        `  "head": "v1",`,
        `  "id": "x",`,
        `  "manifest": {`,
        `    "${A}": [`,
        `      "v1/content/f"`,
        `    ]`,
        `  },`,
        `  "type": "https://ocfl.io/1.1/spec/#inventory",`,
        `  "versions": {`,
        `    "v1": {`,
        `      "created": "2026-07-01T10:00:00Z",`,
        `      "message": "m",`,
        `      "state": {`,
        `        "${A}": [`,
        `          "f"`,
        `        ]`,
        `      },`,
        `      "user": {`,
        `        "name": "N"`,
        `      }`,
        `    }`,
        `  }`,
        "}",
        "",
      ].join("\n"),
    );
  });

  it("is the same whatever order the object was built in", () => {
    const inv = buildInventory(threeVersions());
    const shuffled = JSON.parse(JSON.stringify(inv), function (_k, v) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        return Object.fromEntries(Object.entries(v).reverse());
      }
      return Array.isArray(v) ? [...v].reverse() : v;
    });
    expect(serialiseInventory(shuffled)).toBe(serialiseInventory(inv));
  });

  it("orders versions by number past v9", () => {
    const files = [{ logicalPath: "f", contentPath: "f", sha256: A }];
    const v = { created: "2026-07-01T10:00:00Z", message: "m", user: { name: "N" }, files };
    const inv = buildInventory({ id: "x", versions: Array(11).fill(v) });
    const text = serialiseInventory(inv);
    expect(text.indexOf(`"v9"`)).toBeLessThan(text.indexOf(`"v10"`));
    expect(inv.head).toBe("v11");
  });

  it("round trips through parse", () => {
    const inv = buildInventory(threeVersions());
    const text = serialiseInventory(inv);
    const { inventory, report } = parseInventory(text);
    expect(report.errors).toEqual([]);
    expect(inventory).toEqual(inv);
    expect(serialiseInventory(inventory!)).toBe(text);
  });
});

describe("the sidecar", () => {
  it("is named for the algorithm", () => {
    expect(sidecarName("sha256")).toBe("inventory.json.sha256");
    expect(sidecarName("sha512")).toBe("inventory.json.sha512");
  });

  it("holds the inventory's digest, a space, inventory.json and a newline", async () => {
    const text = serialiseInventory(buildInventory(threeVersions()));
    const bytes = new TextEncoder().encode(text);
    const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(await inventoryDigest(text)).toBe(expected);
    expect(await inventoryDigest(bytes)).toBe(expected);
    expect(sidecarText(expected)).toBe(`${expected} inventory.json\n`);
    const r = await checkSidecar(sidecarText(expected), bytes, "sha256");
    expect(r.errors).toEqual([]);
  });

  it("accepts tabs, several spaces, no final newline and uppercase hex", async () => {
    const bytes = new TextEncoder().encode("{}\n");
    const d = await inventoryDigest(bytes);
    for (const text of [`${d}\tinventory.json\n`, `${d}   inventory.json`, `${d.toUpperCase()} inventory.json\n`]) {
      expect((await checkSidecar(text, bytes, "sha256")).errors).toEqual([]);
    }
  });

  it("checks sha512 too", async () => {
    const bytes = new TextEncoder().encode("{}\n");
    const d = await inventoryDigest(bytes, "sha512");
    expect(d).toHaveLength(128);
    expect((await checkSidecar(sidecarText(d), bytes, "sha512")).errors).toEqual([]);
  });

  it("a digest that does not match is E060", async () => {
    const bytes = new TextEncoder().encode("{}\n");
    const r = await checkSidecar(sidecarText("0".repeat(64)), bytes, "sha256");
    expect(r.errors.map((e) => e.code)).toEqual(["E060"]);
  });

  it("a malformed line is E061", async () => {
    const bytes = new TextEncoder().encode("{}\n");
    const d = await inventoryDigest(bytes);
    for (const text of [d, `${d} inventory.json.sha256\n`, `${d} inventory.json\nmore\n`, "", `x${d.slice(1)} inventory.json`]) {
      const r = await checkSidecar(text, bytes, "sha256");
      expect(r.errors.map((e) => e.code)).toEqual(["E061"]);
    }
  });

  it("a digest of another algorithm's length is E059", async () => {
    const bytes = new TextEncoder().encode("{}\n");
    const d = await inventoryDigest(bytes, "sha512");
    const r = await checkSidecar(sidecarText(d), bytes, "sha256");
    expect(r.errors.map((e) => e.code)).toEqual(["E059"]);
  });
});

describe("declarations", () => {
  it("name the object and the storage root, with their exact contents", () => {
    expect(OBJECT_DECLARATION).toEqual({ name: "0=ocfl_object_1.1", content: "ocfl_object_1.1\n" });
    expect(STORAGE_ROOT_DECLARATION).toEqual({ name: "0=ocfl_1.1", content: "ocfl_1.1\n" });
  });
});

// @version v0.11.0
