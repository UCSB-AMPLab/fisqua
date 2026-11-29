/**
 * Scripts — reading one BagIt bag for the preservation registry
 *
 * This module deals with what the registration command learns from a
 * bag without reading its payload: the bag's identifier, its tag files,
 * the cheap completeness check and its payload layout.
 *
 * The identifier, the bag's folder name, parses as
 * `<reference_code>-<stage>[-<generation>]` (`parseBagIdentifier`). The
 * stages are `captures`, `publications`, `issues` and `ocr`, and
 * `document`, which the name gives as `-dNNN` (a document of the unit).
 * The generation is a span of years, `2022-24`, for an earlier capture
 * generation kept beside the unit's main captures bag. The reference
 * code is lowercase letters, digits, dots and hyphens, and every name is
 * held to that, listed or not. A name that parses into no stage is
 * refused, unless the collection-bags file lists it: such a bag belongs to no unit, and its stage is the one the file
 * gives, `captures` by default. Older names that carry no stage, such
 * as the July names of the AHR tomo bags at the bucket root, are refused
 * with the reason: those bags are renamed on B2 to
 * `co-ahr/<reference code>-captures/` before they are registered, and a
 * July name stays refused when the collection-bags file lists it.
 *
 * `readBag` lists the bag's objects and reads every tag file, every
 * object outside `data/`. `bagit.txt` must be exactly two lines, in this
 * order and with nothing else (RFC 8493 §2.1.1): `BagIt-Version: 0.97`
 * or `1.0`, then `Tag-File-Character-Encoding: UTF-8`. `bag-info.txt` is
 * kept whole: every field in file order; a continuation line, one that
 * starts with a space or a tab, joins the field before it with one
 * space; a repeated label keeps every value, as an array.
 * `Internal-Sender-Identifier`, when present, is the unit's reference
 * code: its whole value, exactly as written (`referenceCodeOf`). It refuses the bag, with
 * every reason found, when:
 *
 *   - one of the four tag files is missing, or a tag file is larger than
 *     `TAG_FILE_LIMIT`, begins with a UTF-8 byte order mark, or is not
 *     UTF-8 (RFC 8493 §2.3);
 *   - the declaration's values are not those above, or `bag-info.txt`
 *     lacks one of `REQUIRED_BAG_INFO` or gives `Payload-Oxum` or
 *     `Internal-Sender-Identifier` more than once (§2.2.2);
 *   - `Payload-Oxum` disagrees with the listing of `data/` (bytes and file
 *     count);
 *   - a manifest line is not a SHA-256, whitespace and a path; a path has
 *     a percent sign that is not `%0A`, `%0D` or `%25` (the only
 *     characters §2.1.3 encodes, decoded in one pass, so `%250A` is a
 *     literal `%0A`), is not relative within the bag (a leading `/`, an
 *     empty, `.` or `..` segment), or is given twice;
 *   - the payload manifest names a path outside `data/` or a file the
 *     listing lacks, or the listing holds a payload file it does not name;
 *   - the tag manifest lists a file the bag lacks or one whose bytes do
 *     not have the SHA-256 it gives, or does not list a tag file of the
 *     bag (every object outside `data/` but the tag manifests themselves:
 *     `metadata/` and any other tag folder included);
 *   - the payload is in no known layout (`layoutOf`): `captures-by-pass`
 *     when every payload file sits under a `captura-K/` or `sesion-K/`
 *     folder of `data/captures/`, `captures` when every one sits in
 *     `data/captures/` or a folder beneath it other than a pass folder
 *     (a folder per document, or the intake's `calibration/` and
 *     `replaced/<delivery>/`), `base-corrections` when
 *     every one sits under `data/base/` or `data/corrections/` and
 *     `data/base/` holds at least one (a single-layer bag has only
 *     `data/base/`).
 *
 * Whether a folder is a bag at all is decided before `readBag`, from a
 * listing of its top level (`isBagTop`): a folder with none of the four
 * tag files there is not a bag, and is reported as skipped rather than
 * refused, so that a run over the bucket root passes over the collection
 * folders beside the bags.
 *
 * `manifestSha256` and `tagmanifestSha256` are the SHA-256 of the two
 * manifest files themselves.
 *
 * @version v0.10.0
 */

import { createHash } from "node:crypto";
import { decodeUtf8 } from "../../../app/lib/import/csv";
import type { BagObject, BagStore } from "./rclone";

export const STAGES = ["captures", "publications", "document", "issues", "ocr"] as const;
export type Stage = (typeof STAGES)[number];
export type PayloadLayout = "captures" | "captures-by-pass" | "base-corrections";

