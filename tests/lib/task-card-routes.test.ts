/**
 * Tests — task cards link to registered routes
 *
 * This suite pins that the card of each registered kind of task links
 * to a page the app serves: the href is matched against every path in
 * `app/routes.ts`, with `:param` segments matching any one segment. The
 * notification digest links to these cards, so a wrong path is a link
 * to nothing in every email.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import routeConfig from "../../app/routes";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import type { TaskRow } from "../../app/db/schema";

interface RouteEntry {
  path?: string;
  children?: readonly RouteEntry[];
}

function paths(entries: readonly RouteEntry[], prefix = ""): string[] {
  return entries.flatMap((e) => {
    const here = e.path ? `${prefix}/${e.path}`.replace(/\/+/g, "/") : prefix;
    return [...(e.path ? [here] : []), ...paths(e.children ?? [], here)];
  });
}

const PATTERNS = paths(routeConfig as unknown as RouteEntry[]).map(
  (p) => new RegExp(`^${p.replace(/:[A-Za-z]+/g, "[^/]+")}$`),
);
const served = (href: string) => PATTERNS.some((re) => re.test(href));

describe("task cards", () => {
  it("each kind's card links to a registered route", () => {
    const task = { projectId: "p-1", subjectId: "s-1" } as TaskRow;
    for (const kind of TASK_KINDS.values()) {
      const href = kind.card({ ref: { type: kind.subjectTypes[0], id: "s-1" }, scope: "workspace", volumeDescriptionId: null, records: [], label: "x" }, task).href;
      expect(href, kind.kind).not.toBeNull();
      expect(served(href!), `${kind.kind}: ${href}`).toBe(true);
    }
  });

  it("the matcher refuses a path the app does not serve", () => {
    expect(served("/viewer/p-1/s-1")).toBe(false);
    expect(served("/projects/p-1/volumes/s-1")).toBe(true);
  });
});

// @version v0.12.0
