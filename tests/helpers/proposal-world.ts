/**
 * Test helper — a federation for record proposals
 *
 * This module deals with the federation the record proposal suites
 * share: the lead workspace (the default test tenant) with the work
 * system and authorities on, a member (AHR) with authorities on, a
 * federation that shares its authorities, one approved entity role and
 * one place role, a cited description in the member workspace with
 * dates, and the people the suites play: a member proposer who works in
 * the records and authorities areas, a member who works in neither, a
 * steward of the lead, and a Reviewer of the lead who is no steward.
 * Actors are built by hand. `memberCtx` gives a filing context with the
 * areas the proposer works in; `leadCtx` the envelope context in the
 * lead workspace.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "./db";
import { createTestUser } from "./auth";
import { createTestRepository } from "./repositories";
import { createTestDescription } from "./descriptions";
import { seedRoleLists } from "./vocabulary";
import { envCtx } from "./task-envelope";
import { AHR_TENANT_ID } from "../../app/lib/tenant";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { Tenant } from "../../app/context";

export const pdb = () => drizzle(env.DB, { schema });

export function actor(userId: string, tenantId: string, over: Partial<TaskActor> = {}): TaskActor {
  return { userId, standing: "cataloguer", tenantId, isWorkspaceAdmin: false, areaAdmin: new Set(), leadOf: new Set(), isSteward: false, ...over };
}

export interface ProposalWorld {
  member: Tenant;
  citedId: string;
  leadDescId: string;
  proposer: TaskActor;
  outsider: TaskActor;
  steward: TaskActor;
  leadReviewer: TaskActor;
}

export async function seedProposalWorld(): Promise<ProposalWorld> {
  const now = Date.now();
  await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
  await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
  await env.DB.prepare(
    "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'ahr', 'Archivo Histórico de Rionegro', 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
  )
    .bind(AHR_TENANT_ID, DEFAULT_TEST_FEDERATION_ID, now, now)
    .run();
  const member = (await pdb().select().from(schema.tenants).where(eq(schema.tenants.id, AHR_TENANT_ID)).get())!;
  await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [
    { list: "entity_role", code: "official", position: 1 },
    { list: "place_role", code: "created", position: 1 },
  ]);
  const repo = await createTestRepository({ tenantId: AHR_TENANT_ID, code: "co-ahr" });
  const citedId = (await createTestDescription({ repositoryId: repo.id, tenantId: AHR_TENANT_ID, referenceCode: "co-ahr-con-caj001-car001-d7258", title: "Libro capitular del Cabildo de Rionegro, 1800" })).id;
  await env.DB.prepare("UPDATE descriptions SET date_start = '1800', date_end = '1800' WHERE id = ?").bind(citedId).run();
  const leadRepo = await createTestRepository();
  const leadDescId = (await createTestDescription({ repositoryId: leadRepo.id })).id;
  const user = async (name: string, tenantId: string, isAdmin = false) => (await createTestUser({ name, tenantId, isAdmin })).id;
  const proposer = await user("proposer", AHR_TENANT_ID);
  // The proposer's standing in their own workspace, as the editor's checks read it.
  await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'cataloguer', 1)").bind(AHR_TENANT_ID, proposer).run();
  // The areas they work in (`BOTH_AREAS`), on their row as a resend's batch reads them.
  await env.DB.prepare("UPDATE users SET is_records_admin = 1, is_authorities_admin = 1 WHERE id = ?").bind(proposer).run();
  // The others' standings, as their actors have them: a move's batch asks for them again.
  const standing = async (name: string, tenantId: string, held: "cataloguer" | "reviewer", isAdmin = false) => {
    const id = await user(name, tenantId, isAdmin);
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(tenantId, id, held).run();
    return id;
  };
  const outsider = await standing("outsider", AHR_TENANT_ID, "cataloguer");
  await env.DB.prepare("UPDATE users SET is_records_admin = 1, is_authorities_admin = 1 WHERE id = ?").bind(outsider).run();
  return {
    member,
    citedId,
    leadDescId,
    proposer: actor(proposer, AHR_TENANT_ID),
    outsider: actor(outsider, AHR_TENANT_ID),
    steward: actor(await standing("steward", DEFAULT_TEST_TENANT_ID, "reviewer", true), DEFAULT_TEST_TENANT_ID, { standing: "reviewer", isSteward: true, isWorkspaceAdmin: true }),
    leadReviewer: actor(await standing("lead-reviewer", DEFAULT_TEST_TENANT_ID, "reviewer"), DEFAULT_TEST_TENANT_ID, { standing: "reviewer" }),
  };
}

/** The areas a proposer works in: both, unless said otherwise. */
export const BOTH_AREAS = { records: true, authorities: true } as const;

export const memberCtx = (w: ProposalWorld, a: TaskActor | null, areas: { records: boolean; authorities: boolean } = BOTH_AREAS, tenant: Tenant = w.member) => ({
  db: pdb(),
  tenant,
  actor: a,
  areas,
  now: Date.now(),
});

export const leadCtx = (a: TaskActor) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });

export const newPerson = (citedId: string, over: Record<string, unknown> = {}) => ({
  action: "new",
  record: { type: "person", name: "José María Botero", surname: "Botero", givenName: "José María", office: "alcalde ordinario", cited: { descriptionId: citedId, nameAsWritten: "Joseph Maria Botero", role: "official" }, ...over },
});

export const newPlace = (citedId: string, over: Record<string, unknown> = {}) => ({
  action: "new",
  record: { type: "place", name: "La Ceja", placeType: "town", latitude: 6.03, longitude: -75.43, precision: "approximate", uncertaintyM: 2500, cited: { descriptionId: citedId, nameAsWritten: "La Ceja", role: "created" }, ...over },
});

// @version v0.12.0
