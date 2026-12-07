/**
 * Tests — checking an object's listing against its inventory
 *
 * This suite pins `app/lib/preservation/ocfl/listing.ts`. The listing is
 * the §5.2 object's file tree as the spec shows it (`fixtures.ts`): the
 * declaration, the root inventory and sidecar, each version's inventory
 * and sidecar, `v1` holding three files and `v2` one, `v3` no content.
 * It validates clean; then one thing is broken at a time:
 *
 *   - the declaration missing or doubled (E003), or of the wrong size
 *     (E007);
 *   - the root inventory missing (E063), or of another size than the head
 *     version's copy (E064); a sidecar missing (E058);
 *   - a version's inventory missing (W010; an error under Fisqua's
 *     policy, `PRESERVATION_LISTING_POLICY`), or a whole version directory
 *     (E010);
 *   - each version's sidecar read by that version's own algorithm, so an
 *     object whose digest algorithm changed validates;
 *   - an unexpected file at the root (E001), directly in `extensions/`
 *     (E067), or directly in a version directory (E015), or a content
 *     file the manifest does not name (E023); a directory in a version
 *     other than the content directory is ignored with W002;
 *   - a file the manifest names missing (E092).
 *
 * `extensions/` and `logs/` are allowed at the root, and keys ending in
 * `/` (folder markers some stores write) are ignored.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import {
  PRESERVATION_LISTING_POLICY,
  VERSION_INVENTORY_REQUIRED,
  validateObjectListing,
  type ListingEntry,
} from "../../../app/lib/preservation/ocfl/listing";
import type { Inventory } from "../../../app/lib/preservation/ocfl/inventory";
import { versionedInventory } from "./fixtures";

const inv = versionedInventory() as unknown as Inventory;

function listing(): ListingEntry[] {
  return [
    { path: "0=ocfl_object_1.1", size: 16 },
    { path: "inventory.json", size: 2000 },
    { path: "inventory.json.sha512", size: 144 },
    { path: "v1/inventory.json", size: 900 },
    { path: "v1/inventory.json.sha512", size: 144 },
    { path: "v1/content/empty.txt", size: 0 },
    { path: "v1/content/foo/bar.xml", size: 10 },
    { path: "v1/content/image.tiff", size: 1000 },
    { path: "v2/inventory.json", size: 1500 },
    { path: "v2/inventory.json.sha512", size: 144 },
    { path: "v2/content/foo/bar.xml", size: 11 },
    { path: "v3/inventory.json", size: 2000 },
    { path: "v3/inventory.json.sha512", size: 144 },
  ];
}

const codes = (entries: ListingEntry[]) => {
  const r = validateObjectListing(inv, entries);
  return { errors: [...new Set(r.errors.map((e) => e.code))].sort(), warnings: [...new Set(r.warnings.map((e) => e.code))].sort() };
};
const without = (path: string) => listing().filter((e) => e.path !== path);
const plus = (...entries: ListingEntry[]) => [...listing(), ...entries];

describe("validateObjectListing", () => {
  it("passes the spec's object", () => {
    expect(codes(listing())).toEqual({ errors: [], warnings: [] });
  });

  it("allows extensions/ and logs/, and ignores folder markers", () => {
    expect(
      codes(plus({ path: "extensions/0001-x/config.json", size: 5 }, { path: "logs/2026.log", size: 5 }, { path: "v1/content/", size: 0 })),
    ).toEqual({ errors: [], warnings: [] });
  });

  it("a missing declaration, or a second one, is E003", () => {
    expect(codes(without("0=ocfl_object_1.1")).errors).toEqual(["E003"]);
    expect(codes(plus({ path: "0=ocfl_object_1.0", size: 16 })).errors).toEqual(["E003"]);
  });

  it("a declaration of the wrong size is E007", () => {
    const l = listing();
    l[0] = { path: "0=ocfl_object_1.1", size: 15 };
    expect(codes(l).errors).toEqual(["E007"]);
  });

  it("a missing root inventory is E063; a missing sidecar is E058", () => {
    expect(codes(without("inventory.json")).errors).toEqual(["E063"]);
    expect(codes(without("inventory.json.sha512")).errors).toEqual(["E058"]);
    expect(codes(without("v2/inventory.json.sha512")).errors).toEqual(["E058"]);
  });

  it("a root inventory of another size than the head's copy is E064", () => {
    const l = listing();
    l[1] = { path: "inventory.json", size: 2001 };
    expect(codes(l).errors).toEqual(["E064"]);
  });

  it("a version without its inventory is W010", () => {
    const l = without("v2/inventory.json").filter((e) => e.path !== "v2/inventory.json.sha512");
    expect(codes(l)).toEqual({ errors: [], warnings: ["W010"] });
  });

  it("an object with inventories only at the root is valid, with W010; under Fisqua's policy it is not", () => {
    // Two versions, both with content, so their directories exist without inventories.
    const twoVersions = versionedInventory();
    delete twoVersions.versions.v3;
    twoVersions.head = "v2";
    const l = listing().filter((e) => !/^v\d\/inventory\.json/.test(e.path) && !e.path.startsWith("v3/"));
    const plain = validateObjectListing(twoVersions as unknown as Inventory, l);
    expect(plain.errors).toEqual([]);
    expect([...new Set(plain.warnings.map((w) => w.code))]).toEqual(["W010"]);
    const policy = validateObjectListing(twoVersions as unknown as Inventory, l, { policy: PRESERVATION_LISTING_POLICY });
    expect(PRESERVATION_LISTING_POLICY.requireVersionInventories).toBe(true);
    expect(policy.errors.map((e) => e.code)).toEqual([VERSION_INVENTORY_REQUIRED, VERSION_INVENTORY_REQUIRED]);
    expect(VERSION_INVENTORY_REQUIRED).not.toMatch(/^[EW]\d{3}$/);
  });

  it("the full object passes under Fisqua's policy", () => {
    expect(validateObjectListing(inv, listing(), { policy: PRESERVATION_LISTING_POLICY })).toEqual({ errors: [], warnings: [] });
  });

  it("reads each version's sidecar by that version's algorithm", () => {
    // v1 was written with sha256; the object moved to sha512 in v2.
    const l = listing().map((e) => (e.path === "v1/inventory.json.sha512" ? { ...e, path: "v1/inventory.json.sha256" } : e));
    expect(validateObjectListing(inv, l, { versionDigestAlgorithms: { v1: "sha256" } })).toEqual({ errors: [], warnings: [] });
    // Without being told, either content algorithm's sidecar is accepted.
    expect(validateObjectListing(inv, l)).toEqual({ errors: [], warnings: [] });
    // Told sha512, the sha256 sidecar is out of place and the sha512 one is missing.
    const told = validateObjectListing(inv, l, { versionDigestAlgorithms: { v1: "sha512" } });
    expect(told.errors.map((e) => e.code).sort()).toEqual(["E015", "E058"]);
    // The head's copy is the root inventory, so its sidecar takes the root's algorithm unasked.
    const head = listing().map((e) => (e.path === "v3/inventory.json.sha512" ? { ...e, path: "v3/inventory.json.sha256" } : e));
    expect(validateObjectListing(inv, head).errors.map((e) => e.code).sort()).toEqual(["E015", "E058"]);
    // Two sidecars beside one inventory is E015.
    expect(codes(plus({ path: "v1/inventory.json.sha256", size: 72 })).errors).toEqual(["E015"]);
  });

  it("a sidecar without its inventory is E015", () => {
    expect(codes(without("v2/inventory.json")).errors).toEqual(["E015"]);
  });

  it("a whole version directory missing is E010", () => {
    const l = listing().filter((e) => !e.path.startsWith("v2/"));
    expect(codes(l).errors).toContain("E010");
  });

  it("an unexpected file at the root is E001", () => {
    for (const path of ["notes.txt", "v4/content/x", "inventory.json.md5", "content/x"]) {
      expect(codes(plus({ path, size: 1 })).errors).toEqual(["E001"]);
    }
  });

  it("an unexpected file directly in a version directory is E015", () => {
    for (const path of ["v2/notes.txt", "v3/inventory.json.md5"]) {
      expect(codes(plus({ path, size: 1 })).errors).toEqual(["E015"]);
    }
  });

  it("a directory in a version other than its content is ignored, with W002", () => {
    expect(codes(plus({ path: "v2/other/x.tif", size: 1 }))).toEqual({ errors: [], warnings: ["W002"] });
  });

  it("a file directly in extensions/ is E067", () => {
    expect(codes(plus({ path: "extensions/loose.txt", size: 1 })).errors).toEqual(["E067"]);
  });

  it("a content file the manifest does not name is E023", () => {
    expect(codes(plus({ path: "v3/content/image.tiff", size: 1 })).errors).toEqual(["E023"]);
    expect(codes(plus({ path: "v1/content/foo/baz.xml", size: 1 })).errors).toEqual(["E023"]);
  });

  it("a file the manifest names, missing, is E092", () => {
    expect(codes(without("v1/content/image.tiff")).errors).toEqual(["E092"]);
  });

  it("follows the content directory", () => {
    const withDir = versionedInventory();
    withDir.contentDirectory = "files";
    for (const k of Object.keys(withDir.manifest)) withDir.manifest[k] = withDir.manifest[k].map((p: string) => p.replace("/content/", "/files/"));
    const l = listing().map((e) => ({ ...e, path: e.path.replace("/content/", "/files/") }));
    const r = validateObjectListing(withDir as unknown as Inventory, l);
    expect(r.errors).toEqual([]);
    const wrong = validateObjectListing(withDir as unknown as Inventory, listing());
    expect(wrong.errors.map((e) => e.code)).toContain("E092");
    expect(wrong.warnings.map((e) => e.code)).toContain("W002");
  });
});

// @version v0.11.0
