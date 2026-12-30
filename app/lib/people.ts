/**
 * People — Pronouns, Pills and Held Roles
 *
 * This module deals with the small vocabulary every screen that shows a
 * person shares: their pronouns, the pill beside their name, and, until
 * tasks replace volume and entry assignment, the workflow roles they
 * hold in a project. It imports nothing from the server, so screens and
 * loaders read the same values.
 *
 * `PRONOUNS` is the three choices a person can make in their settings;
 * not choosing is stored as null. `pronounContext` turns a stored choice
 * into the i18next `context` option: the Spanish bundle carries a
 * `_she`, `_he` and `_they` form of every noun for a person, and the
 * base key, with the combined form (Revisor/a), for a person who chose
 * none. The English bundle carries the base key only.
 *
 * `personLabel` writes a name with its pronouns as plain text, for the
 * selects, and the emails, that take text only.
 *
 * `PILL_KINDS` lists the pills in the order they appear: the three
 * standings, then Lead, which only a project gives. `PILL_CLASSES` holds
 * each pill's colours, plus `none`, the stone pill a table shows for a
 * person with no standing.
 *
 * `StandingSource` says where a person's standing comes from: the
 * workspace's own row, the federation's default (a grant-holder with no
 * row), or the platform admin's fixed Reviewer.
 *
 * `heldWorkflowRoles` gives the workflow roles a person holds in one
 * project, in `WORKFLOW_ROLE_PRECEDENCE` order, from their membership
 * row and their standing: a lead row gives `lead`; any row gives
 * `cataloguer` for a Volunteer or Cataloguer, and `reviewer` and
 * `cataloguer` for a Reviewer. A person with no row holds none, and a
 * member with no standing holds none beyond `lead`: they read only.
 *
 * `commentAuthorRole` is the role a new volume or entry comment
 * snapshots: `lead` for a lead, `volunteer` for a Volunteer member, the
 * highest other held role, or null for a person who holds none (a
 * comment shows no pill then). `decisionCommentRole` is the role a
 * decision-thread comment snapshots: the author's standing, or nothing.
 *
 * @version v0.12.0
 */

import type { TFunction } from "i18next";
import type { CommentAuthorRole, Standing } from "./validation/enums";
import { WORKFLOW_ROLE_PRECEDENCE, highestProjectRole, type WorkflowRole } from "./workflow";

export const PRONOUNS = ["she", "he", "they"] as const;
export type Pronouns = (typeof PRONOUNS)[number];

/** Whether `value` is one of the three pronouns choices. */
export function isPronouns(value: unknown): value is Pronouns {
  return typeof value === "string" && (PRONOUNS as readonly string[]).includes(value);
}

/**
 * A person's name, or their email when they have no name, followed by
 * their pronouns in parentheses in the translator's language, as one
 * plain string: `Name (she/her)`. Nothing follows the name when the
 * person chose none.
 */
export function personLabel(
  t: TFunction,
  p: { name: string | null; email: string; pronouns: Pronouns | null },
): string {
  const name = p.name || p.email;
  return p.pronouns ? `${name} (${t(`people:pronouns.${p.pronouns}`)})` : name;
}

/** The i18next `context` for a stored pronouns choice; undefined when not set. */
export function pronounContext(p: Pronouns | null | undefined): Pronouns | undefined {
  return p ?? undefined;
}

export const PILL_KINDS = ["volunteer", "cataloguer", "reviewer", "lead"] as const;
export type PillKind = (typeof PILL_KINDS)[number];

export const PILL_CLASSES: Record<PillKind | "none", string> = {
  volunteer: "bg-parchment ring-1 ring-inset ring-parchment-deep text-stone-700",
  cataloguer: "bg-indigo-tint text-indigo",
  reviewer: "bg-white ring-1 ring-inset ring-sage text-sage-deep",
  lead: "bg-verdigris-tint text-verdigris-deep",
  none: "bg-stone-100 text-stone-600",
};

/** Whether `value` names a pill: a standing or Lead. */
export function isPillKind(value: unknown): value is PillKind {
  return typeof value === "string" && (PILL_KINDS as readonly string[]).includes(value);
}

export type StandingSource = "workspace" | "federation_default" | "platform_admin";

/** The workflow roles a person holds in a project (module header). */
export function heldWorkflowRoles(
  memberships: readonly { role: string }[],
  standing: Standing | null,
): WorkflowRole[] {
  if (memberships.length === 0) return [];
  const held = new Set<WorkflowRole>();
  if (memberships.some((m) => m.role === "lead")) held.add("lead");
  if (standing === "reviewer") {
    held.add("reviewer");
    held.add("cataloguer");
  } else if (standing === "cataloguer" || standing === "volunteer") {
    held.add("cataloguer");
  }
  return WORKFLOW_ROLE_PRECEDENCE.filter((r) => held.has(r));
}

/** The role a new volume or entry comment snapshots (module header). */
export function commentAuthorRole(
  memberships: readonly { role: string }[],
  standing: Standing | null,
): CommentAuthorRole | null {
  const top = highestProjectRole(heldWorkflowRoles(memberships, standing));
  if (top === null || top === "lead") return top;
  return standing === "volunteer" ? "volunteer" : top;
}

/** The role a decision-thread comment snapshots: the author's standing. */
export function decisionCommentRole(author: { standing: Standing | null }): CommentAuthorRole | undefined {
  return author.standing ?? undefined;
}

// @version v0.12.0
