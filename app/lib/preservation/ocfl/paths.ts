/**
 * Preservation — OCFL path rules
 *
 * This module deals with the rules that OCFL content paths and logical
 * paths must follow.
 *
 * Content paths (the manifest's, relative to the object root) and
 * logical paths (a version state's, as the object presents them) obey
 * the same rules in OCFL 1.1 §3.5.2 and §3.5.3.1: segments joined by
 * `/`, no leading or trailing `/`, no empty, `.` or `..` segment, and
 * within one set no path given twice or standing as a directory of
 * another (`a/b` beside `a/b/c`).
 *
 * `pathProblem(path)` names the first rule a single path breaks, or
 * null; `conflictingPaths(paths)` lists the paths of a set that repeat
 * or that another path of the set has as a directory.
 *
 * @version v0.11.0
 */

export type PathProblem = "edge-slash" | "bad-segment";

export function pathProblem(path: string): PathProblem | null {
  if (path.startsWith("/") || path.endsWith("/")) return "edge-slash";
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return "bad-segment";
  }
  return null;
}

export function conflictingPaths(paths: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const p of paths) counts.set(p, (counts.get(p) ?? 0) + 1);
  const found = new Set<string>();
  for (const [p, n] of counts) {
    if (n > 1) found.add(p);
    const segments = p.split("/");
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      if (counts.has(dir)) {
        found.add(dir);
        found.add(p);
      }
    }
  }
  return [...found].sort();
}

// @version v0.11.0
