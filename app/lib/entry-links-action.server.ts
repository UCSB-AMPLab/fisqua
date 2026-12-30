/**
 * The project description editor's link moves
 *
 * This module deals with the people and places section of the project
 * description editor (`/projects/:id/describe/:entryId`), which posts to
 * the editor route's action. `entryLinkMove` runs one move by `_action`,
 * the same intents the description editor's linkers post:
 *
 *   - `link_entity`, `link_place`: a new link to a record available in
 *     the workspace, with its role (approved by the federation's list at the
 *     moment of the write), and for a person the order, styling, office
 *     and name as written; a link with the same record and role on the
 *     entry is refused (`duplicate_link`);
 *     a record merged away, or no longer one available in the workspace, since
 *     the person chose it is refused (`record_merged`);
 *   - `update_entity_link`, `update_place_link`: new values for a link,
 *     guarded on the link as the page read it when editing began
 *     (`asRead`, JSON, with every field and the record); a link changed,
 *     repointed or removed since is refused (`link_changed`), and so is
 *     a token missing a field;
 *   - `remove_entity_link`, `remove_place_link`: the removal, guarded the
 *     same way; for a link listed unnamed, the page sends its opaque
 *     token, which stands for the link's fields while it is unchanged;
 *   - `reorder_entity_link`: the entry's person links in the order the
 *     person asked for (`order`, every link's id), guarded on the order
 *     they saw (`asReadOrder`).
 *
 * Every move first asks `entryLinkAccess` whether the person may edit
 * the entry's links; anyone who may not is answered 403. The access's
 * guards run first in the batch, so a task released or submitted since
 * the check refuses the write (`task_changed`), and so does an entry
 * submitted, approved or given its description (`entry_changed`). On an
 * approved entry an admin or a lead may only change a role the
 * federation no longer approves (`role_fix`), to another role it
 * approves (`role_refused` otherwise), or remove a link to a record no
 * longer available in the workspace (`not_allowed` for any other); any other
 * move there is answered 403. Answers are `{ ok: true, message }` or
 * `{ ok: false, error }`, as the linkers read them.
 *
 * @version v0.12.0
 */

import { drizzle } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod/v4";
import { entities, entryEntities, entryPlaces, places } from "../db/schema";
import { authorityScope } from "./authority-ownership.server";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { attributesJson, withOffice } from "./link-attributes.server";
import { isRefusedLinkRole } from "./link-roles.server";
import { TASK_NOT_HELD } from "./tasks/subject-guard.server";
import { attributionCertaintyFromForm } from "./validation/junctions";
import {
  composeEntryEntityLink,
  composeEntryLinkRemove,
  composeLinkRecordHidden,
  composeEntryLinkReorder,
  composeEntryLinkUpdate,
  composeEntryPlaceLink,
  ENTRY_LINK_CHANGED,
  ENTRY_LINK_RECORD_GONE,
  ENTRY_NOT_EDITABLE,
  entryLinkAccess,
  parseEntryLinkAsRead,
  ENTRY_ACCESS_GONE,
  hiddenLinkAsRead,
  isHiddenLinkToken,
  type EntryLinkFields,
} from "./entry-links.server";

/** The guard code of a role fix on a link whose role the federation still approves. */
const ROLE_NOT_REFUSED = "entry_link_role_not_refused";
/** The guard code of a removal on an approved entry whose record the workspace can still see. */
const LINK_NOT_HIDDEN = "entry_link_not_hidden";
/** The guard code of a refused role's change to the same role, or to one not approved. */
const ROLE_FIX_NOT_APPROVED = "entry_link_role_fix_not_approved";

/** The intents this module answers. */
export const ENTRY_LINK_INTENTS = new Set([
  "link_entity",
  "update_entity_link",
  "remove_entity_link",
  "reorder_entity_link",
  "link_place",
  "update_place_link",
  "remove_place_link",
]);

type Answer = { ok: true; message: string } | { ok: false; error: string };
type Ctx = { get: (key: any) => any; cloudflare: { env: { DB: D1Database } } };

const text = (form: FormData, key: string) => {
  const v = form.get(key);
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
};

