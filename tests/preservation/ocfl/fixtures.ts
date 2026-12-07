/**
 * Tests — OCFL fixtures written from the specification
 *
 * This module deals with the OCFL inventories the tests start from,
 * written by hand from the specification.
 *
 * The inventories the OCFL suites start from, written by hand from the
 * examples in OCFL 1.1 §5: the minimal object of §5.1 and the
 * three-version object of §5.2 (`ark:/12345/bcd987`, Alice, Bob and
 * Cecilia, forward deltas). The spec abbreviates its digests
 * (`4d27c8...b53`); here each one keeps the spec's visible head and tail
 * and is filled with zeros to the algorithm's length, so the values are
 * well formed without pretending to be the digests of real files. The
 * empty file's SHA-512 is given in full, since it is the digest of no
 * bytes.
 *
 * Every builder returns a fresh object, so a test can break one field
 * without touching another test's copy.
 *
 * @version v0.11.0
 */

/** A digest of `length` hex characters with the spec's visible head and tail. */
export function stand(head: string, tail: string, length = 128): string {
  return head + "0".repeat(length - head.length - tail.length) + tail;
}

export const EMPTY_SHA512 =
  "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e";

export const BAR_V2 = stand("4d27c8", "b53");
export const BAR_V1 = stand("7dcc35", "c31");
export const IMAGE = stand("ffccf6", "62e");

/** OCFL 1.1 §5.1, the minimal object. */
export function minimalInventory(): Record<string, unknown> {
  return {
    digestAlgorithm: "sha512",
    head: "v1",
    id: "http://example.org/minimal",
    manifest: {
      [stand("7545b8", "f67")]: ["v1/content/file.txt"],
    },
    type: "https://ocfl.io/1.1/spec/#inventory",
    versions: {
      v1: {
        created: "2018-10-02T12:00:00Z",
        message: "One file",
        state: {
          [stand("7545b8", "f67")]: ["file.txt"],
        },
        user: { address: "mailto:alice@example.org", name: "Alice" },
      },
    },
  };
}

/** OCFL 1.1 §5.2, the versioned object, with an md5 fixity block. */
export function versionedInventory(): Record<string, any> {
  return {
    digestAlgorithm: "sha512",
    fixity: {
      md5: {
        [stand("184f84", "7f1", 32)]: ["v1/content/empty.txt"],
        [stand("2673a7", "0f6", 32)]: ["v1/content/foo/bar.xml"],
        [stand("c289c8", "1b3", 32)]: ["v2/content/foo/bar.xml"],
        [stand("d41d8c", "27e", 32)]: ["v1/content/image.tiff"],
      },
    },
    head: "v3",
    id: "ark:/12345/bcd987",
    manifest: {
      [BAR_V2]: ["v2/content/foo/bar.xml"],
      [BAR_V1]: ["v1/content/foo/bar.xml"],
      [EMPTY_SHA512]: ["v1/content/empty.txt"],
      [IMAGE]: ["v1/content/image.tiff"],
    },
    type: "https://ocfl.io/1.1/spec/#inventory",
    versions: {
      v1: {
        created: "2018-01-01T01:01:01Z",
        message: "Initial import",
        state: {
          [BAR_V1]: ["foo/bar.xml"],
          [EMPTY_SHA512]: ["empty.txt"],
          [IMAGE]: ["image.tiff"],
        },
        user: { address: "mailto:alice@example.com", name: "Alice" },
      },
      v2: {
        created: "2018-02-02T02:02:02Z",
        message: "Fix bar.xml, remove image.tiff, add empty2.txt",
        state: {
          [BAR_V2]: ["foo/bar.xml"],
          [EMPTY_SHA512]: ["empty.txt", "empty2.txt"],
        },
        user: { address: "mailto:bob@example.com", name: "Bob" },
      },
      v3: {
        created: "2018-03-03T03:03:03Z",
        message: "Reinstate image.tiff, delete empty.txt",
        state: {
          [BAR_V2]: ["foo/bar.xml"],
          [EMPTY_SHA512]: ["empty2.txt"],
          [IMAGE]: ["image.tiff"],
        },
        user: { address: "mailto:cecilia@example.com", name: "Cecilia" },
      },
    },
  };
}

// @version v0.11.0
