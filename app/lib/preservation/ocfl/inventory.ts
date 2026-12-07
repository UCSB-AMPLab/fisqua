/**
 * Preservation — the OCFL inventory and its validation
 *
 * This module deals with reading an object's `inventory.json` and
 * validating it against OCFL 1.1.
 *
 * An OCFL object's `inventory.json` (OCFL 1.1 §3.5) records every
 * version of the object: for each, when it was made, by whom and why,
 * and its state, the digest of each logical file; and, in the manifest,
 * where under the object root the bytes of each digest are stored. This
 * module types it and checks it, without reading anything: the caller
 * hands in the text or the parsed value.
 *
 * `parseInventory(text)` parses the JSON and validates it; it gives the
 * inventory only when there are no errors. `validateInventory(value)`
 * checks a parsed value and returns an `OcflReport` whose errors and
 * warnings carry the spec's validation codes:
 *
 *   - E033 not a JSON object; E036 `id`, `type`, `digestAlgorithm` or
 *     `head` missing; E041 `manifest` or `versions` missing; E102 a key
 *     the spec does not define, at the top, in a version or in a user;
 *   - E037 an id that is not a non-empty string; W005 one that is not a
 *     URI (Neogranadina's ids, `co-ahrb/co-ahrb-not-n1-001`, always
 *     carry this warning); E038 a type other than
 *     `https://ocfl.io/1.1/spec/#inventory`;
 *   - E025 a digest algorithm other than `sha512` or `sha256`; W004 for
 *     `sha256`, which the spec allows and Fisqua's policy chooses; E030
 *     (sha256) or E031 (sha512) a manifest or state digest that is not
 *     hex of the algorithm's length, in either case; digests are
 *     compared without regard to case, as the spec has it (Fisqua's own
 *     builder writes lowercase); E096 a manifest digest given twice
 *     regardless of case;
 *   - E017 a content directory that is empty, holds `/`, or is `.` or
 *     `..` (it defaults to `content`);
 *   - E044 versions not an object; E104 a version name without the `v`;
 *     E105 one whose number is not a positive integer; E009 numbers that
 *     do not run 1, 2, 3… without a gap; E011 a name outside the
 *     zero-padding in use (`v10` beside `v01`); E012 padded and unpadded
 *     names mixed, or paddings of two widths; W001 zero-padding at all;
 *     E040 a head that is not the last version;
 *   - E047 a version that is not an object; E048 one without `created`
 *     or `state`; E049 a `created` that is not RFC 3339 with a zone and
 *     seconds (a seconds value of 60 only at 23:59:60 UTC, once the
 *     offset is applied, the one place RFC 3339 §5.7 allows a leap
 *     second); E094 a message that is not a string; W007 a version
 *     without a message or a user; E054 a user that is not an object
 *     with a string `name`; W008 a user without an address; W009 an
 *     address that is neither `mailto:` nor a URL;
 *   - E106 a manifest that is not an object; E092 a manifest value that
 *     is not a non-empty list of strings; E098 a content path that is
 *     not a string; E100 one with a leading or trailing `/`; E099 one
 *     with an empty, `.` or `..` segment; E042 one outside a listed
 *     version's content directory; E101 a content path given twice or
 *     standing as a directory of another; E107 a manifest digest no
 *     state uses;
 *   - E050 a state that is not an object of lists, or a state digest
 *     the manifest lacks; E051 a logical path that is not a string;
 *     E053 one with a leading or trailing `/`; E052 one with an empty,
 *     `.` or `..` segment; E095 a logical path given twice in a version,
 *     or standing as a directory of another;
 *   - E111 a fixity that is not an object. A fixity algorithm of the
 *     spec's table or of extension 0009 (`blake2b-160`, `blake2b-256`,
 *     `blake2b-384`, `sha512/256`, `size`) is checked; any other is
 *     optional and ignored, as the spec asks. E057 a fixity block that is
 *     not values of the algorithm's form (hex of its length; for `size`
 *     a decimal integer without padding) to lists of the manifest's
 *     content paths; E097 a fixity digest given twice regardless of
 *     case; E093 two different values of one algorithm for the same
 *     content path, of which at least one cannot match the file.
 *
 * `versionNumber(name)` reads `v3` or `v003` as 3, and
 * `sortedVersionNames(inventory)` lists the versions in number order.
 *
 * @version v0.11.0
 */

import { CONTENT_DIGEST_ALGORITHMS, DIGEST_HEX_LENGTH, isDigest, type ContentDigestAlgorithm } from "./digest";
import { conflictingPaths, pathProblem } from "./paths";
import { reporter, type OcflReport } from "./report";

export type { OcflIssue, OcflReport } from "./report";

