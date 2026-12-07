/**
 * Preservation — the OCFL conformance declarations
 *
 * This module deals with the conformance declaration files of an OCFL
 * object root and a storage root.
 *
 * An OCFL object root holds one declaration file, `0=ocfl_object_1.1`,
 * whose text is `ocfl_object_1.1` and a newline (OCFL 1.1 §3.2); a
 * storage root holds `0=ocfl_1.1`, whose text is `ocfl_1.1` and a
 * newline (§4.2). Both follow NAMASTE: the name is `0=` and the text.
 * The storage root's layout files are in `layout.ts`.
 *
 * @version v0.11.0
 */

export interface DeclarationFile {
  name: string;
  content: string;
}

export const OBJECT_DECLARATION: DeclarationFile = { name: "0=ocfl_object_1.1", content: "ocfl_object_1.1\n" };

export const STORAGE_ROOT_DECLARATION: DeclarationFile = { name: "0=ocfl_1.1", content: "ocfl_1.1\n" };

// @version v0.11.0
