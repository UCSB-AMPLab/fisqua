/**
 * Tests — OCFL inventory parsing and validation
 *
 * This suite pins `app/lib/preservation/ocfl/inventory.ts`, the check of
 * an inventory against OCFL 1.1 §3.5. It starts from the spec's own
 * examples (`fixtures.ts`), which validate clean, and breaks one thing
 * at a time, expecting the spec's validation code for it:
 *
 *   - the JSON and the required keys (E033, E036, E041, E102), the type
 *     (E038), the id (E037, W005);
 *   - the digest algorithm: sha512 clean, sha256 with W004, anything else
 *     E025; digests as lowercase hex of the algorithm's length (E030,
 *     E031) in either case, and unique regardless of case (E096); an
 *     inventory from another tool with uppercase digests validates;
 *   - the version sequence (E009, E011, E012, E040, E044, E104, E105,
 *     W001) and each version's created, state, message and user (E047,
 *     E048, E049, E054, E094, W007, W008, W009);
 *   - the manifest and the states agreeing (E050, E092, E106, E107);
 *   - content and logical paths (E042, E095, E098, E099, E100, E101,
 *     E052, E053), and the content directory (E017);
 *   - the fixity block (E057, E093, E097, E111): the spec's algorithms
 *     and extension 0009's are checked, any other is ignored.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import {
  parseInventory,
  validateInventory,
  type OcflReport,
} from "../../../app/lib/preservation/ocfl/inventory";
import { BAR_V1, BAR_V2, EMPTY_SHA512, IMAGE, minimalInventory, stand, versionedInventory } from "./fixtures";

const errorCodes = (r: OcflReport) => [...new Set(r.errors.map((e) => e.code))].sort();
const warningCodes = (r: OcflReport) => [...new Set(r.warnings.map((e) => e.code))].sort();

describe("the spec's examples", () => {
  it("validate clean", () => {
    for (const inv of [minimalInventory(), versionedInventory()]) {
      const r = validateInventory(inv);
      expect(r.errors).toEqual([]);
      expect(r.warnings).toEqual([]);
    }
  });

  it("parse from JSON text", () => {
    const { inventory, report } = parseInventory(JSON.stringify(versionedInventory()));
    expect(report.errors).toEqual([]);
    expect(inventory?.id).toBe("ark:/12345/bcd987");
    expect(inventory?.head).toBe("v3");
  });
});

describe("parseInventory", () => {
  it("refuses text that is not JSON, or not an object, with E033", () => {
    for (const text of ["{", "[]", "null", '"inventory"']) {
      const { inventory, report } = parseInventory(text);
      expect(inventory).toBeNull();
      expect(errorCodes(report)).toEqual(["E033"]);
    }
  });

  it("gives no inventory when it has errors", () => {
    const inv = versionedInventory();
    delete inv.head;
    const { inventory, report } = parseInventory(JSON.stringify(inv));
    expect(inventory).toBeNull();
    expect(errorCodes(report)).toContain("E036");
  });
});

describe("required keys", () => {
  it.each(["id", "type", "digestAlgorithm", "head"])("missing %s is E036", (key) => {
    const inv = versionedInventory();
    delete inv[key];
    expect(errorCodes(validateInventory(inv))).toContain("E036");
  });

  it.each(["manifest", "versions"])("missing %s is E041", (key) => {
    const inv = versionedInventory();
    delete inv[key];
    expect(errorCodes(validateInventory(inv))).toContain("E041");
  });

  it("an unknown key is E102", () => {
    const inv = versionedInventory();
    inv.notes = "x";
    expect(errorCodes(validateInventory(inv))).toEqual(["E102"]);
  });

  it("an unknown key in a version or a user is E102", () => {
    const inv = versionedInventory();
    inv.versions.v2.extra = 1;
    inv.versions.v3.user.phone = "1";
    expect(errorCodes(validateInventory(inv))).toEqual(["E102"]);
  });

  it("the wrong type URI is E038", () => {
    const inv = versionedInventory();
    inv.type = "https://ocfl.io/1.0/spec/#inventory";
    expect(errorCodes(validateInventory(inv))).toEqual(["E038"]);
  });

  it("an empty or non-string id is E037", () => {
    for (const id of ["", 42]) {
      const inv = versionedInventory();
      inv.id = id;
      expect(errorCodes(validateInventory(inv))).toContain("E037");
    }
  });

  it("an id that is not a URI is W005", () => {
    const inv = versionedInventory();
    inv.id = "co-ahrb/co-ahrb-not-n1-001";
    const r = validateInventory(inv);
    expect(r.errors).toEqual([]);
    expect(warningCodes(r)).toEqual(["W005"]);
  });

  it("contentDirectory with a slash, or . or .., is E017; a plain name is accepted", () => {
    for (const cd of ["a/b", ".", "..", ""]) {
      const inv = versionedInventory();
      inv.contentDirectory = cd;
      expect(errorCodes(validateInventory(inv))).toContain("E017");
    }
    const inv = versionedInventory();
    inv.contentDirectory = "files";
    for (const paths of Object.values(inv.manifest) as string[][]) paths[0] = paths[0].replace("/content/", "/files/");
    for (const paths of Object.values(inv.fixity.md5) as string[][]) paths[0] = paths[0].replace("/content/", "/files/");
    expect(validateInventory(inv).errors).toEqual([]);
  });
});

describe("digest algorithm and digests", () => {
  function asSha256(): Record<string, any> {
    const inv = minimalInventory() as Record<string, any>;
    const d = stand("7545b8", "f67", 64);
    inv.digestAlgorithm = "sha256";
    inv.manifest = { [d]: ["v1/content/file.txt"] };
    inv.versions.v1.state = { [d]: ["file.txt"] };
    return inv;
  }

  it("sha256 is valid with the warning W004", () => {
    const r = validateInventory(asSha256());
    expect(r.errors).toEqual([]);
    expect(warningCodes(r)).toEqual(["W004"]);
  });

  it("an algorithm other than sha512 or sha256 is E025", () => {
    for (const alg of ["md5", "sha1", "blake2b-512", "SHA512"]) {
      const inv = versionedInventory();
      inv.digestAlgorithm = alg;
      expect(errorCodes(validateInventory(inv))).toContain("E025");
    }
  });

  it("a sha512 digest of the wrong length, or not hex, is E031", () => {
    for (const bad of [stand("7545b8", "f67", 64), stand("7545b8", "f6z")]) {
      const inv = minimalInventory() as Record<string, any>;
      inv.manifest = { [bad]: ["v1/content/file.txt"] };
      inv.versions.v1.state = { [bad]: ["file.txt"] };
      expect(errorCodes(validateInventory(inv))).toContain("E031");
    }
  });

  it("a sha256 digest of the wrong length is E030", () => {
    const inv = asSha256();
    const bad = stand("7545b8", "f67", 63);
    inv.manifest = { [bad]: ["v1/content/file.txt"] };
    inv.versions.v1.state = { [bad]: ["file.txt"] };
    expect(errorCodes(validateInventory(inv))).toContain("E030");
  });

  it("an inventory from another tool with uppercase digests validates", () => {
    const inv = versionedInventory();
    const upper = (block: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(block).map(([k, v]) => [k.toUpperCase(), v]));
    inv.manifest = upper(inv.manifest);
    for (const v of Object.values(inv.versions) as Array<Record<string, any>>) v.state = upper(v.state);
    inv.fixity.md5 = upper(inv.fixity.md5);
    // A state may also name its digest in another case than the manifest.
    inv.versions.v1.state = Object.fromEntries(Object.entries(inv.versions.v1.state).map(([k, v]) => [k.toLowerCase(), v]));
    const r = validateInventory(inv);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("a digest given twice in the manifest, differing only in case, is E096", () => {
    const inv = versionedInventory();
    inv.manifest[IMAGE.toUpperCase()] = ["v2/content/other.tiff"];
    expect(errorCodes(validateInventory(inv))).toContain("E096");
  });
});

describe("the version sequence", () => {
  it("versions that is not an object is E044", () => {
    const inv = versionedInventory();
    inv.versions = [];
    expect(errorCodes(validateInventory(inv))).toContain("E044");
  });

  it("a gap in the sequence is E009", () => {
    const inv = versionedInventory();
    inv.versions.v4 = inv.versions.v3;
    delete inv.versions.v3;
    inv.head = "v4";
    expect(errorCodes(validateInventory(inv))).toEqual(["E009"]);
  });

  it("a sequence not starting at v1 is E009", () => {
    const inv = minimalInventory() as Record<string, any>;
    inv.versions = { v2: inv.versions.v1 };
    inv.head = "v2";
    inv.manifest = { [stand("7545b8", "f67")]: ["v2/content/file.txt"] };
    expect(errorCodes(validateInventory(inv))).toEqual(["E009"]);
  });

  it("a key without the v prefix is E104; v0 or a non-integer is E105", () => {
    const a = versionedInventory();
    a.versions["4"] = a.versions.v3;
    expect(errorCodes(validateInventory(a))).toContain("E104");
    const b = versionedInventory();
    b.versions.v0 = b.versions.v3;
    expect(errorCodes(validateInventory(b))).toContain("E105");
    const c = versionedInventory();
    c.versions["v1.5"] = c.versions.v3;
    expect(errorCodes(validateInventory(c))).toContain("E105");
  });

  it("consistent zero-padding is valid with W001", () => {
    const inv = versionedInventory();
    const rename = (s: string) => s.replace(/^v(\d)\//, "v00$1/");
    inv.versions = { v001: inv.versions.v1, v002: inv.versions.v2, v003: inv.versions.v3 };
    inv.head = "v003";
    for (const block of [inv.manifest, inv.fixity.md5]) {
      for (const k of Object.keys(block)) block[k] = block[k].map(rename);
    }
    const r = validateInventory(inv);
    expect(r.errors).toEqual([]);
    expect(warningCodes(r)).toEqual(["W001"]);
  });

  it("a lone v11 is read unpadded, as a gap, E009", () => {
    const inv = minimalInventory() as Record<string, any>;
    inv.versions = { v11: inv.versions.v1 };
    inv.head = "v11";
    expect(errorCodes(validateInventory(inv))).toContain("E009");
  });

  it("mixed padding is E012", () => {
    const inv = versionedInventory();
    inv.versions = { v1: inv.versions.v1, v02: inv.versions.v2, v3: inv.versions.v3 };
    inv.manifest[BAR_V2] = ["v02/content/foo/bar.xml"];
    inv.fixity.md5[stand("c289c8", "1b3", 32)] = ["v02/content/foo/bar.xml"];
    expect(errorCodes(validateInventory(inv))).toContain("E012");
  });

  it("a padded version past the padding's range is E011", () => {
    const inv = minimalInventory() as Record<string, any>;
    const versions: Record<string, unknown> = {};
    for (let n = 1; n <= 10; n++) versions[n < 10 ? `v0${n}` : `v${n}`] = inv.versions.v1;
    inv.versions = versions;
    inv.head = "v10";
    inv.manifest = { [stand("7545b8", "f67")]: ["v01/content/file.txt"] };
    expect(errorCodes(validateInventory(inv))).toContain("E011");
  });

  it("head other than the last version is E040", () => {
    for (const head of ["v2", "v4", "3"]) {
      const inv = versionedInventory();
      inv.head = head;
      expect(errorCodes(validateInventory(inv))).toContain("E040");
    }
  });
});

describe("each version", () => {
  it("a version that is not an object is E047", () => {
    const inv = versionedInventory();
    inv.versions.v2 = "v2";
    expect(errorCodes(validateInventory(inv))).toContain("E047");
  });

  it.each(["created", "state"])("missing %s is E048", (key) => {
    const inv = versionedInventory();
    delete inv.versions.v2[key];
    expect(errorCodes(validateInventory(inv))).toContain("E048");
  });

  it("created that is not RFC 3339 to the second, with a zone, is E049", () => {
    for (const created of ["2018-02-02", "2018-02-02T02:02Z", "2018-02-02T02:02:60Z", "2018-02-02T02:02:02", "2018-13-02T02:02:02Z", "yesterday", 5]) {
      const inv = versionedInventory();
      inv.versions.v2.created = created;
      expect(errorCodes(validateInventory(inv))).toEqual(["E049"]);
    }
    for (const created of ["2018-02-02T02:02:02.123Z", "2018-02-02T02:02:02-05:00", "2018-02-02t02:02:02z"]) {
      const inv = versionedInventory();
      inv.versions.v2.created = created;
      expect(validateInventory(inv).errors).toEqual([]);
    }
  });

  it("seconds 60 are a leap second only at 23:59:60 UTC, as RFC 3339 §5.7 allows", () => {
    for (const created of ["2026-07-01T10:00:60Z", "1990-12-31T23:58:60Z", "1990-12-31T23:59:60-08:00"]) {
      const inv = versionedInventory();
      inv.versions.v2.created = created;
      expect(errorCodes(validateInventory(inv))).toEqual(["E049"]);
    }
    // The RFC's own examples: in UTC, and the same instant at -08:00.
    for (const created of ["1990-12-31T23:59:60Z", "1990-12-31T15:59:60-08:00"]) {
      const inv = versionedInventory();
      inv.versions.v2.created = created;
      expect(validateInventory(inv).errors).toEqual([]);
    }
  });

  it("a message that is not a string is E094; a missing message is W007", () => {
    const a = versionedInventory();
    a.versions.v2.message = ["x"];
    expect(errorCodes(validateInventory(a))).toEqual(["E094"]);
    const b = versionedInventory();
    delete b.versions.v2.message;
    expect(warningCodes(validateInventory(b))).toEqual(["W007"]);
  });

  it("a missing user is W007; a user without a name is E054", () => {
    const a = versionedInventory();
    delete a.versions.v2.user;
    expect(warningCodes(validateInventory(a))).toEqual(["W007"]);
    for (const user of [{ address: "mailto:bob@example.com" }, { name: 3 }, "Bob"]) {
      const b = versionedInventory();
      b.versions.v2.user = user;
      expect(errorCodes(validateInventory(b))).toContain("E054");
    }
  });

  it("a user without an address is W008; an address that is no mailto or URL is W009", () => {
    const a = versionedInventory();
    delete a.versions.v2.user.address;
    expect(warningCodes(validateInventory(a))).toEqual(["W008"]);
    const b = versionedInventory();
    b.versions.v2.user.address = "bob@example.com";
    expect(warningCodes(validateInventory(b))).toEqual(["W009"]);
    const c = versionedInventory();
    c.versions.v2.user.address = "https://orcid.org/0000-0000-0000-0000";
    expect(validateInventory(c).warnings).toEqual([]);
  });
});

describe("the manifest and the states", () => {
  it("a manifest that is not an object is E106", () => {
    const inv = versionedInventory();
    inv.manifest = [];
    expect(errorCodes(validateInventory(inv))).toContain("E106");
  });

  it("a manifest value that is not a non-empty array of strings is E092", () => {
    for (const value of ["v1/content/image.tiff", []]) {
      const inv = versionedInventory();
      inv.manifest[IMAGE] = value;
      expect(errorCodes(validateInventory(inv))).toContain("E092");
    }
  });

  it("a state digest not in the manifest is E050", () => {
    const inv = versionedInventory();
    inv.versions.v3.state[stand("aaaaaa", "bbb")] = ["new.txt"];
    expect(errorCodes(validateInventory(inv))).toEqual(["E050"]);
  });

  it("a manifest digest no state uses is E107", () => {
    const inv = versionedInventory();
    inv.manifest[stand("aaaaaa", "bbb")] = ["v3/content/orphan.txt"];
    expect(errorCodes(validateInventory(inv))).toEqual(["E107"]);
  });

  it("a state that is not an object of arrays is E050", () => {
    const inv = versionedInventory();
    inv.versions.v2.state = { [BAR_V2]: "foo/bar.xml", [EMPTY_SHA512]: ["empty.txt"] };
    expect(errorCodes(validateInventory(inv))).toContain("E050");
  });
});

describe("content paths", () => {
  const withPath = (path: string, digest = IMAGE) => {
    const inv = versionedInventory();
    inv.manifest[digest] = [path];
    delete inv.fixity;
    return inv;
  };

  it("a leading or trailing slash is E100", () => {
    expect(errorCodes(validateInventory(withPath("/v1/content/image.tiff")))).toContain("E100");
    expect(errorCodes(validateInventory(withPath("v1/content/image.tiff/")))).toContain("E100");
  });

  it("an empty, . or .. segment is E099", () => {
    for (const p of ["v1/content//image.tiff", "v1/content/./image.tiff", "v1/content/../content/image.tiff"]) {
      expect(errorCodes(validateInventory(withPath(p)))).toContain("E099");
    }
  });

  it("a path outside a version's content directory is E042", () => {
    for (const p of ["image.tiff", "v9/content/image.tiff", "v1/other/image.tiff", "v1/image.tiff"]) {
      expect(errorCodes(validateInventory(withPath(p)))).toContain("E042");
    }
  });

  it("a content path given twice, or one that is a directory of another, is E101", () => {
    const a = versionedInventory();
    a.manifest[IMAGE] = ["v1/content/image.tiff", "v1/content/empty.txt"];
    expect(errorCodes(validateInventory(a))).toContain("E101");
    const b = versionedInventory();
    b.manifest[IMAGE] = ["v1/content/foo"];
    b.fixity.md5[stand("d41d8c", "27e", 32)] = ["v1/content/foo"];
    expect(errorCodes(validateInventory(b))).toEqual(["E101"]);
  });

  it("a content path that is not a string is E098", () => {
    const inv = versionedInventory();
    inv.manifest[IMAGE] = [{ path: "v1/content/image.tiff" }];
    expect(errorCodes(validateInventory(inv))).toContain("E098");
  });
});

describe("logical paths", () => {
  const withLogical = (paths: unknown[]) => {
    const inv = versionedInventory();
    inv.versions.v3.state[IMAGE] = paths;
    return inv;
  };

  it("a leading or trailing slash is E053", () => {
    expect(errorCodes(validateInventory(withLogical(["/image.tiff"])))).toEqual(["E053"]);
    expect(errorCodes(validateInventory(withLogical(["image.tiff/"])))).toEqual(["E053"]);
  });

  it("an empty, . or .. segment is E052", () => {
    for (const p of ["a//image.tiff", "./image.tiff", "a/../image.tiff"]) {
      expect(errorCodes(validateInventory(withLogical([p])))).toEqual(["E052"]);
    }
  });

  it("a logical path given twice, or that is a directory of another, is E095", () => {
    expect(errorCodes(validateInventory(withLogical(["foo/bar.xml"])))).toEqual(["E095"]);
    expect(errorCodes(validateInventory(withLogical(["foo"])))).toEqual(["E095"]);
    expect(errorCodes(validateInventory(withLogical(["foo/bar.xml/x"])))).toEqual(["E095"]);
  });

  it("the same logical path in different versions is fine", () => {
    const inv = versionedInventory();
    expect(inv.versions.v1.state[BAR_V1]).toEqual(["foo/bar.xml"]);
    expect(validateInventory(inv).errors).toEqual([]);
  });
});

describe("fixity", () => {
  it("a fixity that is not an object is E111", () => {
    const inv = versionedInventory();
    inv.fixity = [];
    expect(errorCodes(validateInventory(inv))).toEqual(["E111"]);
  });

  it("an algorithm outside the spec's table and extension 0009 is ignored", () => {
    const inv = versionedInventory();
    inv.fixity.crc99 = { nonsense: 3 };
    const r = validateInventory(inv);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("extension 0009's algorithms are accepted and checked", () => {
    const inv = versionedInventory();
    inv.fixity["sha512/256"] = { [stand("abcdef", "123", 64)]: ["v1/content/image.tiff"] };
    inv.fixity.size = { "1000": ["v1/content/image.tiff"], "0": ["v1/content/empty.txt"] };
    inv.fixity["blake2b-160"] = { [stand("abcdef", "123", 40)]: ["v1/content/image.tiff"] };
    expect(validateInventory(inv).errors).toEqual([]);
    const bad = versionedInventory();
    bad.fixity.size = { "01000": ["v1/content/image.tiff"] };
    expect(errorCodes(validateInventory(bad))).toEqual(["E057"]);
    const short = versionedInventory();
    short.fixity["blake2b-384"] = { [stand("abcdef", "123", 64)]: ["v1/content/image.tiff"] };
    expect(errorCodes(validateInventory(short))).toEqual(["E057"]);
  });

  it("two different digests of one algorithm for the same content path is E093", () => {
    const inv = versionedInventory();
    inv.fixity.md5[stand("eeeeee", "fff", 32)] = ["v1/content/image.tiff"];
    expect(errorCodes(validateInventory(inv))).toEqual(["E093"]);
  });

  it("a fixity path the manifest does not name is E057", () => {
    const inv = versionedInventory();
    inv.fixity.md5[stand("aaaaaa", "bbb", 32)] = ["v3/content/ghost.txt"];
    expect(errorCodes(validateInventory(inv))).toEqual(["E057"]);
  });

  it("a fixity digest given twice regardless of case is E097", () => {
    const inv = versionedInventory();
    inv.fixity.md5[stand("184f84", "7f1", 32).toUpperCase()] = ["v1/content/empty.txt"];
    expect(errorCodes(validateInventory(inv))).toContain("E097");
  });
});

// @version v0.11.0
