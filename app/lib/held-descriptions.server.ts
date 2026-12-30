/**
 * Descriptions a Module Holds Something For
 *
 * This module deals with the one test of whether a description is a
 * volume Fisqua works on: a module holds something for it. That is a
 * capture delivery of its reference code, a pipeline volume, a
 * preservation object that is not withdrawn, or a cataloguing volume.
 *
 * `heldSql` gives those descriptions, for one module of the workspace,
 * as a SELECT of their ids. The volume board lists them, and a query
 * filed on a record looks for its volume among the record's ancestors.
 * With `among`, a SELECT of description ids, only those are looked up:
 * the join starts from them (CROSS JOIN keeps that order, whether or not
 * statistics were ever collected), and the rest of what the module or
 * the workspace holds is not read.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { BoardModule } from "./volume-board";

/** The descriptions of the workspace a module holds something for, as a SELECT of their ids (module header). */
export function heldSql(module: BoardModule, tenantId: string, among?: SQL): SQL {
  const only = among ? sql` AND description_id IN (${among})` : sql``;
  switch (module) {
    case "capture":
      // The deliveries name a reference code. Every one is read from the deliveries to the descriptions; a few, the other way.
      return among
        ? sql`SELECT cd.id FROM (${among}) a CROSS JOIN descriptions cd ON cd.id = a.id WHERE +cd.tenant_id = ${tenantId} AND EXISTS (SELECT 1 FROM capture_deliveries c WHERE c.tenant_id = ${tenantId} AND c.reference_code = cd.reference_code)`
        : sql`SELECT cd.id FROM (SELECT DISTINCT reference_code FROM capture_deliveries WHERE tenant_id = ${tenantId}) c CROSS JOIN descriptions cd ON cd.reference_code = c.reference_code WHERE cd.tenant_id = ${tenantId}`;
    case "pipeline":
      return sql`SELECT description_id FROM pipeline_volumes WHERE tenant_id = ${tenantId} AND description_id IS NOT NULL${only}`;
    case "preservation":
      return sql`SELECT description_id FROM preservation_objects WHERE tenant_id = ${tenantId} AND description_id IS NOT NULL AND state <> 'withdrawn'${only}`;
    case "cataloguing":
      return sql`SELECT description_id FROM volumes WHERE tenant_id = ${tenantId} AND description_id IS NOT NULL${only}`;
  }
}

// @version v0.12.0
