/**
 * The cited description of a new-record form
 *
 * This module deals with reading, from a new-record form, the
 * description the record is cited from (`authority-minimum.ts`): by its
 * id when the form was opened from a description, else by the
 * reference code typed, among the workspace's own descriptions. It
 * returns the cited fields as the minimum takes them, with an empty
 * description id when nothing matches, so the minimum refuses the form
 * under `cited.descriptionId`; and the description's dates, for "fl."
 * dates.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq } from "drizzle-orm";
import { descriptions } from "../db/schema";
import { readCitedDescription, type CitedDescriptionRow } from "./authority-create.server";

export async function citedFromForm(
  db: DrizzleD1Database<any>,
  tenantId: string,
  formData: FormData,
): Promise<{ cited: { descriptionId: string; nameAsWritten: string; role: string }; description: CitedDescriptionRow | null }> {
  const text = (name: string) => ((formData.get(name) as string | null) ?? "").trim();
  let description: CitedDescriptionRow | null = null;
  const id = text("citedDescriptionId");
  const reference = text("citedReference");
  if (id) {
    description = await readCitedDescription(db, id, [tenantId]);
  } else if (reference) {
    const hit = await db
      .select({ id: descriptions.id })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), eq(descriptions.referenceCode, reference)))
      .get();
    if (hit) description = await readCitedDescription(db, hit.id, [tenantId]);
  }
  return {
    cited: { descriptionId: description?.id ?? "", nameAsWritten: text("citedNameAsWritten"), role: text("citedRole") },
    description,
  };
}

// @version v0.12.0