/** Fields `bag-info.txt` must hold for the bag to be registered. */
export const REQUIRED_BAG_INFO = ["Payload-Oxum", "Bagging-Date"] as const;
/** The largest tag file the command reads. */
export const TAG_FILE_LIMIT = 64 * 1024 * 1024;
export const TAG_FILES = ["bagit.txt", "bag-info.txt", "manifest-sha256.txt", "tagmanifest-sha256.txt"] as const;

/** True when a folder's top-level files hold at least one of the four tag files. */
export function isBagTop(top: BagObject[]): boolean {
  return top.some((o) => (TAG_FILES as readonly string[]).includes(o.path));
}

/** A collection-level bag the collection-bags file lists, with its stage. */
export interface CollectionBag {
  identifier: string;
  stage: Stage;
  line: number;
}

export type ParsedIdentifier =
  | { kind: "unit"; referenceCode: string; stage: Stage; generation: string | null }
  | { kind: "collection"; referenceCode: null; stage: Stage; generation: null }
  | { kind: "refused"; reason: string };

const NAME = /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/;
const UNIT = /^(.+)-(captures|publications|issues|ocr)(?:-(\d{4}-\d{2}))?$/;
const DOCUMENT = /^(.+)-(d\d{3,})(?:-(\d{4}-\d{2}))?$/;
/** The July names of the 54 AHR bags: `co-ahr-<fondo>-<file>-NNN`. */
const JULY = /^co-ahr-(?:notarial|judicial|concejo)-[a-z0-9-]*\d{3}$/;
/** `bagit.txt` as RFC 8493 §2.1.1 gives it: exactly these two lines, in this order. */
const DECLARATION = /^BagIt-Version: ([^\r\n]*)\r?\nTag-File-Character-Encoding: ([^\r\n]*)\r?\n?$/;

/** The unit, stage and generation a bag's identifier gives; see the module header. */
export function parseBagIdentifier(name: string, collectionBags: Map<string, CollectionBag>): ParsedIdentifier {
  if (!NAME.test(name) || name.includes("--")) {
    return { kind: "refused", reason: `the identifier ${JSON.stringify(name)} is not lowercase letters, digits, dots and hyphens` };
  }
  const listed = collectionBags.get(name);
  if (listed && JULY.test(name)) {
    return {
      kind: "refused",
      reason: "the identifier is a July name of the AHR bags (co-ahr-<fondo>-<file>-NNN), which are renamed on B2 to " +
        "co-ahr/<reference code>-captures/ before they are registered; listing it in --collection-bags does not change that",
    };
  }
  if (listed) return { kind: "collection", referenceCode: null, stage: listed.stage, generation: null };
  const unit = UNIT.exec(name);
  if (unit) return { kind: "unit", referenceCode: unit[1], stage: unit[2] as Stage, generation: unit[3] ?? null };
  const doc = DOCUMENT.exec(name);
  if (doc) return { kind: "unit", referenceCode: doc[1], stage: "document", generation: doc[3] ?? null };
  return {
    kind: "refused",
    reason: `the identifier does not end in a stage (-captures, -publications, -issues, -ocr or -dNNN, then an optional generation such as -2022-24); ` +
      `a collection-level bag must be listed in --collection-bags; the July names of the AHR bags (co-ahr-notarial-tomo-NNN and the like) ` +
      `are renamed on B2 to co-ahr/<reference code>-captures/ before they are registered`,
  };
}

