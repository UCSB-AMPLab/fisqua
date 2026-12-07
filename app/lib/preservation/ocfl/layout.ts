/**
 * Preservation — the storage layout, OCFL extension 0011
 *
 * This module deals with where an object lives under a storage root, by
 * OCFL extension 0011.
 *
 * Where an object lives under the storage root is given by the layout
 * extension the root's `ocfl_layout.json` names. Fisqua's storage roots
 * use 0011, the Direct Clean Path Layout
 * (https://ocfl.github.io/extensions/0011-direct-clean-path-layout.html),
 * with `encodeUTF: true`: the object id is its path, with the characters
 * that are unsafe in a file name written as `=uXXXX`. Neogranadina's ids
 * (`co-ahrb/co-ahrb-not-n1-001`) hold none, so they map to themselves.
 *
 * `objectPathFor(id, params)` follows the extension's procedure, with
 * its defaults (`DIRECT_CLEAN_DEFAULTS`) for every parameter not given:
 *
 *   1. lone UTF-16 surrogates, which UTF-8 cannot carry, become
 *      `replacementString`;
 *   2. the id is split at `/`, and each part is cleaned:
 *      - with `encodeUTF`, a `=` followed by `u` and four hex digits is
 *        written `=u003D`; the listed control, whitespace and special
 *        characters are written `=u` and their code point in four
 *        uppercase hex digits; a part that begins with `~`, or is only
 *        periods, has its first character written so;
 *      - without it, whitespace becomes `whitespaceReplacementString`,
 *        control and special characters `replacementString`; leading
 *        spaces, `-` and `~` and trailing spaces are dropped; a part of
 *        periods only has its first replaced;
 *      - an empty part is dropped;
 *   3. a part longer than `maxPathSegmentLen`, or a joined path longer
 *      than `maxPathnameLen`, sends the id to the fallback: the
 *      `fallbackDigestAlgorithm` digest of the id as lowercase hex, cut
 *      into segments of `maxPathSegmentLen`, under `fallbackFolder` and
 *      `numberOfFallbackTuples` prefix folders of `fallbackTupleSize`
 *      characters taken from the digest's start.
 *
 * Lengths are counted in characters (code points), as the extension's
 * parameter definitions count them. Both fallbacks digest the id itself,
 * as the fallback's definition says ("from initial identifier"). The
 * `=` escape takes hex digits only, as the procedure says. A fallback
 * path longer than `maxPathnameLen`, parameters out of range, or a
 * `fallbackDigestAlgorithm` that `digestHex` does not compute (md5,
 * sha1, sha256 and sha512 are computed), are refused with an error.
 *
 * `ocflLayoutJson()` is the storage root's `ocfl_layout.json` (OCFL 1.1
 * §4.1: `extension` and `description`), and `layoutConfigJson(params)`
 * the extension's parameters, stored at `LAYOUT_CONFIG_PATH` with
 * `extensionName`. `PRESERVATION_LAYOUT` is the parameters Fisqua's
 * storage roots use.
 *
 * @version v0.11.0
 */

import { DIGEST_HEX_LENGTH, computesDigest, digestHex, type DigestAlgorithm } from "./digest";

export const DIRECT_CLEAN_EXTENSION = "0011-direct-clean-path-layout";
export const OCFL_LAYOUT_FILE = "ocfl_layout.json";
export const LAYOUT_CONFIG_PATH = `extensions/${DIRECT_CLEAN_EXTENSION}/config.json`;

export interface DirectCleanParams {
  maxPathSegmentLen: number;
  maxPathnameLen: number;
  encodeUTF: boolean;
  replacementString: string;
  whitespaceReplacementString: string;
  fallbackDigestAlgorithm: DigestAlgorithm;
  fallbackFolder: string;
  numberOfFallbackTuples: number;
  fallbackTupleSize: number;
}

export const DIRECT_CLEAN_DEFAULTS: Readonly<DirectCleanParams> = {
  maxPathSegmentLen: 127,
  maxPathnameLen: 32000,
  encodeUTF: false,
  replacementString: "_",
  whitespaceReplacementString: " ",
  fallbackDigestAlgorithm: "md5",
  fallbackFolder: "fallback",
  numberOfFallbackTuples: 0,
  fallbackTupleSize: 1,
};

