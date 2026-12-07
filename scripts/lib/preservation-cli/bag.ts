/**
 * Scripts — reading the tag files of a BagIt bag
 *
 * This module deals with the two BagIt tag-file formats the fixity check
 * of bag copies reads (`./check.ts`): `bag-info.txt` and a manifest.
 * Registration reads OCFL objects (`./register-read.ts`) and reads no
 * bag.
 *
 * `parseBagInfo(text)` keeps `bag-info.txt` whole: every field in file
 * order; a continuation line, one that starts with a space or a tab,
 * joins the field before it with one space; a repeated label keeps every
 * value, as an array.
 *
 * `parseManifest(text, file)` reads a manifest's lines as path to
 * SHA-256, and reports as reasons every line that is not a SHA-256,
 * whitespace and a path; a path with a percent sign that is not `%0A`,
 * `%0D` or `%25` (the only characters RFC 8493 §2.1.3 encodes, decoded
 * in one pass, so `%250A` is a literal `%0A`); a path that is not
 * relative within the bag (a leading `/`, an empty, `.` or `..`
 * segment); and a path given twice.
 *
 * @version v0.11.0
 */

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

// @version v0.11.0
