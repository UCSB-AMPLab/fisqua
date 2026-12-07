/**
 * Preservation — OCFL digests
 *
 * This module deals with computing the digests that OCFL inventories and
 * the storage layout use.
 *
 * The digest algorithms the OCFL code computes, and their lengths as
 * hex. Content addressing uses `sha256` or `sha512` (OCFL 1.1 §3.4);
 * Neogranadina's objects use `sha256`, the digest every image already
 * has from capture. The storage layout's fallback (extension 0011)
 * defaults to `md5`, and `sha1` is in the spec's fixity table, so both
 * are computed too.
 *
 * `digestHex(alg, data)` returns the lowercase hex digest of a string
 * (as UTF-8) or of bytes. The SHA family comes from Web Crypto
 * (`crypto.subtle`), which the Worker and Node both provide. Web Crypto
 * has no MD5, so MD5 is computed here (RFC 1321). Nothing here reads a
 * file or the network; the caller hands in the bytes.
 *
 * `isDigest(alg, value)` holds for lowercase hex of the algorithm's
 * length, the form Fisqua writes. `computesDigest(alg)` holds for the
 * algorithms `digestHex` computes; `blake2b-512`, in the spec's table,
 * is not one of them.
 *
 * @version v0.11.0
 */

export type ContentDigestAlgorithm = "sha256" | "sha512";
export type DigestAlgorithm = "md5" | "sha1" | ContentDigestAlgorithm;

export const CONTENT_DIGEST_ALGORITHMS: readonly ContentDigestAlgorithm[] = ["sha512", "sha256"];

/** Hex lengths of the algorithms in the spec's digest table. */
export const DIGEST_HEX_LENGTH: Readonly<Record<string, number>> = {
  md5: 32,
  sha1: 40,
  sha256: 64,
  sha512: 128,
  "blake2b-512": 128,
};

const SUBTLE_NAME: Record<Exclude<DigestAlgorithm, "md5">, string> = {
  sha1: "SHA-1",
  sha256: "SHA-256",
  sha512: "SHA-512",
};

/** Whether `digestHex` computes the algorithm: md5 and the SHA family, not every algorithm the spec's table names. */
export function computesDigest(alg: string): alg is DigestAlgorithm {
  return alg === "md5" || Object.hasOwn(SUBTLE_NAME, alg);
}

export function isDigest(alg: string, value: string): boolean {
  const length = DIGEST_HEX_LENGTH[alg];
  return length !== undefined && value.length === length && /^[0-9a-f]+$/.test(value);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function digestHex(alg: DigestAlgorithm, data: string | Uint8Array): Promise<string> {
  // A copy when bytes are given: Web Crypto takes no view of a shared buffer.
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  if (alg === "md5") return md5Hex(bytes);
  const name = SUBTLE_NAME[alg];
  if (!name) throw new Error(`unsupported digest algorithm ${alg}`);
  return toHex(new Uint8Array(await crypto.subtle.digest(name, bytes)));
}

// MD5, RFC 1321.
const MD5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);

export function md5Hex(bytes: Uint8Array): string {
  const length = bytes.length;
  const total = (((length + 8) >>> 6) + 1) * 64;
  const buffer = new Uint8Array(total);
  buffer.set(bytes);
  buffer[length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(total - 8, (length * 8) >>> 0, true);
  view.setUint32(total - 4, Math.floor(length / 0x20000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);
  for (let offset = 0; offset < total; offset += 64) {
    for (let j = 0; j < 16; j++) m[j] = view.getUint32(offset + j * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + MD5_K[i] + m[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((f << MD5_SHIFT[i]) | (f >>> (32 - MD5_SHIFT[i])))) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((word, i) => out.setUint32(i * 4, word, true));
  return toHex(new Uint8Array(out.buffer));
}

// @version v0.11.0
