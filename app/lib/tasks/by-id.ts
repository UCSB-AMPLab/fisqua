/**
 * Tasks by Id — keeping a read to the ids it is given
 *
 * This module deals with the workspace condition of a read that already
 * names its rows by id. Every read of a workspace's rows names the
 * workspace too, and when SQLite has no statistics it can take the
 * workspace's index for that condition and go through everything the
 * workspace holds, instead of the few rows asked for. `ofTenant`,
 * `ofTenants` and `ofWorkspaceOrShared` write the condition with a unary `+`, which keeps it as a
 * test on each row and lets no index serve it, so the ids decide which
 * rows are read.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

/** The ids as one bound value, however many there are: a statement takes at most a hundred. */
export const idsOf = (ids: readonly string[]): SQL => sql`SELECT value FROM json_each(${JSON.stringify(ids)})`;

/** True on a row of the workspace, for a read that names its rows by id. */
export const ofTenant = (column: SQLiteColumn, tenantId: string): SQL => sql`+${column} = ${tenantId}`;

/** True on an entity or place the workspace sees, its own or its federation's shared ones, for a read that names its rows by id. */
export const ofWorkspaceOrShared = (table: { tenantId: SQLiteColumn; federationId: SQLiteColumn }, tenant: { id: string; federationId: string }): SQL =>
  sql`+${table.federationId} = ${tenant.federationId} AND (${table.tenantId} IS NULL OR ${ofTenant(table.tenantId, tenant.id)})`;

/** True on a row of any of the workspaces, for a read that names its rows by id. */
export const ofTenants = (column: SQLiteColumn, tenantIds: readonly string[]): SQL =>
  sql`+${column} IN (${idsOf(tenantIds)})`;

// @version v0.12.0
