/**
 * Preservation — the inventory's digest sidecar
 *
 * This module deals with the digest sidecar written beside every
 * `inventory.json`.
 *
 * Every `inventory.json` of an OCFL object, at the root and in each
 * version directory, has beside it a sidecar named
 * `inventory.json.<digestAlgorithm>` that holds the inventory's digest,
 * one or more spaces or tabs, and `inventory.json` (OCFL 1.1 §3.6).
 * Fisqua writes one space and a trailing newline (`sidecarText`).
 *
 * `checkSidecar(text, inventoryBytes, alg)` reads a sidecar against the
 * bytes of the inventory beside it, and reports E061 when the text is
 * not one such line (a final newline is allowed, uppercase hex too),
 * E059 when the digest is not of the algorithm's length (the sidecar is
 * of another algorithm), and E060 when it is not the digest of the
 * bytes.
 *
 * @version v0.11.0
 */

import { DIGEST_HEX_LENGTH, digestHex, type ContentDigestAlgorithm } from "./digest";
import { INVENTORY_FILE } from "./inventory";
import { reporter, type OcflReport } from "./report";

export function sidecarName(alg: ContentDigestAlgorithm): string {
  return `${INVENTORY_FILE}.${alg}`;
}

export function sidecarText(digest: string): string {
  return `${digest} ${INVENTORY_FILE}\n`;
}

const SIDECAR_LINE = /^([0-9A-Fa-f]+)[ \t]+inventory\.json\n?$/;

export async function checkSidecar(text: string, inventoryBytes: Uint8Array, alg: ContentDigestAlgorithm): Promise<OcflReport> {
  const { report, error } = reporter();
  const m = SIDECAR_LINE.exec(text);
  if (!m) {
    error("E061", `${sidecarName(alg)} is not a digest, whitespace and ${INVENTORY_FILE}`);
    return report;
  }
  const given = m[1].toLowerCase();
  if (given.length !== DIGEST_HEX_LENGTH[alg]) {
    error("E059", `${sidecarName(alg)} holds a digest of ${given.length} hex characters, not a ${alg}`);
    return report;
  }
  const actual = await digestHex(alg, inventoryBytes);
  if (given !== actual) error("E060", `${sidecarName(alg)} gives ${given}; the inventory's ${alg} is ${actual}`);
  return report;
}

// @version v0.11.0
