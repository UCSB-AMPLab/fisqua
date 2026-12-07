/**
 * Tests — the storage layout, OCFL extension 0011
 *
 * This suite pins `app/lib/preservation/ocfl/layout.ts`, the mapping of
 * an object id to its path under the storage root (Direct Clean Path
 * Layout), and the storage root's layout files:
 *
 *   - the defaults are the extension page's;
 *   - the page's own mappings, both with `encodeUTF` false (mapping #1)
 *     and true (mapping #2), including the long input that falls back to
 *     a digest path, md5 for #1 and sha512 for #2;
 *   - the escape of `=u` followed by four hex digits, and only then;
 *   - the length limits, for one segment and for the whole path, and a
 *     fallback digest algorithm the layout cannot compute, refused;
 *   - Neogranadina's ids, which map to themselves under `encodeUTF: true`;
 *   - `ocfl_layout.json` (the spec's `extension` and `description`) and
 *     the extension's `config.json` (`extensionName`, `encodeUTF`).
 *
 * The long input is thirteen blocks of `abcdefghijabcdefghij` joined by
 * single spaces; its md5 and sha512 are the digests the page's fallback
 * paths show. The page displays the `~ info:` input without its trailing
 * space, which its encoded output (`=u0020` at the end) shows it has.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import {
  DIRECT_CLEAN_DEFAULTS,
  DIRECT_CLEAN_EXTENSION,
  PRESERVATION_LAYOUT,
  layoutConfigJson,
  objectPathFor,
  ocflLayoutJson,
} from "../../../app/lib/preservation/ocfl/layout";

const LONG = Array(13).fill("abcdefghijabcdefghij").join(" ");

describe("defaults", () => {
  it("are the extension page's", () => {
    expect(DIRECT_CLEAN_EXTENSION).toBe("0011-direct-clean-path-layout");
    expect(DIRECT_CLEAN_DEFAULTS).toEqual({
      maxPathSegmentLen: 127,
      maxPathnameLen: 32000,
      encodeUTF: false,
      replacementString: "_",
      whitespaceReplacementString: " ",
      fallbackDigestAlgorithm: "md5",
      fallbackFolder: "fallback",
      numberOfFallbackTuples: 0,
      fallbackTupleSize: 1,
    });
  });
});

describe("mapping #1, encodeUTF false", () => {
  const params = { numberOfFallbackTuples: 2 };
  it.each([
    ["..hor_rib:lé-$id", "..hor_rib_lé-$id"],
    ["info:fedora/object-01", "info_fedora/object-01"],
    ['~ info:fedora/-obj#ec@t-"01 ', "info_fedora/obj_ec_t-_01"],
    ["/test/ ~/.../blah", "test/_../blah"],
    ["https://hdl.handle.net/XXXXX/test/bl ah", "https_/hdl.handle.net/XXXXX/test/bl ah"],
    [LONG, "fallback/0/e/0eafabb38fa7f1583d1461afe980ebdc"],
  ])("%s", async (id, path) => {
    expect(await objectPathFor(id, params)).toBe(path);
  });

  it("replaces whitespace, and removes it with an empty whitespace replacement", async () => {
    expect(await objectPathFor("a\tb c", {})).toBe("a b c");
    expect(await objectPathFor("a\tb c", { whitespaceReplacementString: "" })).toBe("abc");
  });
});

describe("mapping #2, encodeUTF true", () => {
  const params = { encodeUTF: true, fallbackDigestAlgorithm: "sha512" as const, numberOfFallbackTuples: 2 };
  it.each([
    ["..hor_rib:lé-$id", "..hor_rib=u003Alé-$id"],
    ["object=u123a-01", "object=u003Du123a-01"],
    ["object=u13a-01", "object=u13a-01"],
    ["info:fedora/object-01", "info=u003Afedora/object-01"],
    ['~ info:fedora/-obj#ec@t-"01 ', "=u007E=u0020info=u003Afedora/-obj=u0023ec=u0040t-=u002201=u0020"],
    ["/test/ ~/.../blah", "test/=u0020~/=u002E../blah"],
    ["https://hdl.handle.net/XXXXX/test/bl ah", "https=u003A/hdl.handle.net/XXXXX/test/bl=u0020ah"],
    [
      LONG,
      "fallback/b/8/b8acda4abac53237afa03d6bbb078e1bf46b40438bb256df79b8d9ff0e57b32a688156" +
        "ad21755363ea19953c160c4dd6d4db175b71e9aa87d68937181a9f69d/9",
    ],
  ])("%s", async (id, path) => {
    expect(await objectPathFor(id, params)).toBe(path);
  });

  it("leaves =u alone when fewer than four hex digits, or non-hex, follow", async () => {
    expect(await objectPathFor("a=uzzzz", { encodeUTF: true })).toBe("a=uzzzz");
    expect(await objectPathFor("a=u00", { encodeUTF: true })).toBe("a=u00");
  });

  it("encodes control characters and the listed separators", async () => {
    expect(await objectPathFor("a\u0001b\u00a0c\u3000d", { encodeUTF: true })).toBe("a=u0001b=u00A0c=u3000d");
  });

  it("is one to one where encodeUTF false collides", async () => {
    const ids = ["~file", "-file", "file"];
    const plain = await Promise.all(ids.map((id) => objectPathFor(id, {})));
    expect(new Set(plain).size).toBe(1);
    const encoded = await Promise.all(ids.map((id) => objectPathFor(id, { encodeUTF: true })));
    expect(encoded).toEqual(["=u007Efile", "-file", "file"]);
  });
});

describe("length limits", () => {
  it("falls back when one segment is longer than maxPathSegmentLen", async () => {
    const id = "a".repeat(11);
    expect(await objectPathFor("a".repeat(10), { maxPathSegmentLen: 10 })).toBe("a".repeat(10));
    // md5 of "aaaaaaaaaaa", split into segments of ten.
    const path = await objectPathFor(id, { maxPathSegmentLen: 10 });
    expect(path).toMatch(/^fallback\/[0-9a-f]{10}\/[0-9a-f]{10}\/[0-9a-f]{10}\/[0-9a-f]{2}$/);
  });

  it("falls back when the whole path is longer than maxPathnameLen", async () => {
    // 43 characters; the md5 fallback path is 41.
    const id = "abcdefghij/abcdefghij/abcdefghij/abcdefghij";
    expect(await objectPathFor(id, { maxPathnameLen: 43 })).toBe(id);
    expect(await objectPathFor(id, { maxPathnameLen: 42 })).toMatch(/^fallback\/[0-9a-f]{32}$/);
  });

  it("refuses a fallback path longer than maxPathnameLen", async () => {
    await expect(objectPathFor("abcd/efgh", { maxPathnameLen: 8 })).rejects.toThrow();
  });

  it("counts an encoded segment at its encoded length", async () => {
    // Five spaces encode to thirty characters.
    expect(await objectPathFor("     ", { encodeUTF: true, maxPathSegmentLen: 29 })).toMatch(/^fallback\//);
  });

  it("refuses tuples that take the whole digest", async () => {
    await expect(objectPathFor("x", { numberOfFallbackTuples: 32 })).rejects.toThrow();
    await expect(objectPathFor("x", { maxPathSegmentLen: 0 })).rejects.toThrow();
  });

  it("refuses a fallback digest algorithm it cannot compute, before any id needs the fallback", async () => {
    const params = { fallbackDigestAlgorithm: "blake2b-512" } as unknown as Partial<typeof DIRECT_CLEAN_DEFAULTS>;
    await expect(objectPathFor("x", params)).rejects.toThrow(/unsupported fallbackDigestAlgorithm blake2b-512/);
    expect(() => layoutConfigJson(params)).toThrow(/unsupported fallbackDigestAlgorithm blake2b-512/);
  });
});

describe("Neogranadina's objects", () => {
  it("map to their ids", async () => {
    expect(PRESERVATION_LAYOUT.encodeUTF).toBe(true);
    for (const id of ["co-ahrb/co-ahrb-not-n1-001", "co-ahjci/co-ahjci-mfc-001", "co-cihjml/co-cihjml-a.1-002"]) {
      expect(await objectPathFor(id, PRESERVATION_LAYOUT)).toBe(id);
    }
  });
});

describe("layout files", () => {
  it("ocfl_layout.json names the extension and describes it", () => {
    const layout = JSON.parse(ocflLayoutJson());
    expect(Object.keys(layout).sort()).toEqual(["description", "extension"]);
    expect(layout.extension).toBe("0011-direct-clean-path-layout");
    expect(typeof layout.description).toBe("string");
    expect(ocflLayoutJson().endsWith("}\n")).toBe(true);
  });

  it("the extension's config.json carries extensionName and encodeUTF", () => {
    const config = JSON.parse(layoutConfigJson(PRESERVATION_LAYOUT));
    expect(config.extensionName).toBe("0011-direct-clean-path-layout");
    expect(config.encodeUTF).toBe(true);
    expect(config.maxPathSegmentLen).toBe(127);
  });
});

// @version v0.11.0