export const INVENTORY_TYPE = "https://ocfl.io/1.1/spec/#inventory";
export const DEFAULT_CONTENT_DIRECTORY = "content";
export const INVENTORY_FILE = "inventory.json";

/**
 * The fixity algorithms checked: the spec's digest table (§3.5.4) and
 * extension 0009's, with their hex lengths (`size` is a decimal byte
 * count, not hex).
 */
export const FIXITY_HEX_LENGTH: Readonly<Record<string, number>> = {
  ...DIGEST_HEX_LENGTH,
  "blake2b-160": 40,
  "blake2b-256": 64,
  "blake2b-384": 96,
  "sha512/256": 64,
};
export const FIXITY_ALGORITHMS: readonly string[] = [...Object.keys(FIXITY_HEX_LENGTH), "size"];

export interface OcflUser {
  name: string;
  address?: string;
}

export interface OcflVersion {
  created: string;
  message?: string;
  user?: OcflUser;
  /** Digest to the logical paths that have it. */
  state: Record<string, string[]>;
}

export interface Inventory {
  id: string;
  type: typeof INVENTORY_TYPE;
  digestAlgorithm: ContentDigestAlgorithm;
  head: string;
  contentDirectory?: string;
  /** Digest to the content paths, relative to the object root, that hold it. */
  manifest: Record<string, string[]>;
  versions: Record<string, OcflVersion>;
  /** Algorithm to digest to content paths. */
  fixity?: Record<string, Record<string, string[]>>;
}

const TOP_KEYS = new Set(["id", "type", "digestAlgorithm", "head", "contentDirectory", "manifest", "versions", "fixity"]);
const VERSION_KEYS = new Set(["created", "message", "user", "state"]);
const USER_KEYS = new Set(["name", "address"]);

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * RFC 3339 date and time, to the second at least, with a zone. Seconds
 * 60, a leap second, only at 23:59:60 UTC (§5.7): `1990-12-31T23:59:60Z`
 * or `1990-12-31T15:59:60-08:00`.
 */
export function isRfc3339(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = RFC3339.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 60) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;
  let offset = 0; // minutes east of UTC
  if (m[9] !== undefined) {
    const offsetHours = Number(m[10]);
    const offsetMinutes = Number(m[11]);
    if (offsetHours > 23 || offsetMinutes > 59) return false;
    offset = (m[9] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  }
  if (second === 60) {
    const utcMinute = (((hour * 60 + minute - offset) % 1440) + 1440) % 1440;
    if (utcMinute !== 23 * 60 + 59) return false;
  }
  return true;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The number of a version name, `v3` or `v003`; null when it is not one. */
export function versionNumber(name: string): number | null {
  if (!/^v\d+$/.test(name)) return null;
  const n = Number(name.slice(1));
  return n >= 1 ? n : null;
}

export function sortedVersionNames(inventory: Pick<Inventory, "versions">): string[] {
  return Object.keys(inventory.versions).sort((a, b) => (versionNumber(a) ?? 0) - (versionNumber(b) ?? 0));
}

export function parseInventory(text: string): { inventory: Inventory | null; report: OcflReport } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { inventory: null, report: { errors: [{ code: "E033", message: `inventory is not JSON: ${(e as Error).message}` }], warnings: [] } };
  }
  const report = validateInventory(value);
  return { inventory: report.errors.length === 0 ? (value as Inventory) : null, report };
}