/** A posted JSON list of ids; null when malformed. */
function idList(form: FormData, key: string): string[] | null {
  const raw = form.get(key);
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "") ? (v as string[]) : null;
  } catch {
    return null;
  }
}

/** Runs one link move on the entry (module header). */
export async function entryLinkMove(context: Ctx, entryId: string, form: FormData): Promise<Response | Answer> {
  const db = drizzle(context.cloudflare.env.DB);
  const access = await entryLinkAccess(db, context, entryId);
  if (!access.ok) return Response.json({ ok: false, error: "not_allowed" }, { status: 403 });
  const { tenant } = access;
  const intent = String(form.get("_action") ?? "");
  const now = Date.now();
  // On an approved entry, only a refused role's change (module header).
  if (access.mode === "role_fix" && !["update_entity_link", "update_place_link", "remove_entity_link", "remove_place_link"].includes(intent)) {
    return Response.json({ ok: false, error: "not_allowed" }, { status: 403 });
  }

  const run = async (statements: BatchItem<"sqlite">[], message: string): Promise<Answer> => {
    try {
      await db.batch([...access.guards, ...statements] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
      return { ok: true, message };
    } catch (e) {
      if (isBatchGuardError(e, TASK_NOT_HELD)) return { ok: false, error: "task_changed" };
      if (isBatchGuardError(e, ENTRY_NOT_EDITABLE)) return { ok: false, error: "entry_changed" };
      if (isBatchGuardError(e, ENTRY_LINK_RECORD_GONE)) return { ok: false, error: "record_merged" };
      if (isBatchGuardError(e, ROLE_NOT_REFUSED) || isBatchGuardError(e, LINK_NOT_HIDDEN) || isBatchGuardError(e, ENTRY_ACCESS_GONE)) return { ok: false, error: "not_allowed" };
      if (isBatchGuardError(e, ROLE_FIX_NOT_APPROVED)) return { ok: false, error: "role_refused" };
      if (isBatchGuardError(e, ENTRY_LINK_CHANGED)) return { ok: false, error: "link_changed" };
      if (isRefusedLinkRole(e)) return { ok: false, error: "role_refused" };
      if (/UNIQUE constraint/.test(String(e)) || /UNIQUE constraint/.test(String((e as { cause?: unknown })?.cause))) return { ok: false, error: "duplicate_link" };
      throw e;
    }
  };

  switch (intent) {
    case "link_entity": {
      // A new link goes after the entry's last; a posted order is not read.
      const parsed = z.object({ entityId: z.string().min(1), role: z.string().trim().min(1) }).safeParse({ entityId: form.get("entityId"), role: form.get("role") });
      const certainty = attributionCertaintyFromForm(form);
      if (!parsed.success || !certainty.ok) return { ok: false, error: "generic" };
      const seen = await db.select({ id: entities.id }).from(entities).where(and(eq(entities.id, parsed.data.entityId), authorityScope(entities, tenant.federationId, tenant.id))).get();
      if (!seen) return { ok: false, error: "generic" };
      return run(
        composeEntryEntityLink(db, {
          federationId: tenant.federationId,
          tenantId: tenant.id,
          entryId,
          entityId: parsed.data.entityId,
          role: parsed.data.role,
          honorific: text(form, "honorific"),
          attributes: attributesJson(text(form, "function")),
          nameAsRecorded: text(form, "nameAsRecorded"),
          attributionCertainty: certainty.value ?? null,
          createdAt: now,
        }),
        "entity_linked",
      );
    }
    case "link_place": {
      const parsed = z.object({ placeId: z.string().min(1), role: z.string().trim().min(1) }).safeParse({ placeId: form.get("placeId"), role: form.get("role") });
      const certainty = attributionCertaintyFromForm(form);
      if (!parsed.success || !certainty.ok) return { ok: false, error: "generic" };
      const seen = await db.select({ id: places.id }).from(places).where(and(eq(places.id, parsed.data.placeId), authorityScope(places, tenant.federationId, tenant.id))).get();
      if (!seen) return { ok: false, error: "generic" };
      return run(
        composeEntryPlaceLink(db, {
          federationId: tenant.federationId,
          tenantId: tenant.id,
          entryId,
          placeId: parsed.data.placeId,
          role: parsed.data.role,
          attributionCertainty: certainty.value ?? null,
          createdAt: now,
        }),
        "place_linked",
      );
    }
    case "update_entity_link":
    case "update_place_link": {
      const kind = intent === "update_entity_link" ? "entity" : "place";
      const linkId = text(form, "linkId");
      const role = text(form, "role");
      const asRead = parseEntryLinkAsRead(kind, form.get("asRead"));
      const certainty = attributionCertaintyFromForm(form);
      if (!linkId || !role) return { ok: false, error: "generic" };
      if (!asRead) return { ok: false, error: "link_changed" };
      if (access.mode === "role_fix") {
        // Only the role, and only while the federation refuses the one stored.
        const table = kind === "entity" ? entryEntities : entryPlaces;
        const list = kind === "entity" ? "entity_role" : "place_role";
        const refused = composeBatchGuard(
          db,
          sql`NOT EXISTS (SELECT 1 FROM vocabulary_values v, ${table} x WHERE x.id = ${linkId} AND v.federation_id = ${tenant.federationId} AND v.list = ${list} AND v.code = x.role AND v.status = 'approved')`,
          ROLE_NOT_REFUSED,
        );
        // The role it gets must be another one, approved now: keeping the refused role changes nothing.
        const approved = composeBatchGuard(
          db,
          sql`EXISTS (SELECT 1 FROM ${table} x WHERE x.id = ${linkId} AND x.role <> ${role})
            AND EXISTS (SELECT 1 FROM vocabulary_values v WHERE v.federation_id = ${tenant.federationId} AND v.list = ${list} AND v.code = ${role} AND v.status = 'approved')`,
          ROLE_FIX_NOT_APPROVED,
        );
        return run([refused, approved, ...composeEntryLinkUpdate(db, { federationId: tenant.federationId, kind, linkId, entryId, asRead, changes: { role } })], "updated");
      }
      if (!certainty.ok) return { ok: false, error: "generic" };
      const changes: EntryLinkFields = { role, ...(certainty.value === undefined ? {} : { attributionCertainty: certainty.value }) };
      if (kind === "entity") {
        changes.honorific = text(form, "honorific");
        changes.nameAsRecorded = text(form, "nameAsRecorded");
        changes.attributes = withOffice(typeof asRead.attributes === "string" ? asRead.attributes : "{}", text(form, "function"));
      }
      return run(composeEntryLinkUpdate(db, { federationId: tenant.federationId, kind, linkId, entryId, asRead, changes }), "updated");
    }
    case "remove_entity_link":
    case "remove_place_link": {
      const kind = intent === "remove_entity_link" ? "entity" : "place";
      const linkId = text(form, "linkId");
      if (!linkId) return { ok: false, error: "generic" };
      // A hidden link's token stands for its fields while the link is unchanged and still hidden.
      const posted = form.get("asRead");
      const asRead = isHiddenLinkToken(posted) ? await hiddenLinkAsRead(db, tenant, kind, entryId, linkId, posted) : parseEntryLinkAsRead(kind, posted);
      if (!asRead) return { ok: false, error: "link_changed" };
      // On an approved entry, only a link to a record no longer available in the workspace.
      const hidden = access.mode === "role_fix" ? [composeLinkRecordHidden(db, { kind, linkId, tenantId: tenant.id, federationId: tenant.federationId }, LINK_NOT_HIDDEN)] : [];
      return run([...hidden, ...composeEntryLinkRemove(db, { kind, linkId, entryId, asRead })], "link_removed");
    }
    case "reorder_entity_link": {
      const seen = idList(form, "asReadOrder");
      const order = idList(form, "order");
      // The order asked for is the one seen, rearranged: the same ids, each once.
      if (!seen || !order || order.length === 0 || order.length !== seen.length || new Set(order).size !== order.length || !order.every((id) => seen.includes(id))) {
        return { ok: false, error: "generic" };
      }
      return run(composeEntryLinkReorder(db, { entryId, tenantId: tenant.id, seen, order }), "reordered");
    }
    default:
      return { ok: false, error: "generic" };
  }
}

// @version v0.12.0
