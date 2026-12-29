/**
 * Linked preservation object — whether a description has one
 *
 * This module deals with the one condition every deletion of a
 * description asks: whether an object of the preservation registry is
 * linked to it (`preservation_objects.description_id`). The schema
 * clears the link when the description is deleted. The object would then
 * be found by its reference code alone, and a description that has that
 * code later, after an exchange of codes for example, would be given the
 * masters of another one. So a description with a linked object is not
 * deleted, whatever the object's state, until the object is linked to
 * another description or to none.
 *
 * The description page, the tree and the revert of an import ask it
 * before the write and again as a guard of the batch.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import { preservationObjects } from "../../db/schema";

/** Whether a preservation object is linked to the description, as a condition of a statement. */
export const linkedObjectSql = (descriptionId: string | SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${preservationObjects} po WHERE po.description_id = ${descriptionId})`;

// @version v0.12.0