export function validateInventory(value: unknown): OcflReport {
  const { report, error, warn } = reporter();
  if (!isObject(value)) {
    error("E033", "inventory is not a JSON object");
    return report;
  }

  for (const key of Object.keys(value)) {
    if (!TOP_KEYS.has(key)) error("E102", `inventory has the unknown key ${key}`);
  }

  // id and type
  if (!("id" in value)) error("E036", "inventory has no id");
  else if (typeof value.id !== "string" || value.id === "") error("E037", "id is not a non-empty string");
  else if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value.id)) warn("W005", `id ${value.id} is not a URI`);

  if (!("type" in value)) error("E036", "inventory has no type");
  else if (value.type !== INVENTORY_TYPE) error("E038", `type is ${JSON.stringify(value.type)}, not ${INVENTORY_TYPE}`);

  // digestAlgorithm
  let alg: ContentDigestAlgorithm | null = null;
  if (!("digestAlgorithm" in value)) error("E036", "inventory has no digestAlgorithm");
  else if (!CONTENT_DIGEST_ALGORITHMS.includes(value.digestAlgorithm as ContentDigestAlgorithm)) {
    error("E025", `digestAlgorithm ${JSON.stringify(value.digestAlgorithm)} is neither sha512 nor sha256`);
  } else {
    alg = value.digestAlgorithm as ContentDigestAlgorithm;
    if (alg === "sha256") warn("W004", "digestAlgorithm is sha256; the spec recommends sha512");
  }
  const digestCode = alg === "sha256" ? "E030" : "E031";
  const checkDigest = (d: string, where: string) => {
    if (alg && !isDigest(alg, d.toLowerCase())) error(digestCode, `${where} digest ${d} is not ${alg} hex`);
  };

  // contentDirectory
  let contentDirectory = DEFAULT_CONTENT_DIRECTORY;
  if ("contentDirectory" in value) {
    const cd = value.contentDirectory;
    if (typeof cd !== "string" || cd === "" || cd.includes("/") || cd === "." || cd === "..") {
      error("E017", `contentDirectory ${JSON.stringify(cd)} is not a single path segment`);
    } else contentDirectory = cd;
  }

  // versions: names, sequence, padding, head
  const versionNames: string[] = [];
  let versions: Record<string, unknown> = {};
  if (!("versions" in value)) error("E041", "inventory has no versions");
  else if (!isObject(value.versions)) error("E044", "versions is not a JSON object");
  else {
    versions = value.versions;
    for (const name of Object.keys(versions)) {
      if (!name.startsWith("v")) error("E104", `version ${name} does not start with v`);
      else if (versionNumber(name) === null) error("E105", `version ${name} is not v and a positive integer`);
      else versionNames.push(name);
    }
    versionNames.sort((a, b) => versionNumber(a)! - versionNumber(b)!);
    checkSequence(versionNames, error, warn);
  }
  if ("head" in value) {
    const last = versionNames[versionNames.length - 1];
    if (typeof value.head !== "string" || value.head !== last) {
      error("E040", `head ${JSON.stringify(value.head)} is not the last version${last ? `, ${last}` : ""}`);
    }
  } else error("E036", "inventory has no head");

  // manifest
  const manifestDigests = new Map<string, string>(); // lowercase -> as written
  const contentPaths: string[] = [];
  if (!("manifest" in value)) error("E041", "inventory has no manifest");
  else if (!isObject(value.manifest)) error("E106", "manifest is not a JSON object");
  else {
    const versionSet = new Set(versionNames);
    for (const [digest, paths] of Object.entries(value.manifest)) {
      checkDigest(digest, "manifest");
      const lower = digest.toLowerCase();
      if (manifestDigests.has(lower)) error("E096", `manifest gives digest ${digest} twice`);
      manifestDigests.set(lower, digest);
      if (!Array.isArray(paths) || paths.length === 0) {
        error("E092", `manifest value for ${digest} is not a non-empty list of content paths`);
        continue;
      }
      for (const p of paths) {
        if (typeof p !== "string") {
          error("E098", `manifest value for ${digest} holds ${JSON.stringify(p)}, not a path`);
          continue;
        }
        contentPaths.push(p);
        const problem = pathProblem(p);
        if (problem === "edge-slash") error("E100", `content path ${p} begins or ends with /`);
        else if (problem === "bad-segment") error("E099", `content path ${p} has an empty, . or .. segment`);
        else {
          const [version, dir, ...rest] = p.split("/");
          if (!versionSet.has(version) || dir !== contentDirectory || rest.length === 0) {
            error("E042", `content path ${p} is not under a version's ${contentDirectory}/ directory`);
          }
        }
      }
    }
    for (const p of conflictingPaths(contentPaths)) error("E101", `content path ${p} repeats or conflicts with another`);
  }

  // each version
  const usedDigests = new Set<string>();
  for (const name of Object.keys(versions)) {
    const version = versions[name];
    if (!isObject(version)) {
      error("E047", `version ${name} is not a JSON object`);
      continue;
    }
    for (const key of Object.keys(version)) {
      if (!VERSION_KEYS.has(key)) error("E102", `version ${name} has the unknown key ${key}`);
    }
    if (!("created" in version)) error("E048", `version ${name} has no created`);
    else if (!isRfc3339(version.created)) error("E049", `version ${name} created ${JSON.stringify(version.created)} is not RFC 3339`);

    if (!("message" in version)) warn("W007", `version ${name} has no message`);
    else if (typeof version.message !== "string") error("E094", `version ${name} message is not a string`);

    if (!("user" in version)) warn("W007", `version ${name} has no user`);
    else if (!isObject(version.user) || typeof version.user.name !== "string") {
      error("E054", `version ${name} user is not an object with a name`);
    } else {
      const user = version.user;
      for (const key of Object.keys(user)) {
        if (!USER_KEYS.has(key)) error("E102", `version ${name} user has the unknown key ${key}`);
      }
      if (!("address" in user)) warn("W008", `version ${name} user has no address`);
      else if (typeof user.address !== "string") error("E054", `version ${name} user address is not a string`);
      else if (!/^mailto:/i.test(user.address) && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(user.address)) {
        warn("W009", `version ${name} user address ${user.address} is neither a mailto: URI nor a URL`);
      }
    }

    if (!("state" in version)) {
      error("E048", `version ${name} has no state`);
      continue;
    }
    if (!isObject(version.state)) {
      error("E050", `version ${name} state is not a JSON object`);
      continue;
    }
    const logical: string[] = [];
    for (const [digest, paths] of Object.entries(version.state)) {
      checkDigest(digest, `version ${name} state`);
      const lower = digest.toLowerCase();
      usedDigests.add(lower);
      if (isObject(value.manifest) && !manifestDigests.has(lower)) {
        error("E050", `version ${name} state digest ${digest} is not in the manifest`);
      }
      if (!Array.isArray(paths)) {
        error("E050", `version ${name} state value for ${digest} is not a list`);
        continue;
      }
      for (const p of paths) {
        if (typeof p !== "string") {
          error("E051", `version ${name} logical path ${JSON.stringify(p)} is not a string`);
          continue;
        }
        logical.push(p);
        const problem = pathProblem(p);
        if (problem === "edge-slash") error("E053", `version ${name} logical path ${p} begins or ends with /`);
        else if (problem === "bad-segment") error("E052", `version ${name} logical path ${p} has an empty, . or .. segment`);
      }
    }
    for (const p of conflictingPaths(logical)) error("E095", `version ${name} logical path ${p} repeats or conflicts with another`);
  }
  for (const [lower, digest] of manifestDigests) {
    if (!usedDigests.has(lower)) error("E107", `manifest digest ${digest} is in no version's state`);
  }

  // fixity
  if ("fixity" in value) {
    const fixity = value.fixity;
    if (!isObject(fixity)) error("E111", "fixity is not a JSON object");
    else {
      const known = new Set(contentPaths);
      for (const [algorithm, block] of Object.entries(fixity)) {
        // An algorithm outside the spec's table and extension 0009 is optional: ignored.
        if (!FIXITY_ALGORITHMS.includes(algorithm)) continue;
        if (!isObject(block)) {
          error("E057", `fixity ${algorithm} is not a JSON object`);
          continue;
        }
        const seen = new Set<string>();
        const valueOf = new Map<string, string>(); // content path -> value
        for (const [digest, paths] of Object.entries(block)) {
          const lower = digest.toLowerCase();
          if (seen.has(lower)) error("E097", `fixity ${algorithm} gives digest ${digest} twice`);
          seen.add(lower);
          if (algorithm === "size") {
            if (!/^(0|[1-9][0-9]*)$/.test(digest)) error("E057", `fixity size ${digest} is not a decimal byte count`);
          } else if (lower.length !== FIXITY_HEX_LENGTH[algorithm] || !/^[0-9a-f]+$/.test(lower)) {
            const code = { sha1: "E029", sha256: "E030", sha512: "E031", "blake2b-512": "E032" }[algorithm] ?? "E057";
            error(code, `fixity ${algorithm} digest ${digest} is not ${algorithm} hex`);
          }
          if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string")) {
            error("E057", `fixity ${algorithm} value for ${digest} is not a list of content paths`);
            continue;
          }
          for (const p of paths as string[]) {
            if (!known.has(p)) error("E057", `fixity ${algorithm} names ${p}, which the manifest does not`);
            const other = valueOf.get(p);
            if (other !== undefined && other !== lower) {
              error("E093", `fixity ${algorithm} gives ${p} two values, ${other} and ${lower}`);
            }
            valueOf.set(p, lower);
          }
        }
      }
    }
  }

  return report;
}

/** E009, E011, E012 and W001 over version names already sorted by number. */
function checkSequence(names: string[], error: (c: string, m: string) => void, warn: (c: string, m: string) => void) {
  if (names.length === 0) {
    error("E009", "inventory has no versions");
    return;
  }
  const numbers = names.map((n) => versionNumber(n)!);
  if (numbers.some((n, i) => n !== i + 1)) {
    error("E009", `versions ${names.join(", ")} do not run from v1 without a gap`);
  }
  const first = names[0];
  const padded = first.startsWith("v0");
  if (padded) {
    warn("W001", `version names are zero-padded (${first})`);
    for (const name of names) {
      if (!name.startsWith("v0")) error("E011", `version ${name} falls outside the zero-padding of ${first}`);
      else if (name.length !== first.length) error("E012", `version ${name} is padded unlike ${first}`);
    }
  } else {
    for (const name of names) {
      if (name.startsWith("v0")) error("E012", `version ${name} is zero-padded, unlike ${first}`);
    }
  }
}

// @version v0.11.0
