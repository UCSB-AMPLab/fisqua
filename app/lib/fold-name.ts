/**
 * Names compared as the same name
 *
 * This module deals with when two names are one name for the checks of
 * record proposals and the vocabulary: case and accents aside, so
 * "José Botero" and "JOSÉ BOTERO" are one name, as are "Alcalde
 * pedáneo" and "alcalde pedaneo". SQLite's `lower()` folds only ASCII
 * letters, so a check that must see accented case reads its candidates
 * and compares them here.
 *
 * Pure: no D1, no clock.
 *
 * @version v0.12.0
 */

/** The name decomposed (NFD), without its combining marks, lower case, trimmed. */
export function foldName(name: string): string {
  return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

// @version v0.12.0