/** `bag-info.txt` as an object: every label, its value, or its values in order when repeated. */
export function parseBagInfo(text: string): Record<string, string | string[]> {
  const fields: Array<[string, string]> = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    if (/^[ \t]/.test(line) && fields.length > 0) {
      fields[fields.length - 1][1] = `${fields[fields.length - 1][1]} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    fields.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  const out: Record<string, string | string[]> = {};
  for (const [label, value] of fields) {
    const held = out[label];
    if (held === undefined) out[label] = value;
    else out[label] = Array.isArray(held) ? [...held, value] : [held, value];
  }
  return out;
}

/** BagIt's encoding of a manifest path, decoded in one pass: `%0A`, `%0D` and `%25`, and nothing else. */
const decodePath = (p: string) => p.replace(/%(0A|0D|25)/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/**
 * A manifest's lines as path to SHA-256, with every line that is not
 * well formed, every path §2.1.3 does not allow, and every path given
 * twice, as a reason naming the file and the line.
 */
export function parseManifest(text: string, file: string): { entries: Map<string, string>; errors: string[] } {
  const entries = new Map<string, string>();
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  lines.forEach((line, i) => {
    const at = `${file} line ${i + 1}`;
    const m = /^([0-9a-fA-F]{64})[ \t]+(\S.*)$/.exec(line);
    if (!m) {
      errors.push(`${at} is not a SHA-256 and a path`);
      return;
    }
    const encoded = m[2];
    if ((encoded.match(/%/g) ?? []).length !== (encoded.match(/%(0A|0D|25)/gi) ?? []).length) {
      errors.push(`${at} has a percent sign that is not %0A, %0D or %25`);
      return;
    }
    const p = decodePath(encoded);
    if (p.startsWith("/") || p.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
      errors.push(`${at} has a path that is not relative within the bag`);
      return;
    }
    if (entries.has(p)) {
      errors.push(`${file} gives ${p} twice`);
      return;
    }
    entries.set(p, m[1].toLowerCase());
  });
  return { entries, errors };
}

/** The payload layout of the paths under `data/` (without `data/`), or null. */
export function layoutOf(payload: string[]): PayloadLayout | null {
  if (payload.length === 0) return null;
  const pass = (p: string) => /^captures\/(?:captura|sesion)-\d+\/.+$/.test(p);
  if (payload.every(pass)) return "captures-by-pass";
  if (payload.every((p) => /^captures\/.+$/.test(p) && !pass(p))) return "captures";
  if (payload.every((p) => /^(?:base|corrections)\/.+$/.test(p)) && payload.some((p) => p.startsWith("base/"))) return "base-corrections";
  return null;
}

export interface ReadBag {
  identifier: string;
  /** The bag's folder in the bucket, with its trailing slash. */
  key: string;
  bagInfo: Record<string, string | string[]>;
  payloadOxum: string;
  baggingDate: string;
  /** `Internal-Sender-Identifier`, exactly as written, or null. */
  senderIdentifier: string | null;
  manifestSha256: string;
  tagmanifestSha256: string;
  layout: PayloadLayout;
  files: number;
  bytes: number;
}

export type BagReading = { kind: "bag"; bag: ReadBag } | { kind: "refused"; reasons: string[] };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const isTagManifest = (p: string) => /^tagmanifest-[a-z0-9]+\.txt$/.test(p);
const BOM = [0xef, 0xbb, 0xbf];

/** A reference code as a bag identifier writes it: lowercase, each run of whitespace one hyphen. */
export const normaliseCode = (code: string) => code.trim().toLowerCase().replace(/\s+/g, "-");

/**
 * The unit's reference code: the whole value of
 * `Internal-Sender-Identifier`, exactly as written, when the identifier's
 * stem is its normalised form, or, for a stem that does not start with
 * `co-`, that form after a two-segment `<country>-<archive>-` prefix
 * (`us-sbmal-ms-49` for `MS 49`), in which case `workspace` is the
 * archive segment (`sbmal`), the slug of the only workspace the code may
 * belong to; the stem itself when there is no
 * `Internal-Sender-Identifier`; otherwise a refusal. A `co-*` stem must
 * equal the normalised code exactly.
 */
export function referenceCodeOf(
  stem: string,
  sender: string | null,
): { code: string; workspace: string | null } | { reason: string } {
  if (sender === null) return { code: stem, workspace: null };
  const n = normaliseCode(sender);
  if (n === stem) return { code: sender, workspace: null };
  const prefixed = /^[a-z0-9]+-([a-z0-9]+)-(.+)$/.exec(stem);
  if (!stem.startsWith("co-") && prefixed && prefixed[2] === n) return { code: sender, workspace: prefixed[1] };
  return {
    reason: `Internal-Sender-Identifier ${sender} normalises to ${n}, which is not the identifier's stem ${stem}` +
      (stem.startsWith("co-") ? "" : " nor that stem after a <country>-<archive>- prefix"),
  };
}