export const PRESERVATION_LAYOUT: Readonly<DirectCleanParams> = { ...DIRECT_CLEAN_DEFAULTS, encodeUTF: true };

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ENCODE = /[\u0000-\u001F\u007F\u0020\u0085\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u3000*?:[\]"<>|(){}&'!;#@]/gu;
const EQUAL_ESCAPE = /=(u[0-9A-Fa-f]{4})/g;
const WHITESPACE = /[\u0009\u000A-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u3000]/gu;
const SPECIAL = /[\u0000-\u001F\u007F*?:[\]"<>|(){}&'!;#@]/gu;
const PERIODS = /^\.+$/;

const length = (s: string) => [...s].length;
const encodeChar = (c: string) => `=u${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

function resolve(params: Partial<DirectCleanParams>): DirectCleanParams {
  const p = { ...DIRECT_CLEAN_DEFAULTS, ...params };
  const positive = (n: number) => Number.isInteger(n) && n > 0;
  if (!positive(p.maxPathSegmentLen) || !positive(p.maxPathnameLen) || !positive(p.fallbackTupleSize)) {
    throw new Error("maxPathSegmentLen, maxPathnameLen and fallbackTupleSize must be positive integers");
  }
  if (!Number.isInteger(p.numberOfFallbackTuples) || p.numberOfFallbackTuples < 0) {
    throw new Error("numberOfFallbackTuples must be a non-negative integer");
  }
  const digestLength = DIGEST_HEX_LENGTH[p.fallbackDigestAlgorithm];
  // An algorithm `digestHex` cannot compute is refused here, not when the first long id needs the fallback.
  if (digestLength === undefined || !computesDigest(p.fallbackDigestAlgorithm)) {
    throw new Error(`unsupported fallbackDigestAlgorithm ${p.fallbackDigestAlgorithm}`);
  }
  if (p.numberOfFallbackTuples * p.fallbackTupleSize >= digestLength) {
    throw new Error("numberOfFallbackTuples times fallbackTupleSize must be less than the digest's length");
  }
  return p;
}

function cleanPart(part: string, p: DirectCleanParams): string {
  if (p.encodeUTF) {
    let n = part.replace(EQUAL_ESCAPE, "=u003D$1").replace(ENCODE, encodeChar);
    if (n.startsWith("~") || PERIODS.test(n)) n = encodeChar(n[0]) + n.slice(1);
    return n;
  }
  let n = part.replace(WHITESPACE, p.whitespaceReplacementString).replace(SPECIAL, p.replacementString);
  n = n.replace(/^[ ~-]+/, "").replace(/ +$/, "");
  if (PERIODS.test(n)) n = p.replacementString + n.slice(1);
  return n;
}

async function fallback(id: string, p: DirectCleanParams): Promise<string> {
  const digest = await digestHex(p.fallbackDigestAlgorithm, id);
  const tuples: string[] = [];
  for (let i = 0; i < p.numberOfFallbackTuples; i++) {
    tuples.push(digest.slice(i * p.fallbackTupleSize, (i + 1) * p.fallbackTupleSize));
  }
  const segments: string[] = [];
  for (let i = 0; i < digest.length; i += p.maxPathSegmentLen) segments.push(digest.slice(i, i + p.maxPathSegmentLen));
  const path = [p.fallbackFolder, ...tuples, ...segments].join("/");
  if (length(path) > p.maxPathnameLen) throw new Error(`the fallback path for ${id} is longer than maxPathnameLen`);
  return path;
}

export async function objectPathFor(id: string, params: Partial<DirectCleanParams> = {}): Promise<string> {
  const p = resolve(params);
  const source = id.replace(LONE_SURROGATE, p.replacementString);
  const parts: string[] = [];
  for (const raw of source.split("/")) {
    const part = cleanPart(raw, p);
    if (part === "") continue;
    if (length(part) > p.maxPathSegmentLen) return fallback(source, p);
    parts.push(part);
  }
  const path = parts.join("/");
  if (length(path) > p.maxPathnameLen) return fallback(source, p);
  return path;
}

export function ocflLayoutJson(): string {
  const layout = {
    extension: DIRECT_CLEAN_EXTENSION,
    description:
      "Direct Clean Path Layout: each object's id, with unsafe characters encoded, is its path from the storage root. " +
      `Parameters in ${LAYOUT_CONFIG_PATH}.`,
  };
  return `${JSON.stringify(layout, null, 2)}\n`;
}

export function layoutConfigJson(params: Partial<DirectCleanParams> = PRESERVATION_LAYOUT): string {
  const p = resolve(params);
  return `${JSON.stringify({ extensionName: DIRECT_CLEAN_EXTENSION, ...p }, null, 2)}\n`;
}

// @version v0.11.0