/** Lists the bag in `prefix` named `identifier` and reads its tag files; see the module header. */
export async function readBag(store: BagStore, prefix: string, identifier: string): Promise<BagReading> {
  const key = `${prefix}${identifier}/`;
  const objects = await store.listObjects(key);
  const byPath = new Map<string, BagObject>(objects.map((o) => [o.path, o]));
  const payload = objects.filter((o) => o.path.startsWith("data/"));
  const tagObjects = objects.filter((o) => !o.path.startsWith("data/"));

  const reasons: string[] = [];
  for (const tag of TAG_FILES) if (!byPath.has(tag)) reasons.push(`no ${tag}`);
  const bytesOf: Record<string, Uint8Array> = {};
  const textOf: Record<string, string> = {};
  for (const o of tagObjects) {
    if (o.size > TAG_FILE_LIMIT) {
      reasons.push(`${o.path} is ${o.size} bytes, over the ${TAG_FILE_LIMIT}-byte limit for a tag file`);
      continue;
    }
    const bytes = await store.cat(`${key}${o.path}`);
    bytesOf[o.path] = bytes;
    if (!(TAG_FILES as readonly string[]).includes(o.path)) continue;
    if (BOM.every((b, i) => bytes[i] === b)) {
      reasons.push(`${o.path} begins with a byte order mark`);
      continue;
    }
    try {
      textOf[o.path] = decodeUtf8(bytes);
    } catch {
      reasons.push(`${o.path} is not UTF-8`);
    }
  }

  if (textOf["bagit.txt"] !== undefined) {
    const declaration = DECLARATION.exec(textOf["bagit.txt"]);
    if (!declaration) {
      reasons.push("bagit.txt is not exactly the two lines BagIt-Version: <version> and Tag-File-Character-Encoding: UTF-8, in that order");
    } else {
      const [, version, encoding] = declaration;
      if (!["0.97", "1.0"].includes(version)) reasons.push(`bagit.txt: BagIt-Version ${version} is not 0.97 or 1.0`);
      if (encoding.toUpperCase() !== "UTF-8") reasons.push(`bagit.txt: Tag-File-Character-Encoding ${encoding} is not UTF-8`);
    }
  }
  const bagInfo = textOf["bag-info.txt"] !== undefined ? parseBagInfo(textOf["bag-info.txt"]) : {};
  if (textOf["bag-info.txt"] !== undefined) {
    for (const field of REQUIRED_BAG_INFO) if (!first(bagInfo[field])) reasons.push(`bag-info.txt has no ${field}`);
    for (const field of ["Payload-Oxum", "Internal-Sender-Identifier"]) {
      if (Array.isArray(bagInfo[field])) reasons.push(`bag-info.txt gives ${field} more than once`);
    }
  }

  const files = payload.length;
  const bytes = payload.reduce((n, o) => n + o.size, 0);
  const oxum = first(bagInfo["Payload-Oxum"]) ?? "";
  if (oxum && !Array.isArray(bagInfo["Payload-Oxum"])) {
    const m = /^(\d+)\.(\d+)$/.exec(oxum);
    if (!m) reasons.push(`Payload-Oxum ${JSON.stringify(oxum)} is not <bytes>.<files>`);
    else if (Number(m[1]) !== bytes || Number(m[2]) !== files) {
      reasons.push(`Payload-Oxum ${oxum} disagrees with the listing of data/: ${bytes} bytes in ${files} files`);
    }
  }

  if (textOf["manifest-sha256.txt"] !== undefined) {
    const { entries, errors } = parseManifest(textOf["manifest-sha256.txt"], "manifest-sha256.txt");
    reasons.push(...errors);
    const outside = [...entries.keys()].filter((p) => !p.startsWith("data/"));
    if (outside.length > 0) reasons.push(`manifest-sha256.txt names ${outside.length} paths outside data/, the first ${outside[0]}`);
    const unlisted = [...entries.keys()].filter((p) => p.startsWith("data/") && !byPath.has(p));
    if (unlisted.length > 0) reasons.push(`manifest-sha256.txt names ${unlisted.length} files the listing lacks, the first ${unlisted[0]}`);
    const unnamed = payload.filter((o) => !entries.has(o.path));
    if (unnamed.length > 0) reasons.push(`the listing holds ${unnamed.length} payload files manifest-sha256.txt does not name, the first ${unnamed[0].path}`);
  }

  if (textOf["tagmanifest-sha256.txt"] !== undefined) {
    const { entries, errors } = parseManifest(textOf["tagmanifest-sha256.txt"], "tagmanifest-sha256.txt");
    reasons.push(...errors);
    for (const [p, want] of entries) {
      if (p.startsWith("data/") || !byPath.has(p)) reasons.push(`tagmanifest-sha256.txt lists ${p}, which the bag lacks`);
      else if (bytesOf[p] && sha256(bytesOf[p]) !== want) reasons.push(`${p} does not match its SHA-256 in tagmanifest-sha256.txt`);
    }
    for (const o of tagObjects) {
      if (!isTagManifest(o.path) && !entries.has(o.path)) reasons.push(`tagmanifest-sha256.txt does not list ${o.path}`);
    }
  }

  const layout = layoutOf(payload.map((o) => o.path.slice("data/".length)));
  if (layout === null && payload.length > 0) {
    const tops = [...new Set(payload.map((o) => o.path.split("/").slice(0, 3).join("/")))].slice(0, 5);
    reasons.push(`the payload is in no known layout (captures, captures-by-pass or base-corrections); it holds ${tops.join(", ")}`);
  }
  if (payload.length === 0) reasons.push("data/ is empty");

  if (reasons.length > 0) return { kind: "refused", reasons };
  const sender = bagInfo["Internal-Sender-Identifier"];
  return {
    kind: "bag",
    bag: {
      identifier,
      key,
      bagInfo,
      payloadOxum: oxum,
      baggingDate: first(bagInfo["Bagging-Date"])!,
      senderIdentifier: typeof sender === "string" && sender.trim() !== "" ? sender.trim() : null,
      manifestSha256: sha256(bytesOf["manifest-sha256.txt"]),
      tagmanifestSha256: sha256(bytesOf["tagmanifest-sha256.txt"]),
      layout: layout!,
      files,
      bytes,
    },
  };
}

// @version v0.10.0
