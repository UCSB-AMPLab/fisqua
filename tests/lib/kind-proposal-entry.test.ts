/**
 * Tests — record proposals that cite an entry
 *
 * A new record proposed from the project description editor cites the
 * entry being described (`proposal_tasks.cited_entry_id`). This suite
 * pins, against workerd's D1, with the federation of the proposal suites
 * (`../helpers/proposal-world.ts`), that:
 *
 *   - whoever may edit the entry's links files it, whatever their areas,
 *     with the entry's title and its volume's reference code kept as the
 *     citation; anyone else is refused, and an entry of another
 *     workspace is not found;
 *   - from the editor's action, the Cataloguer holding the entry's task
 *     and a volunteer holding it file one; a Cataloguer without the task
 *     is refused; a lead's filing on an entry not yet started refuses
 *     when the task is released between the check and the batch;
 *   - approved while the entry has no description, the record is linked
 *     to the entry, the link carrying the proposal's task, with "fl."
 *     dates from the entry; approved after the entry became a
 *     description, the description is linked, with its journal row, and
 *     the entry is not;
 *   - approved after the federation stopped sharing records, so that the
 *     new record would not be available in the entry's workspace (the
 *     entry still undescribed, or become a description) or in the cited
 *     description's, the approval is refused and nothing is written,
 *     without a code prefix set; and when sharing stops as the batch is
 *     about to run, for an entry, a promoted entry and a description;
 *   - approved with the entry gone, the record is made without a link and
 *     the proposal's row and the result, read back through the kind's
 *     schema, say so; a decline writes nothing;
 *   - a proposal sent back is resent by its proposer after the entry
 *     became a description; a resend refuses when the proposer's
 *     membership or standing goes, or the work system is turned off,
 *     between the check and the batch, and with the work system off;
 *   - resegmentation and volume deletion refuse to delete the entry while
 *     the proposal is open, naming it, and delete it once it is closed,
 *     the citation going to NULL; a proposal filed after a resegmentation's
 *     first batch was written refuses the rest, saying part was written;
 *   - the proposer's notice links where the proposer can go, and each
 *     link is loaded as them, through the signed-in layout's
 *     middlewares (`loadAs`): the entry's page while a proposal of
 *     theirs is open or sent back (a sent-back one after the entry
 *     became a description too), or while they are a former doer of its
 *     done description; once it is closed, their work page, never the
 *     description made from the entry; the workspace's home with the
 *     work system off; a page they open, never the entry, with their
 *     standing taken away or, on a staff grant, off the project; and
 *     their own workspace's home once the grant is revoked, and no link
 *     at all once that workspace is turned off too;
 *   - a digest tells at most ten rulings, a sweep with no room for
 *     anyone sends and marks nothing, and 7,451 pending rulings at the
 *     production budget go ten a digest, marked before each is sent,
 *     none told twice; a rejected digest leaves every row pending and
 *     the clock as it was at every budget up to its exact boundary;
 *     rulings on ten entries go in parts that fit the budget, a
 *     recipient behind them has their digest on the same tick, and each
 *     label goes once; fifty questions with 500 comments each go four a
 *     digest (`DIGEST_ROW_BOUND`); an item is never told without its
 *     later rows, whether past the items counted or changed between the
 *     read and the claim; newcomers go behind those already waiting, and
 *     overlapping sweeps erase no stamp;
 *   - a resend refuses when the proposer's access, standing, the
 *     workspace's authorities or the federation's sharing go between the
 *     check and the batch, or the federation is suspended, or the lead
 *     workspace's authorities or work system are turned off, and holds for a grant-holder while the grant
 *     does; a lead's filing refuses when the lead membership goes.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import type { TaskActor } from "../../app/lib/tasks/contract";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { seedHeadingTask } from "../helpers/waiting-tasks";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { giveTask, writeIdOf } from "../helpers/task-envelope";
import { leadCtx, memberCtx, newPerson, newPlace, pdb, seedProposalWorld, type ProposalWorld } from "../helpers/proposal-world";
import { approveTask, sendBackTask } from "../../app/lib/tasks/envelope.server";
import { canSeeOwnProposalOnEntry, fileMemberProposal, resubmitMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { saveEntries } from "../../app/lib/entries.server";
import { forceDeleteVolume, removeVolumeFromProject } from "../../app/lib/volumes.server";
import { EntryCitedError } from "../../app/lib/entry-citations.server";
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";
import { proposalKind } from "../../app/lib/tasks/kinds/proposal.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { AHR_TENANT_ID } from "../../app/lib/tenant";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import * as editor from "../../app/routes/_auth.description.$projectId.$entryId";
import { entryEditGuards } from "../../app/lib/entry-links.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { loadAs } from "../helpers/load-as";

const one = async <R>(q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<R>())!;
const n = async (q: string, ...binds: unknown[]) => (await one<{ n: number }>(q, ...binds)).n;

/** A person proposed from an entry. */
const fromEntry = (entryId: string, over: Record<string, unknown> = {}) => {
  const p = newPerson("", over) as any;
  p.record.cited = { entryId, nameAsWritten: "Joseph Maria Botero", role: "official" };
  return p;
};

/**
 * Loads a digest link's page as the person, on the proposer's workspace,
 * through the signed-in layout's middlewares (`loadAs`): 200 when the
 * page's loader answers, else the status it throws.
 */
const opensAs = (_w: ProposalWorld, userId: string, path: string, slug = "ahr") => loadAs(userId, slug, path);

describe("record proposals citing an entry", () => {
  let w: ProposalWorld;
  let projectId: string;
  let volumeId: string;
  let entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedProposalWorld();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = ?").bind(AHR_TENANT_ID).run();
    projectId = await seedProject(w.proposer.userId, AHR_TENANT_ID);
    volumeId = await seedVolume({ projectId, tenantId: AHR_TENANT_ID, referenceCode: "co-ahr-con-caj002", status: "in_progress" });
    await holdVolume(projectId, volumeId, 10, AHR_TENANT_ID);
    // The proposer is a member of the project that holds the volume.
    await seedMember(projectId, w.proposer.userId, "cataloguer");
    entryId = await seedEntry(volumeId, 0, "in_progress", AHR_TENANT_ID);
    await env.DB.prepare("UPDATE entries SET title = 'Carta del cabildo', date_start = '1795', date_end = '1802' WHERE id = ?").bind(entryId).run();
  });

  // The proposer's workspace, with the work system the project description editor is part of.
  const ahr = () => ({ ...w.member, workSystemEnabled: true });
  const may = (allowed: boolean) => ({ ...memberCtx(w, w.proposer, { records: false, authorities: false }, ahr()), entryEditGuards: async (id: string) => (allowed && id === entryId ? [] : null), mayResendOnEntry: async (id: string) => allowed && id === entryId });
  // The proposer's resend, under the rule the editor's loader shares.
  const resend = (actor: TaskActor = w.proposer) => ({
    ...memberCtx(w, actor, { records: false, authorities: false }, ahr()),
    mayResendOnEntry: (id: string) => canSeeOwnProposalOnEntry(pdb(), w.member, { id: actor.userId } as User, id, actor),
  });
  const file = async (allowed = true, proposal: unknown = fromEntry(entryId)) => fileMemberProposal(may(allowed), { proposal, note: "" });
  const filed = async (proposal?: unknown) => {
    const out = await file(true, proposal);
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const approve = async (taskId: string) => approveTask(leadCtx(w.steward), { taskId, expectedWriteId: await writeIdOf(taskId) });

  it("files from an entry for whoever may edit its links, keeping the entry's title and volume code", async () => {
    const taskId = await filed();
    expect(await one<any>("SELECT cited_description_id, cited_entry_id, payload FROM proposal_tasks WHERE task_id = ?", taskId)).toMatchObject({ cited_description_id: null, cited_entry_id: entryId });
    const payload = JSON.parse((await one<{ payload: string }>("SELECT payload FROM proposal_tasks WHERE task_id = ?", taskId)).payload);
    expect(payload.citedAs).toEqual({ referenceCode: "co-ahr-con-caj002", title: "Carta del cabildo" });
    expect(await n("SELECT COUNT(*) AS n FROM task_records WHERE task_id = ? AND record_type = 'entry' AND record_id = ? AND access = 'read'", taskId, entryId)).toBe(1);
    expect(await file(false)).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await fileMemberProposal(memberCtx(w, w.proposer, undefined, ahr()), { proposal: fromEntry(entryId), note: "" })).toMatchObject({ ok: false, reason: "not_allowed" });
    // An entry of another workspace.
    const leadProject = await seedProject(w.steward.userId);
    const leadVolume = await seedVolume({ projectId: leadProject });
    const leadEntry = await seedEntry(leadVolume, 0);
    expect(await fileMemberProposal({ ...may(true), entryEditGuards: async () => [] }, { proposal: fromEntry(leadEntry), note: "" })).toMatchObject({ ok: false, reason: "subject_not_found" });
  });

  it("approved before the entry has a description, links the entry with the proposal's task and fl. dates from the entry", async () => {
    const taskId = await filed();
    expect(await approve(taskId)).toEqual({ ok: true });
    const entity = await one<any>("SELECT id, dates_of_existence, date_start, date_end FROM entities WHERE display_name = 'José María Botero'");
    expect(entity).toMatchObject({ dates_of_existence: "fl. 1795–1802", date_start: "1795", date_end: "1802" });
    const link = await one<any>("SELECT entry_id, entity_id, role, name_as_recorded, attributes, proposal_task_id FROM entry_entities WHERE entity_id = ?", entity.id);
    expect(link).toMatchObject({ entry_id: entryId, role: "official", name_as_recorded: "Joseph Maria Botero", proposal_task_id: taskId });
    expect(JSON.parse(link.attributes)).toEqual({ office: "alcalde ordinario" });
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE entity_id = ?", entity.id)).toBe(0);
    // With the entry in place, the result carries no citedEntryGone.
    expect(JSON.parse((await one<{ result: string }>("SELECT result FROM tasks WHERE id = ?", taskId)).result)).not.toHaveProperty("citedEntryGone");
    // A place, the same way.
    const place = newPlace("") as any;
    place.record.cited = { entryId, nameAsWritten: "La Ceja", role: "created" };
    const placeTask = await filed(place);
    expect(await approve(placeTask)).toEqual({ ok: true });
    expect(await n("SELECT COUNT(*) AS n FROM entry_places WHERE entry_id = ? AND role = 'created' AND proposal_task_id = ?", entryId, placeTask)).toBe(1);
  });

  it("refuses an approval whose new record would not be available in the entry's workspace, once sharing is off", async () => {
    const taskId = await filed();
    // The federation stops sharing records between the filing and the approval: the record would be the lead workspace's own.
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 0 WHERE id = ?").bind(w.member.federationId).run();
    expect(await approve(taskId)).toMatchObject({ ok: false, reason: "not_allowed", detail: "record_not_visible" });
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'José María Botero'")).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM entry_entities")).toBe(0);
    expect(await one("SELECT state FROM tasks WHERE id = ?", taskId)).toEqual({ state: "in_review" });
  });

  it("refuses an approval whose new record would not be available in the description made from the entry, once sharing is off", async () => {
    const taskId = await filed();
    await env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(w.citedId, entryId).run();
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 0 WHERE id = ?").bind(w.member.federationId).run();
    expect(await approve(taskId)).toMatchObject({ ok: false, reason: "not_allowed", detail: "record_not_visible" });
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'José María Botero'")).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE description_id = ?", w.citedId)).toBe(0);
    expect(await one("SELECT state FROM tasks WHERE id = ?", taskId)).toEqual({ state: "in_review" });
  });

  it("refuses an approval of a proposal citing a description whose new record would not be available there, once sharing is off", async () => {
    const out = await fileMemberProposal(memberCtx(w, w.proposer, undefined, ahr()), { proposal: newPerson(w.citedId), note: "" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 0 WHERE id = ?").bind(w.member.federationId).run();
    expect(await approve(out.taskId)).toMatchObject({ ok: false, reason: "not_allowed", detail: "record_not_visible" });
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE description_id = ?", w.citedId)).toBe(0);
    expect(await one("SELECT state FROM tasks WHERE id = ?", out.taskId)).toEqual({ state: "in_review" });
  });

  // The steward's approval, with sharing turned off as the batch is about to run.
  const approveAsSharingStops = async (taskId: string) => {
    const { drizzle } = await import("drizzle-orm/d1");
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await target.prepare("UPDATE federations SET shared_authorities_enabled = 0 WHERE id = ?").bind(w.member.federationId).run();
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return approveTask({ ...leadCtx(w.steward), db: drizzle(racing) } as any, { taskId, expectedWriteId: await writeIdOf(taskId) });
  };

  it("refuses an approval planned as a shared record when sharing stops before the batch, for an entry, a promoted entry and a description", async () => {
    // Cited entry.
    const a = await filed();
    expect(await approveAsSharingStops(a)).toMatchObject({ ok: false, reason: "not_allowed", detail: "record_not_visible" });
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'José María Botero'")).toBe(0);
    expect(await one("SELECT state FROM tasks WHERE id = ?", a)).toEqual({ state: "in_review" });
    // Promoted entry.
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(w.member.federationId).run();
    await env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(w.citedId, entryId).run();
    expect(await approveAsSharingStops(a)).toMatchObject({ ok: false, reason: "not_allowed", detail: "record_not_visible" });
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE description_id = ?", w.citedId)).toBe(0);
    // Cited description.
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(w.member.federationId).run();
    const out = await fileMemberProposal(memberCtx(w, w.proposer, undefined, ahr()), { proposal: newPerson(w.citedId), note: "" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(await approveAsSharingStops(out.taskId)).toMatchObject({ ok: false, reason: "not_allowed", detail: "record_not_visible" });
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'José María Botero'")).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE description_id = ?", w.citedId)).toBe(0);
  });

  it("approved after the entry became a description, links that description, never the entry", async () => {
    const taskId = await filed();
    await env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(w.citedId, entryId).run();
    expect(await approve(taskId)).toEqual({ ok: true });
    const entity = await one<{ id: string }>("SELECT id FROM entities WHERE display_name = 'José María Botero'");
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE entity_id = ? AND description_id = ?", entity.id, w.citedId)).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM changelog WHERE record_type = 'description' AND record_id = ? AND kind = 'link'", w.citedId)).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM entry_entities WHERE entity_id = ?", entity.id)).toBe(0);
  });

  it("an approval composed before the entry became a description, and run after, links the description, with its journal row", async () => {
    const { composeEntityCreateWithLink, composePlaceCreateWithLink, CITED_ENTRY_GONE } = await import("../../app/lib/authority-create.server");
    const { isBatchGuardError } = await import("../../app/lib/batch-guard.server");
    const task = (await env.DB.prepare("SELECT id FROM tasks LIMIT 1").first<{ id: string }>()) ?? { id: await filed() };
    const journal = { userId: w.steward.userId, now: Date.now() };
    const linkTo = { entryId, tenantId: AHR_TENANT_ID, proposalTaskId: task.id };
    const person = (id: string) =>
      composeEntityCreateWithLink(pdb(), {
        values: { id, federationId: w.member.federationId, tenantId: null, entityCode: `ne-${id.slice(0, 6)}`, displayName: "Ana Ruiz", sortName: "Ruiz, Ana", entityType: "person", createdAt: journal.now, updatedAt: journal.now },
        federationId: w.member.federationId,
        cited: { entryId, role: "official", nameAsWritten: "Ana Ruiz", office: "escribana" } as any,
        citedDates: null,
        linkTo,
        journal,
      });
    const place = (id: string) =>
      composePlaceCreateWithLink(pdb(), {
        values: { id, federationId: w.member.federationId, tenantId: null, placeCode: `nl-${id.slice(0, 6)}`, label: "Honda", displayName: "Honda", placeType: "city", createdAt: journal.now, updatedAt: journal.now },
        federationId: w.member.federationId,
        cited: { entryId, role: "created", nameAsWritten: "Honda" } as any,
        citedDates: null,
        linkTo,
        journal,
      });
    const [p1, l1] = [crypto.randomUUID(), crypto.randomUUID()];
    const items = [...person(p1), ...place(l1)];
    // The description is created from the entry between the read and the batch.
    await env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(w.citedId, entryId).run();
    await pdb().batch(items as any);
    expect(await n("SELECT COUNT(*) AS n FROM entry_entities WHERE entity_id = ?", p1)).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM entry_places WHERE place_id = ?", l1)).toBe(0);
    expect(await one("SELECT description_id AS d, role, name_as_recorded AS name FROM description_entities WHERE entity_id = ?", p1)).toEqual({ d: w.citedId, role: "official", name: "Ana Ruiz" });
    expect(await n("SELECT COUNT(*) AS n FROM description_places WHERE place_id = ? AND description_id = ?", l1, w.citedId)).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM changelog WHERE record_type = 'description' AND record_id = ? AND kind = 'link'", w.citedId)).toBe(2);
    // Composed and run while the entry has none: the entry link, with the proposal's task, and no journal row.
    await env.DB.prepare("UPDATE entries SET promoted_description_id = NULL, description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    const p2 = crypto.randomUUID();
    await pdb().batch(person(p2) as any);
    expect(await one("SELECT proposal_task_id AS t FROM entry_entities WHERE entity_id = ?", p2)).toEqual({ t: task.id });
    expect(await n("SELECT COUNT(*) AS n FROM description_entities WHERE entity_id = ?", p2)).toBe(0);
    // The entry deleted between the read and the batch: nothing is written.
    const p3 = crypto.randomUUID();
    const late = person(p3);
    await env.DB.prepare("DELETE FROM entry_entities WHERE entry_id = ?").bind(entryId).run();
    await env.DB.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run();
    const err = await pdb().batch(late as any).catch((e) => e);
    expect(isBatchGuardError(err, CITED_ENTRY_GONE)).toBe(true);
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE id = ?", p3)).toBe(0);
  });

  it("approved with the entry gone, makes the record without a link and says so; a decline writes nothing", async () => {
    const declined = await filed(fromEntry(entryId, { name: "Otro nombre" }));
    expect(await approveTask(leadCtx(w.steward), { taskId: declined, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(declined) })).toEqual({ ok: true });
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'Otro nombre'")).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM entry_entities")).toBe(0);

    const taskId = await filed();
    await env.DB.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run();
    expect(await approve(taskId)).toEqual({ ok: true });
    expect(await n("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'José María Botero'")).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM entry_entities")).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM description_entities")).toBe(0);
    expect(JSON.parse((await one<{ payload: string }>("SELECT payload FROM proposal_tasks WHERE task_id = ?", taskId)).payload)).toMatchObject({ citedEntryGone: true });
    // The completed task's result says so too.
    expect(JSON.parse((await one<{ result: string }>("SELECT result FROM tasks WHERE id = ?", taskId)).result)).toMatchObject({ citedEntryGone: true });
    // The kind's result schema keeps it when the stored result is read back.
    const parsed = proposalKind.result!.safeParse(JSON.parse((await one<{ result: string }>("SELECT result FROM tasks WHERE id = ?", taskId)).result));
    expect(parsed.success && (parsed.data as { citedEntryGone?: boolean }).citedEntryGone).toBe(true);
  });

  it("a proposal sent back is resent by its proposer after the entry became a description", async () => {
    const taskId = await filed();
    expect(await sendBackTask(leadCtx(w.steward), { taskId, note: "Which office?", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    await env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(w.citedId, entryId).run();
    expect(await resubmitMemberProposal(resend(), { taskId, proposal: fromEntry(entryId, { office: "alcalde" }), note: "", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    // Another entry cannot be cited instead.
    const other = await seedEntry(volumeId, 1, "in_progress", AHR_TENANT_ID);
    expect(await sendBackTask(leadCtx(w.steward), { taskId, note: "Again", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    // The proposer has no proposal citing that entry, so they may not open it for one.
    expect(await resubmitMemberProposal(resend(), { taskId, proposal: fromEntry(other), note: "", expectedWriteId: await writeIdOf(taskId) })).toMatchObject({ ok: false, reason: "not_allowed" });
  });

  it("only a proposer who may still open the entry resends", async () => {
    const taskId = await filed();
    expect(await sendBackTask(leadCtx(w.steward), { taskId, note: "Which office?", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    // Someone else cannot open the entry for it.
    expect(await canSeeOwnProposalOnEntry(pdb(), w.member, { id: w.outsider.userId } as User, entryId, w.outsider)).toBe(false);
    // Taken off every project that holds the volume, the proposer no longer resends.
    const members = await env.DB.prepare("SELECT id FROM project_members WHERE user_id = ? AND project_id = ?").bind(w.proposer.userId, projectId).all<{ id: string }>();
    await env.DB.prepare("DELETE FROM project_members WHERE user_id = ? AND project_id = ?").bind(w.proposer.userId, projectId).run();
    expect(members.results.length).toBeGreaterThan(0);
    expect(await resubmitMemberProposal(resend(), { taskId, proposal: fromEntry(entryId, { office: "alcalde" }), note: "", expectedWriteId: await writeIdOf(taskId) })).toMatchObject({ ok: false, reason: "not_allowed" });
    // Without a standing in the workspace, neither.
    await seedMember(projectId, w.proposer.userId, "cataloguer");
    expect(await canSeeOwnProposalOnEntry(pdb(), w.member, { id: w.proposer.userId } as User, entryId, { ...w.proposer, noStanding: true })).toBe(false);
    expect(await canSeeOwnProposalOnEntry(pdb(), w.member, { id: w.proposer.userId } as User, entryId, w.proposer)).toBe(true);
  });

  it("a resend refuses once the proposer's access goes between the check and the batch, or with the work system off", async () => {
    const taskId = await filed();
    expect(await sendBackTask(leadCtx(w.steward), { taskId, note: "Which office?", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const again = async (over: Record<string, unknown>) =>
      resubmitMemberProposal({ ...resend(), ...over } as any, { taskId, proposal: fromEntry(entryId, { office: "alcalde" }), note: "", expectedWriteId: await writeIdOf(taskId) });
    // Taken off the last project that holds the volume after the check.
    const leave = async () => {
      await env.DB.prepare("DELETE FROM project_members WHERE user_id = ? AND project_id = ?").bind(w.proposer.userId, projectId).run();
    };
    expect(await again({ afterRead: leave })).toMatchObject({ ok: false, reason: "access_changed" });
    expect(await one("SELECT state FROM tasks WHERE id = ?", taskId)).toEqual({ state: "sent_back" });
    await seedMember(projectId, w.proposer.userId, "cataloguer");
    // Standing taken away after the check.
    const unstand = async () => {
      await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, NULL, 1) ON CONFLICT (tenant_id, user_id) DO UPDATE SET standing = NULL").bind(AHR_TENANT_ID, w.proposer.userId).run();
    };
    expect(await again({ afterRead: unstand })).toMatchObject({ ok: false, reason: "access_changed" });
    await env.DB.prepare("UPDATE workspace_standings SET standing = 'cataloguer' WHERE tenant_id = ? AND user_id = ?").bind(AHR_TENANT_ID, w.proposer.userId).run();
    // The stored standing removed: a person at home with no row has no standing in effect.
    const unset = async () => {
      await env.DB.prepare("DELETE FROM workspace_standings WHERE tenant_id = ? AND user_id = ?").bind(AHR_TENANT_ID, w.proposer.userId).run();
    };
    expect(await again({ afterRead: unset })).toMatchObject({ ok: false, reason: "access_changed" });
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'cataloguer', 1)").bind(AHR_TENANT_ID, w.proposer.userId).run();
    // After the check: authorities turned off in the proposer's workspace, or the federation's sharing stopped;
    for (const [off, on] of [
      ["UPDATE tenants SET authorities_enabled = 0 WHERE id = ?", "UPDATE tenants SET authorities_enabled = 1 WHERE id = ?"],
      ["UPDATE federations SET shared_authorities_enabled = 0 WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)", "UPDATE federations SET shared_authorities_enabled = 1 WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)"],
      // The federation suspended (a home member's workspace being suspended does not yet close it, as at sign-in); the lead workspace's authorities or work system turned off.
      ["UPDATE federations SET status = 'suspended' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)", "UPDATE federations SET status = 'active' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)"],
      ["UPDATE tenants SET authorities_enabled = 0 WHERE id = (SELECT lead_tenant_id FROM federations WHERE id = (SELECT federation_id FROM tenants WHERE id = ?))", "UPDATE tenants SET authorities_enabled = 1 WHERE id = (SELECT lead_tenant_id FROM federations WHERE id = (SELECT federation_id FROM tenants WHERE id = ?))"],
      ["UPDATE tenants SET crowdsourcing_enabled = 0, volunteers_enabled = 0 WHERE id = (SELECT lead_tenant_id FROM federations WHERE id = (SELECT federation_id FROM tenants WHERE id = ?))", "UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = (SELECT lead_tenant_id FROM federations WHERE id = (SELECT federation_id FROM tenants WHERE id = ?))"],
    ]) {
      expect(await again({ afterRead: async () => void (await env.DB.prepare(off).bind(AHR_TENANT_ID).run()) }), off).toMatchObject({ ok: false, reason: "kind_unavailable" });
      await env.DB.prepare(on).bind(AHR_TENANT_ID).run();
    }
    // The entry's workspace with the work system off.
    expect(await again({ tenant: { ...resend().tenant, workSystemEnabled: false } })).toMatchObject({ ok: false, reason: "kind_unavailable" });
    const workOff = async () => {
      await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 0, volunteers_enabled = 0 WHERE id = ?").bind(AHR_TENANT_ID).run();
    };
    expect(await again({ afterRead: workOff })).toMatchObject({ ok: false, reason: "kind_unavailable" });
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = ?").bind(AHR_TENANT_ID).run();
    expect(await one("SELECT state FROM tasks WHERE id = ?", taskId)).toEqual({ state: "sent_back" });
    expect(await again({})).toEqual({ ok: true });
  });

  it("a resend by a person reaching the workspace through a federation membership holds while the membership does", async () => {
    // A person of the lead workspace, a member of the federation, with no standing row here: the federation's default.
    const holder = (await createTestUser({ name: "holder", tenantId: T })).id;
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)").bind(crypto.randomUUID(), holder, w.member.federationId).run();
    await seedMember(projectId, holder, "cataloguer");
    const actor = { ...w.proposer, userId: holder };
    const out = await fileMemberProposal({ ...memberCtx(w, actor, undefined, ahr()), entryEditGuards: async () => [] }, { proposal: fromEntry(entryId), note: "" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(await sendBackTask(leadCtx(w.steward), { taskId: out.taskId, note: "Which office?", expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: true });
    const again = async (afterRead?: () => Promise<void>) =>
      resubmitMemberProposal({ ...resend(actor), afterRead } as any, { taskId: out.taskId, proposal: fromEntry(entryId, { office: "alcalde" }), note: "", expectedWriteId: await writeIdOf(out.taskId) });
    // The membership removed after the check: no access, and no default standing.
    const leave = async () => {
      await env.DB.prepare("DELETE FROM federation_memberships WHERE user_id = ?").bind(holder).run();
    };
    expect(await again(leave)).toMatchObject({ ok: false, reason: "access_changed" });
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)").bind(crypto.randomUUID(), holder, w.member.federationId).run();
    expect(await again()).toEqual({ ok: true });
  });

  it("resegmentation and volume deletion keep an entry an open proposal cites, and let it go once closed", async () => {
    const taskId = await filed();
    const db = pdb();
    await expect(saveEntries(db, volumeId, [])).rejects.toBeInstanceOf(EntryCitedError);
    await expect(saveEntries(db, volumeId, [])).rejects.toMatchObject({ names: ["José María Botero"] });
    await expect(forceDeleteVolume(db, volumeId, AHR_TENANT_ID)).rejects.toBeInstanceOf(EntryCitedError);
    await env.DB.prepare("UPDATE volumes SET status = 'unstarted' WHERE id = ?").bind(volumeId).run();
    await env.DB.prepare("UPDATE entries SET description_status = 'unassigned' WHERE id = ?").bind(entryId).run();
    expect(await removeVolumeFromProject(db, { tenantId: AHR_TENANT_ID, projectId, volumeId })).toEqual({ ok: false, reason: "entry_cited", names: ["José María Botero"] });
    expect(await n("SELECT COUNT(*) AS n FROM entries WHERE id = ?", entryId)).toBe(1);
    // Closed: the entry goes, and the citation with it.
    expect(await approveTask(leadCtx(w.steward), { taskId, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    await saveEntries(db, volumeId, []);
    expect(await n("SELECT COUNT(*) AS n FROM entries WHERE id = ?", entryId)).toBe(0);
    expect((await one<{ c: string | null }>("SELECT cited_entry_id AS c FROM proposal_tasks WHERE task_id = ?", taskId)).c).toBeNull();
  });

  it("a proposal filed after the first check keeps the whole volume, its flags and activity included, and a resegmentation unwritten", async () => {
    // The proposal is filed as the first batch is sent, after the checks before it.
    const filedIds: string[] = [];
    const citingAtBatch = (): D1Database => {
      let armed = true;
      return new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (armed) {
                armed = false;
                filedIds.push(await filed());
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    const flagger = (await createTestUser()).id;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO resegmentation_flags (id, tenant_id, volume_id, reported_by, entry_id, problem_type, affected_entry_ids, description, created_at) VALUES (?, ?, ?, ?, ?, 'other', '[]', 'x', 1)").bind(crypto.randomUUID(), AHR_TENANT_ID, volumeId, flagger, entryId),
      env.DB.prepare("INSERT INTO activity_log (id, tenant_id, user_id, volume_id, event, created_at) VALUES (?, ?, ?, ?, 'volume_opened', 1)").bind(crypto.randomUUID(), AHR_TENANT_ID, flagger, volumeId),
    ]);
    const { drizzle } = await import("drizzle-orm/d1");
    await expect(forceDeleteVolume(drizzle(citingAtBatch()), volumeId, AHR_TENANT_ID)).rejects.toSatisfy((e: unknown) => String(e).includes("entry_cited"));
    expect(filedIds).toHaveLength(1);
    expect(await n("SELECT COUNT(*) AS n FROM resegmentation_flags WHERE volume_id = ?", volumeId)).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM activity_log WHERE volume_id = ?", volumeId)).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM entries WHERE id = ?", entryId)).toBe(1);
    // A resegmentation deleting many entries: the first batch is refused, so nothing is written, and the refusal says so.
    // That proposal declined, the next one is filed as the resegmentation's first batch is sent.
    expect(await approveTask(leadCtx(w.steward), { taskId: filedIds[0], editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(filedIds[0]) })).toEqual({ ok: true });
    await env.DB.prepare("DELETE FROM resegmentation_flags WHERE volume_id = ?").bind(volumeId).run();
    for (let i = 1; i <= 120; i += 1) await seedEntry(volumeId, i, "unassigned", AHR_TENANT_ID);
    const before = await n("SELECT COUNT(*) AS n FROM entries WHERE volume_id = ?", volumeId);
    const err = await saveEntries(drizzle(citingAtBatch()), volumeId, [
      { ...(await env.DB.prepare("SELECT * FROM entries WHERE volume_id = ? AND position = 120").bind(volumeId).first<any>()), id: crypto.randomUUID(), volumeId, position: 0, startPage: 1, startY: 0, endPage: null, endY: null, parentId: null, type: "item" } as any,
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(EntryCitedError);
    expect(err).toMatchObject({ names: ["José María Botero"] });
    expect(await n("SELECT COUNT(*) AS n FROM entries WHERE volume_id = ?", volumeId)).toBe(before);
  });

  it("the proposer's notice links where they can go: the entry, its description, or their work page", async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    const email = (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", w.proposer.userId)).email;
    const sent: Array<{ to: string; html: string }> = [];
    let clock = 1_800_000_000_000;
    const sweep = async () => {
      clock += 100_000_000;
      await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
      sent.length = 0;
      expect(await runNotificationSweep(pdb(), { now: clock, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to, _s, html) => void sent.push({ to, html }), kinds: TASK_KINDS })).toMatchObject({ failed: 0 });
      const href = /href="https:\/\/ahr\.fisqua\.test(\/(?:projects|admin\/descriptions|mi-trabajo)[^"]*)"/.exec(sent.find((m) => m.to === email)!.html);
      return href![1];
    };
    const records = async (on: boolean) => env.DB.prepare("UPDATE users SET is_records_admin = ? WHERE id = ?").bind(on ? 1 : 0, w.proposer.userId).run();
    const decline = async (taskId: string) =>
      expect(await approveTask(leadCtx(w.steward), { taskId, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });

    // Sent back: the proposer corrects it on the entry, which they may open for it.
    const a = await filed(fromEntry(entryId, { name: "Uno" }));
    expect(await sendBackTask(leadCtx(w.steward), { taskId: a, note: "Which office?", expectedWriteId: await writeIdOf(a) })).toEqual({ ok: true });
    let path = await sweep();
    expect(path).toBe(`/projects/${projectId}/describe/${entryId}`);
    expect(await opensAs(w, w.proposer.userId, path)).toBe(200);

    // Sent back after the entry became a description, to a proposer with records access: still the entry.
    await env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(w.citedId, entryId).run();
    await records(true);
    expect(await resubmitMemberProposal(resend(), { taskId: a, proposal: fromEntry(entryId, { name: "Uno" }), note: "", expectedWriteId: await writeIdOf(a) })).toEqual({ ok: true });
    expect(await sendBackTask(leadCtx(w.steward), { taskId: a, note: "Again", expectedWriteId: await writeIdOf(a) })).toEqual({ ok: true });
    path = await sweep();
    expect(path).toBe(`/projects/${projectId}/describe/${entryId}`);
    expect(await opensAs(w, w.proposer.userId, path)).toBe(200);

    // Declined once closed: the entry is no longer theirs to open, and a
    // proposal citing an entry never links to the description made from
    // it, even with records access: their work page.
    expect(await resubmitMemberProposal(resend(), { taskId: a, proposal: fromEntry(entryId, { name: "Uno" }), note: "", expectedWriteId: await writeIdOf(a) })).toEqual({ ok: true });
    await decline(a);
    path = await sweep();
    expect(path).toBe("/mi-trabajo");
    expect(await opensAs(w, w.proposer.userId, path)).toBe(200);

    // Without records access, their work page.
    await records(false);
    const b = await filed(fromEntry(entryId, { name: "Dos" }));
    await decline(b);
    path = await sweep();
    expect(path).toBe("/mi-trabajo");
    expect(await opensAs(w, w.proposer.userId, path)).toBe(200);
    // The entry the notice no longer names is closed to them.
    expect(await opensAs(w, w.proposer.userId, `/projects/${projectId}/describe/${entryId}`)).not.toBe(200);
  });

  it("tells at most ten rulings a digest, decides each link once per page, and leaves recipients past the query budget pending", async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    const ids: string[] = [];
    for (let i = 0; i < 25; i += 1) ids.push(await filed(fromEntry(entryId, { name: `Persona ${i}` })));
    for (const id of ids) expect(await approveTask(leadCtx(w.steward), { taskId: id, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(id) })).toEqual({ ok: true });
    // A second recipient with a ruling of their own pending.
    const second = await createTestUser();
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(second.id).run();
    await env.DB.prepare(
      "INSERT INTO notification_outbox (id, user_id, kind, decision_id, task_id, actor_user_id, created_at, sent_at, detail) SELECT ?, ?, kind, NULL, task_id, actor_user_id, created_at + 1, NULL, detail FROM notification_outbox WHERE task_id = ? AND kind = 'proposal_ruled'",
    )
      .bind(crypto.randomUUID(), second.id, ids[0])
      .run();
    // Only these two recipients have mail waiting (the stewards' notices of the filings go).
    await env.DB.prepare("DELETE FROM notification_outbox WHERE user_id NOT IN (?, ?)").bind(w.proposer.userId, second.id).run();
    let queries = 0;
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => ((queries += 1), target.prepare(q));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { drizzle } = await import("drizzle-orm/d1");
    const sent: string[] = [];
    let clock = 1_800_000_000_000;
    const sweep = (queryBudget?: number) =>
      runNotificationSweep(drizzle(counted), { now: (clock += 1), hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to) => void sent.push(to), kinds: TASK_KINDS, queryBudget });
    const pendingFor = (id: string) => n("SELECT COUNT(*) AS n FROM notification_outbox WHERE user_id = ? AND sent_at IS NULL", id);
    const due = () => env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id IN (?, ?)").bind(w.proposer.userId, second.id).run();

    // A budget too small for anyone: nothing is sent or marked.
    expect(await sweep(10)).toMatchObject({ due: 2, sent: 0, failed: 0, deferred: 2 });
    expect(queries).toBeLessThanOrEqual(10);
    expect(sent).toEqual([]);
    expect(await pendingFor(w.proposer.userId)).toBe(25);
    expect(await pendingFor(second.id)).toBe(1);

    // Ten rulings go, and their one entry's link is decided once.
    queries = 0;
    expect(await sweep()).toMatchObject({ due: 2, sent: 2, failed: 0 });
    expect(queries).toBeLessThan(80);
    expect(await pendingFor(w.proposer.userId)).toBe(15);
    expect(await pendingFor(second.id)).toBe(0);
    // The rest go ten at a time, each once.
    await due();
    expect(await sweep()).toMatchObject({ sent: 1 });
    expect(await pendingFor(w.proposer.userId)).toBe(5);
    await due();
    expect(await sweep()).toMatchObject({ sent: 1 });
    expect(await pendingFor(w.proposer.userId)).toBe(0);
    await due();
    sent.length = 0;
    expect(await sweep()).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toEqual([]);
  });

  it("7,451 pending rulings at the production budget: one digest of ten goes, its rows marked before it is sent, and no ruling is told twice", async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    const taskId = await filed();
    expect(await approveTask(leadCtx(w.steward), { taskId, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    await env.DB.prepare("DELETE FROM notification_outbox WHERE user_id <> ?").bind(w.proposer.userId).run();
    // 7,450 more distinct rulings of the same proposal, as many outbox rows.
    await env.DB.prepare(
      `INSERT INTO notification_outbox (id, user_id, kind, decision_id, task_id, actor_user_id, created_at, sent_at, detail)
       WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 7450)
       SELECT 'r-' || i, o.user_id, o.kind, NULL, o.task_id, o.actor_user_id, o.created_at + i, NULL, o.detail
       FROM c, (SELECT * FROM notification_outbox WHERE user_id = ? AND kind = 'proposal_ruled' LIMIT 1) o`,
    )
      .bind(w.proposer.userId)
      .run();
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE user_id = ? AND sent_at IS NULL AND kind = 'proposal_ruled'", w.proposer.userId)).toBe(7451);
    await env.DB.prepare("DELETE FROM notification_outbox WHERE user_id = ? AND kind <> 'proposal_ruled'").bind(w.proposer.userId).run();
    const told: number[] = [];
    let clock = 1_800_000_000_000;
    const sweep = async () => {
      clock += 1;
      let markedWhenSent = -1;
      const out = await runNotificationSweep(pdb(), {
        now: clock,
        hostSuffix: ".fisqua.test",
        appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" },
        sendEmail: async () => {
          markedWhenSent = await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at = ?", clock);
        },
        kinds: TASK_KINDS,
      });
      told.push(markedWhenSent);
      return out;
    };
    expect(await sweep()).toMatchObject({ due: 1, sent: 1, failed: 0 });
    // The ten rows were marked when the provider was asked.
    expect(told).toEqual([10]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL")).toBe(7441);
    // Not due again: nothing goes.
    expect(await sweep()).toMatchObject({ due: 0, sent: 0 });
    // Due again: the next ten, never the first ten again.
    await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    expect(await sweep()).toMatchObject({ due: 1, sent: 1 });
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NOT NULL")).toBe(20);
    expect(await n("SELECT COUNT(DISTINCT sent_at) AS n FROM notification_outbox WHERE sent_at IS NOT NULL")).toBe(2);
  });

  /** Ten rulings on ten entries of the volume, named Persona 0 to Persona 9, and only the proposer's rows pending. */
  const tenRulings = async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    const fileOn = async (eid: string, name: string) => {
      const out = await fileMemberProposal({ ...memberCtx(w, w.proposer, { records: false, authorities: false }, ahr()), entryEditGuards: async () => [], mayResendOnEntry: async () => true }, { proposal: fromEntry(eid, { name }), note: "" });
      if (!out.ok) throw new Error(JSON.stringify(out));
      return out.taskId;
    };
    for (let i = 0; i < 10; i += 1) {
      const eid = await seedEntry(volumeId, i + 1, "in_progress", AHR_TENANT_ID);
      const taskId = await fileOn(eid, `Persona ${i}`);
      expect(await approveTask(leadCtx(w.steward), { taskId, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    }
    await env.DB.prepare("DELETE FROM notification_outbox WHERE user_id <> ?").bind(w.proposer.userId).run();
  };
  const labelsIn = (html: string) => [...html.matchAll(/Persona (\d)/g)].map((m) => Number(m[1]));
  const config = { hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, kinds: TASK_KINDS };

  it("a rejected digest leaves every row pending and the clock as it was, whatever the budget, up to its exact boundary", async () => {
    await tenRulings();
    const { DigestRejected } = await import("../../app/lib/notification-sweep.server");
    const reject = async () => {
      throw new DigestRejected("rejected");
    };
    // What a full rejected run costs.
    let queries = 0;
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => ((queries += 1), target.prepare(q));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { drizzle } = await import("drizzle-orm/d1");
    expect(await runNotificationSweep(drizzle(counted), { ...config, now: 1_800_000_000_000, sendEmail: reject })).toMatchObject({ sent: 0, failed: 1 });
    const full = queries;
    for (let budget = full + 2; budget >= full - 30; budget -= 1) {
      const out = await runNotificationSweep(pdb(), { ...config, now: 1_800_000_000_000 + budget, sendEmail: reject, queryBudget: budget });
      expect(out.sent, `budget ${budget}`).toBe(0);
      expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NOT NULL"), `budget ${budget}`).toBe(0);
      expect(await one("SELECT last_digest_at AS v FROM users WHERE id = ?", w.proposer.userId), `budget ${budget}`).toEqual({ v: null });
    }
    // At one less, a smaller digest is built and claimed: when the provider is asked, its rows are marked and the clock has moved.
    const smaller: number[][] = [];
    const claimed: Array<{ marked: number; labels: number[]; clock: unknown }> = [];
    const out = await runNotificationSweep(pdb(), {
      ...config,
      now: 1_850_000_000_000,
      queryBudget: full - 1,
      sendEmail: async (_to, _s, html) => {
        smaller.push(labelsIn(html));
        // The rows marked are the rows of the rulings told: the labels their notices kept are the digest's.
        const marked = (await env.DB.prepare("SELECT detail FROM notification_outbox WHERE sent_at = ?").bind(1_850_000_000_000).all<{ detail: string }>()).results;
        claimed.push({
          marked: marked.length,
          labels: marked.flatMap((r) => labelsIn(r.detail)).sort((a, b) => a - b),
          clock: (await one<{ v: number | null }>("SELECT last_digest_at AS v FROM users WHERE id = ?", w.proposer.userId)).v,
        });
        throw new DigestRejected("rejected");
      },
    });
    expect(out).toMatchObject({ sent: 0, failed: 1 });
    expect(smaller).toHaveLength(1);
    expect(smaller[0].length).toBeGreaterThan(0);
    expect(smaller[0].length).toBeLessThan(10);
    expect(claimed).toEqual([{ marked: smaller[0].length, labels: [...smaller[0]].sort((a, b) => a - b), clock: 1_850_000_000_000 }]);
    // The refusal puts both back: all ten rows pending, the clock as it was.
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL")).toBe(10);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NOT NULL")).toBe(0);
    expect(await one("SELECT last_digest_at AS v FROM users WHERE id = ?", w.proposer.userId)).toEqual({ v: null });
    // At the exact boundary the provider is asked.
    let asked = 0;
    await runNotificationSweep(pdb(), { ...config, now: 1_900_000_000_000, sendEmail: async () => void (asked += 1), queryBudget: full });
    expect(asked).toBe(1);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL")).toBe(0);
  });

  it("builds each digest to fit what is left: rulings on ten entries go in parts, a recipient behind them is not held, and every label goes once", async () => {
    await tenRulings();
    // A second recipient, with one question pending, who has waited less long.
    const second = await createTestUser({ tenantId: AHR_TENANT_ID });
    await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = 'hourly', last_digest_at = 2 WHERE id = ?").bind(second.id).run();
    await seedHeadingTask({ id: "d-q", name: "Pregunta", tenantId: AHR_TENANT_ID, assigneeId: second.id });
    await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at) VALUES ('o-q', ?, 'task_assigned', 'd-q', 1)").bind(second.id).run();
    const proposerEmail = (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", w.proposer.userId)).email;
    const delivered: number[][] = [];
    let secondTold = false;
    let clock = 2_000_000_000_000;
    const BUDGET = 90;
    for (let tick = 0; tick < 10 && delivered.flat().length < 10; tick += 1) {
      clock += 100_000_000;
      await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
      await runNotificationSweep(pdb(), {
        ...config,
        now: clock,
        queryBudget: BUDGET,
        sendEmail: async (to, _s, html) => {
          if (to === proposerEmail) delivered.push(labelsIn(html));
          else if (html.includes("Pregunta")) secondTold = true;
        },
      });
      // The recipient behind the rulings has their digest on the first tick.
      if (tick === 0) expect(secondTold).toBe(true);
    }
    // The rulings went in more than one digest, none empty, each label once.
    expect(delivered.length).toBeGreaterThan(1);
    expect(delivered.every((d) => d.length > 0)).toBe(true);
    expect(delivered.flat().sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL")).toBe(0);
  });

  it("a digest takes at most its bound of rows: fifty questions with 500 comments each go four questions at a time, under the budget", async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    for (let i = 0; i < 50; i += 1) await seedHeadingTask({ id: `q-${i}`, name: `Pregunta ${i}`, tenantId: AHR_TENANT_ID, assigneeId: w.proposer.userId });
    await env.DB.prepare(
      `INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at)
       WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 24999)
       SELECT 'c-' || i, ?, 'task_comment', 'q-' || (i / 500), 1 + i FROM c`,
    )
      .bind(w.proposer.userId)
      .run();
    let queries = 0;
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => ((queries += 1), target.prepare(q));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { drizzle } = await import("drizzle-orm/d1");
    const told: string[][] = [];
    let clock = 2_100_000_000_000;
    for (let tick = 0; tick < 2; tick += 1) {
      clock += 100_000_000;
      queries = 0;
      await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
      expect(await runNotificationSweep(drizzle(counted), { ...config, now: clock, sendEmail: async (_to, _s, html) => void told.push([...html.matchAll(/Pregunta (\d+)/g)].map((m) => m[1])) })).toMatchObject({ sent: 1, failed: 0 });
      expect(queries).toBeLessThan(40);
    }
    expect(told).toEqual([["0", "1", "2", "3"], ["4", "5", "6", "7"]]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NOT NULL")).toBe(4_000);
  });

  /** A database that counts the statements prepared through it. */
  const countedDb = async () => {
    const counter = { queries: 0 };
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => ((counter.queries += 1), target.prepare(q));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { drizzle } = await import("drizzle-orm/d1");
    return { db: drizzle(counted), counter };
  };
  /** A question in the member workspace, and one pending row of it for `userId`. */
  const questionFor = async (id: string, userId: string) => {
    await seedHeadingTask({ id, name: `Pregunta ${id}`, tenantId: AHR_TENANT_ID, assigneeId: userId });
    await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at) VALUES (?, ?, 'task_assigned', ?, 1)").bind(`o-${id}`, userId, id).run();
  };

  it("a recipient whose digest the provider refuses goes behind the next: on repeated ticks, clocks untouched, the recipient behind them is sent theirs", async () => {
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    const first = w.proposer.userId;
    const second = (await createTestUser({ tenantId: AHR_TENANT_ID })).id;
    await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = 'hourly', last_digest_at = 1, digest_attempted_at = NULL WHERE id = ?").bind(first).run();
    await questionFor("q-first", first);
    await questionFor("q-second", second);
    const firstEmail = (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", first)).email;
    const { DigestRejected } = await import("../../app/lib/notification-sweep.server");
    // What the first recipient's refused digest costs on its own.
    await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = 'hourly', last_digest_at = ? WHERE id = ?").bind(2_200_000_000_000, second).run();
    const { db: counted, counter } = await countedDb();
    const refuse = async (to: string) => {
      if (to === firstEmail) throw new DigestRejected("rejected");
      delivered.push(to);
    };
    const delivered: string[] = [];
    expect(await runNotificationSweep(counted, { ...config, now: 2_200_000_000_001, sendEmail: refuse })).toMatchObject({ due: 1, sent: 0, failed: 1 });
    const full = counter.queries;
    // Both due, neither started on; the first has waited longest. The budget leaves too little for a second recipient once the first is done.
    await env.DB.prepare("UPDATE users SET last_digest_at = 2, digest_attempted_at = NULL WHERE id = ?").bind(second).run();
    await env.DB.prepare("UPDATE users SET digest_attempted_at = NULL WHERE id = ?").bind(first).run();
    const secondEmail = (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", second)).email;
    let clock = 2_300_000_000_000;
    expect(await runNotificationSweep(pdb(), { ...config, now: (clock += 1), sendEmail: refuse, queryBudget: full + 29 })).toMatchObject({ due: 2, sent: 0, failed: 1, deferred: 1 });
    expect(delivered).toEqual([]);
    // The next tick starts with the recipient behind.
    expect(await runNotificationSweep(pdb(), { ...config, now: (clock += 1), sendEmail: refuse, queryBudget: full + 29 })).toMatchObject({ due: 2, sent: 1 });
    expect(delivered).toEqual([secondEmail]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE user_id = ? AND sent_at IS NULL", second)).toBe(0);
    // The refused digest is still pending, and its clock as it was.
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE user_id = ? AND sent_at IS NULL", first)).toBe(1);
    expect(await one("SELECT last_digest_at AS v FROM users WHERE id = ?", first)).toEqual({ v: 1 });
  });

  it("three recipients refused every tick, two started a tick: each comes first in turn", async () => {
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    const people = [w.proposer.userId, (await createTestUser({ tenantId: AHR_TENANT_ID })).id, (await createTestUser({ tenantId: AHR_TENANT_ID })).id];
    for (const [i, id] of people.entries()) {
      await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = 'hourly', last_digest_at = ?, digest_attempted_at = NULL WHERE id = ?").bind(i + 1, id).run();
      await questionFor(`q-three-${i}`, id);
    }
    const emails = await Promise.all(people.map(async (id) => (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", id)).email));
    const { DigestRejected } = await import("../../app/lib/notification-sweep.server");
    let asked: string[] = [];
    const refuse = async (to: string) => {
      asked.push(to);
      throw new DigestRejected("rejected");
    };
    // What one refused digest costs on its own, with the others not due.
    await env.DB.prepare("UPDATE users SET last_digest_at = ? WHERE id IN (?, ?)").bind(2_800_000_000_000, people[1], people[2]).run();
    const { db: counted, counter } = await countedDb();
    await runNotificationSweep(counted, { ...config, now: 2_800_000_000_001, sendEmail: refuse });
    const single = counter.queries;
    for (const [i, id] of people.entries()) await env.DB.prepare("UPDATE users SET last_digest_at = ?, digest_attempted_at = NULL WHERE id = ?").bind(i + 1, id).run();
    // Room for two refused digests a tick, never a third.
    const budget = 2 * single + 28;
    const firsts: string[] = [];
    let clock = 2_900_000_000_000;
    for (let tick = 0; tick < 6; tick += 1) {
      asked = [];
      expect(await runNotificationSweep(pdb(), { ...config, now: (clock += 1_000_000), sendEmail: refuse, queryBudget: budget }), `tick ${tick}`).toMatchObject({ due: 3, sent: 0, failed: 2, deferred: 1 });
      firsts.push(asked[0]);
    }
    expect(firsts).toEqual([emails[0], emails[1], emails[2], emails[0], emails[1], emails[2]]);
  });

  it("an item whose rows fit is taken whole past a full read: a task sent back by one person, 1,999 comments, then sent back by another, names the last once", async () => {
    // Told to someone of the task's own workspace, since a proposer of another gets a ruling instead.
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL, digest_attempted_at = NULL WHERE id = ?").bind(w.steward.userId).run();
    const taskId = await filed();
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    const first = await createTestUser({ name: "Ana Primera" });
    const last = await createTestUser({ name: "Bea Segunda" });
    await seedHeadingTask({ id: "q-between", name: "Pregunta", tenantId: AHR_TENANT_ID, assigneeId: w.steward.userId });
    await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at) VALUES ('s-first', ?, 'task_sent_back', ?, ?, 1)").bind(w.steward.userId, taskId, first.id).run();
    await env.DB.prepare(
      `INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at)
       WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 1998)
       SELECT printf('c-%05d', i), ?, 'task_comment', 'q-between', 2 + i FROM c`,
    )
      .bind(w.steward.userId)
      .run();
    await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at) VALUES ('s-last', ?, 'task_sent_back', ?, ?, 2001)").bind(w.steward.userId, taskId, last.id).run();
    const told: string[] = [];
    const now = 3_000_000_000_000;
    expect(await runNotificationSweep(pdb(), { ...config, now, sendEmail: async (_to, _s, html) => void told.push(html) })).toMatchObject({ sent: 1, failed: 0 });
    expect(told).toHaveLength(1);
    expect(told[0].match(/Bea Segunda/g)).toHaveLength(1);
    expect(told[0]).not.toContain("Ana Primera");
    // Both rows of the task are marked by this digest; the question, past the bound with them, waits whole.
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE kind = 'task_sent_back' AND sent_at = ?", now)).toBe(2);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE kind = 'task_comment' AND sent_at IS NULL")).toBe(1999);
  });

  it("takes no item left out of the count of a full read, so one is never told without its later rows", async () => {
    const me = w.proposer.userId;
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL, digest_attempted_at = NULL WHERE id = ?").bind(me).run();
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    await seedHeadingTask({ id: "q-long", name: "Pregunta larga", tenantId: AHR_TENANT_ID, assigneeId: me });
    await env.DB.prepare(
      `INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at)
       WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1949) SELECT printf('c-%05d', i), ?, 'task_comment', 'q-long', i FROM c`,
    ).bind(me).run();
    const sentBack = (id: string, task: number, at: number) =>
      env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at) VALUES (?, ?, 'task_sent_back', ?, ?)").bind(id, me, `q-${task}`, at).run();
    for (let i = 1; i <= 51; i += 1) {
      await seedHeadingTask({ id: `q-${i}`, name: `Pregunta ${i}`, tenantId: AHR_TENANT_ID, assigneeId: me });
      await sentBack(`s-${i}`, i, 1949 + i);
    }
    // Past the read: the 49th no longer fits, and the 50th and 51st, past the fifty items counted, have a later row.
    for (let i = 0; i < 5; i += 1) await sentBack(`later-49-${i}`, 49, 3000 + i);
    await sentBack("later-50", 50, 3010);
    await sentBack("later-51", 51, 3011);
    expect(await runNotificationSweep(pdb(), { ...config, now: 3_100_000_000_000, sendEmail: async () => undefined })).toMatchObject({ sent: 1, failed: 0 });
    const split = await env.DB.prepare("SELECT task_id FROM notification_outbox GROUP BY kind, task_id HAVING COUNT(sent_at) NOT IN (0, COUNT(*))").all();
    expect(split.results).toEqual([]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NOT NULL")).toBe(1949 + 48);
  });

  /** The database, with `act` run once, just before the first batch: the claim of the first digest. */
  const actingBeforeClaim = async (act: () => Promise<unknown>) => {
    const { drizzle } = await import("drizzle-orm/d1");
    let done = false;
    return drizzle(
      new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (!done) {
                done = true;
                await act();
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    );
  };

  it("leaves a digest for the next tick when an item's rows change between the read and the claim, and then names whoever acted last, once", async () => {
    const me = w.proposer.userId;
    const later = await createTestUser({ name: "Bea Segunda" });
    const row = (id: string, at: number) =>
      env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at) VALUES (?, ?, 'task_assigned', 'q-race', ?, ?)").bind(id, me, later.id, at).run();
    await seedHeadingTask({ id: "q-race", name: "Pregunta", tenantId: AHR_TENANT_ID, assigneeId: me });
    const set = (sentAt: number | null) => env.DB.prepare("UPDATE notification_outbox SET sent_at = ? WHERE id = 'o-later'").bind(sentAt).run();
    const interleavings = {
      "a row written meanwhile": { before: async () => undefined, act: () => row("o-later", 2) },
      "another sweep's claim undone meanwhile": { before: async () => void (await row("o-later", 2), await set(5)), act: () => set(null) },
    };
    let clock = 3_200_000_000_000;
    for (const [name, { before, act }] of Object.entries(interleavings)) {
      await env.DB.prepare("DELETE FROM notification_outbox").run();
      await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL, digest_attempted_at = NULL WHERE id = ?").bind(me).run();
      await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at) VALUES ('o-first', ?, 'task_assigned', 'q-race', 1)").bind(me).run();
      await before();
      const told: string[] = [];
      const send = async (_to: string, _s: string, html: string) => void told.push(html);
      expect(await runNotificationSweep(await actingBeforeClaim(act), { ...config, now: (clock += 1), sendEmail: send }), name).toMatchObject({ sent: 0, failed: 0 });
      expect(await runNotificationSweep(pdb(), { ...config, now: (clock += 1), sendEmail: send }), name).toMatchObject({ sent: 1, failed: 0 });
      expect(told, name).toHaveLength(1);
      expect(told[0], name).toContain("Bea Segunda");
      expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL"), name).toBe(0);
    }
  });

  it("puts someone whose first row has just been written behind those already waiting", async () => {
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    const at = 3_300_000_000_000;
    const recipient = async (id: string, waitingSince: number) => {
      const { id: userId, email } = await createTestUser({ tenantId: AHR_TENANT_ID });
      await questionFor(id, userId);
      await env.DB.prepare("UPDATE notification_outbox SET created_at = ? WHERE user_id = ?").bind(waitingSince, userId).run();
      return { userId, email };
    };
    const earlier = await recipient("q-earlier", at);
    // Started on once, after they began to wait, and not sent.
    await env.DB.prepare("UPDATE users SET digest_attempted_at = ? WHERE id = ?").bind(at + 1, earlier.userId).run();
    await recipient("q-new", at + 2);
    const sent: string[] = [];
    await runNotificationSweep(pdb(), { ...config, now: at + 3, sendEmail: async (to) => void sent.push(to) });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(earlier.email);
  });

  it("writes the stamp of the first recipient alone, and never an earlier one than another sweep wrote", async () => {
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    const now = 3_400_000_000_000;
    const [a, b] = [(await createTestUser({ tenantId: AHR_TENANT_ID })).id, (await createTestUser({ tenantId: AHR_TENANT_ID })).id];
    await questionFor("q-a", a);
    await questionFor("q-b", b);
    await env.DB.prepare("UPDATE users SET digest_attempted_at = 1 WHERE id = ?").bind(a).run();
    await env.DB.prepare("UPDATE users SET digest_attempted_at = 2 WHERE id = ?").bind(b).run();
    const stampOf = async (id: string) => (await one<{ v: number }>("SELECT digest_attempted_at AS v FROM users WHERE id = ?", id)).v;
    // Another sweep starts on both, later than this one, before this one's first claim.
    const db = await actingBeforeClaim(() => env.DB.prepare("UPDATE users SET digest_attempted_at = ? WHERE id IN (?, ?)").bind(now + 5, a, b).run());
    expect(await runNotificationSweep(db, { ...config, now, sendEmail: async () => undefined })).toMatchObject({ sent: 2 });
    expect([await stampOf(a), await stampOf(b)]).toEqual([now + 5, now + 5]);
  });

  it("the read is bound too: a question with 12,001 comments is read and told 2,000 rows a digest, within a small budget, until none is left", async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL, digest_attempted_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    await seedHeadingTask({ id: "q-long", name: "Pregunta larga", tenantId: AHR_TENANT_ID, assigneeId: w.proposer.userId });
    await env.DB.prepare(
      `INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at)
       WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 12000)
       SELECT printf('c-%05d', i), ?, 'task_comment', 'q-long', 1 + i FROM c`,
    )
      .bind(w.proposer.userId)
      .run();
    const counter = { queries: 0 };
    // The most rows any read of the recipient's pending rows returns.
    let mostRead = 0;
    const reading = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            counter.queries += 1;
            const statement = target.prepare(q);
            if (!/from "notification_outbox"/.test(q) || !/order by/i.test(q)) return statement;
            const watch = (bound: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(bound, {
                get(t, p) {
                  if (p === "bind") return (...args: unknown[]) => watch(t.bind(...args));
                  if (p === "raw" || p === "all") {
                    return async (...args: unknown[]) => {
                      const out: any = await (t as any)[p](...args);
                      mostRead = Math.max(mostRead, Array.isArray(out) ? out.length : out.results.length);
                      return out;
                    };
                  }
                  const value = Reflect.get(t, p);
                  return typeof value === "function" ? value.bind(t) : value;
                },
              });
            return watch(statement);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { drizzle } = await import("drizzle-orm/d1");
    const watched = drizzle(reading);
    const marked: number[] = [];
    let clock = 2_600_000_000_000;
    for (let tick = 0; tick < 7; tick += 1) {
      // Due again: an hour and more on.
      clock += 100_000_000;
      counter.queries = 0;
      const out = await runNotificationSweep(watched, {
        ...config,
        now: clock,
        queryBudget: 31,
        sendEmail: async () => void marked.push(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at = ?", clock)),
      });
      expect(out, `tick ${tick}`).toMatchObject({ sent: 1, failed: 0 });
      expect(counter.queries, `tick ${tick}`).toBeLessThanOrEqual(31);
    }
    // Oldest first, never more than the bound read or marked a digest, and every row once.
    expect(mostRead).toBe(2000);
    expect(marked).toEqual([2000, 2000, 2000, 2000, 2000, 2000, 1]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL")).toBe(0);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE id <= 'c-01999' AND sent_at = ?", 2_600_000_000_000 + 100_000_000)).toBe(2000);
  });

  it("the proposer's notice names a project holding the volume that they belong to, or their work page when none", async () => {
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    const email = (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", w.proposer.userId)).email;
    const sent: Array<{ to: string; html: string }> = [];
    const sweep = (now: number) =>
      runNotificationSweep(pdb(), { now, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to, _s, html) => void sent.push({ to, html }), kinds: TASK_KINDS });
    // A project added earlier holds the volume too; the proposer is not a member of it.
    const earlier = await seedProject(w.steward.userId, AHR_TENANT_ID);
    await holdVolume(earlier, volumeId, 1, AHR_TENANT_ID);
    await env.DB.prepare("UPDATE project_volumes SET added_at = 1 WHERE project_id = ?").bind(earlier).run();
    const a = await filed(fromEntry(entryId, { name: "Uno" }));
    expect(await sendBackTask(leadCtx(w.steward), { taskId: a, note: "Which office?", expectedWriteId: await writeIdOf(a) })).toEqual({ ok: true });
    expect(await sweep(1_800_000_000_000)).toMatchObject({ failed: 0 });
    expect(sent.find((m) => m.to === email)!.html).toContain(`href="https://ahr.fisqua.test/projects/${projectId}/describe/${entryId}"`);
    expect(await opensAs(w, w.proposer.userId, `/projects/${projectId}/describe/${entryId}`)).toBe(200);
    // Taken off the project, the proposer gets their work page.
    const b = await filed(fromEntry(entryId, { name: "Dos" }));
    await env.DB.prepare("DELETE FROM project_members WHERE user_id = ?").bind(w.proposer.userId).run();
    await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.proposer.userId).run();
    sent.length = 0;
    expect(await approveTask(leadCtx(w.steward), { taskId: b, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(b) })).toEqual({ ok: true });
    expect(await sweep(1_800_100_000_000)).toMatchObject({ failed: 0 });
    expect(sent.find((m) => m.to === email)!.html).toContain(`href="https://ahr.fisqua.test/mi-trabajo"`);
    expect(await opensAs(w, w.proposer.userId, "/mi-trabajo")).toBe(200);
  });
  describe("where the proposer's notice links, as the pages decide it", () => {
    let clock = 1_900_000_000_000;
    /** The workspace and path the notice to `userId` links to, after one sweep. */
    const linkFor = async (userId: string) => {
      clock += 100_000_000;
      await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL WHERE id = ?").bind(userId).run();
      const email = (await one<{ email: string }>("SELECT email FROM users WHERE id = ?", userId)).email;
      const mails: Array<{ to: string; html: string }> = [];
      expect(await runNotificationSweep(pdb(), { now: clock, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to, _s, html) => void mails.push({ to, html }), kinds: TASK_KINDS })).toMatchObject({ failed: 0 });
      const html = mails.find((m) => m.to === email)!.html;
      const links = [...html.matchAll(/href="https:\/\/([a-z0-9-]+)\.fisqua\.test(\/[^"]*)"/g)].filter((m) => m[2] !== "/configuracion");
      return { slug: links[0][1], path: links[0][2] };
    };
    const sentBackBy = async (proposal: unknown = fromEntry(entryId)) => {
      const taskId = await filed(proposal);
      expect(await sendBackTask(leadCtx(w.steward), { taskId, note: "Which office?", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
      return taskId;
    };
    const declined = async () => {
      const taskId = await filed();
      expect(await approveTask(leadCtx(w.steward), { taskId, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
      return taskId;
    };
    const editorPath = () => `/projects/${projectId}/describe/${entryId}`;

    it("with the work system off in the proposer's workspace, the workspace's home, which opens", async () => {
      await sentBackBy();
      await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 0, volunteers_enabled = 0 WHERE id = ?").bind(AHR_TENANT_ID).run();
      const to = await linkFor(w.proposer.userId);
      expect(to).toEqual({ slug: "ahr", path: "/" });
      expect(await opensAs(w, w.proposer.userId, to.path)).toBe(200);
      expect(await opensAs(w, w.proposer.userId, "/mi-trabajo")).not.toBe(200);
      expect(await opensAs(w, w.proposer.userId, editorPath())).not.toBe(200);
    });

    it("with the proposer's standing taken away, a page they open, never the entry", async () => {
      await sentBackBy();
      await env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE tenant_id = ? AND user_id = ?").bind(AHR_TENANT_ID, w.proposer.userId).run();
      const to = await linkFor(w.proposer.userId);
      expect(to.slug).toBe("ahr");
      expect(to.path).not.toBe(editorPath());
      expect(await opensAs(w, w.proposer.userId, to.path)).toBe(200);
      expect(await opensAs(w, w.proposer.userId, editorPath())).not.toBe(200);
    });

    it("a former doer of the entry's done description goes to the entry, which they still open", async () => {
      await seedTaskRow({ projectId, originUserId: w.proposer.userId, tenantId: AHR_TENANT_ID, kind: "cataloguing.description", subjectType: "entry", subjectId: entryId, assigneeId: w.proposer.userId, state: "done", reviewRequired: false, closedAt: Date.now() });
      await declined();
      const to = await linkFor(w.proposer.userId);
      expect(to).toEqual({ slug: "ahr", path: editorPath() });
      expect(await opensAs(w, w.proposer.userId, to.path)).toBe(200);
    });

    it("a grant-holder goes to the entry while the grant holds; without it, home to their own workspace, never as an admin of the other", async () => {
      // An admin at home, reaching the proposer's workspace on a staff grant, with no standing row there.
      const holder = await createTestUser({ name: "holder", tenantId: T, isAdmin: true });
      const membership = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)").bind(membership, holder.id, w.member.federationId).run();
      await seedMember(projectId, holder.id, "cataloguer");
      const actor = { ...w.proposer, userId: holder.id };
      const out = await fileMemberProposal({ ...memberCtx(w, actor, { records: false, authorities: false }, ahr()), entryEditGuards: async () => [] }, { proposal: fromEntry(entryId), note: "" });
      if (!out.ok) throw new Error(JSON.stringify(out));
      expect(await sendBackTask(leadCtx(w.steward), { taskId: out.taskId, note: "Which office?", expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: true });
      let to = await linkFor(holder.id);
      expect(to).toEqual({ slug: "ahr", path: editorPath() });
      expect(await opensAs(w, holder.id, to.path)).toBe(200);

      // Off the project, the staff grant gives no admin's way in: not the entry.
      await env.DB.prepare("DELETE FROM project_members WHERE user_id = ?").bind(holder.id).run();
      await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at, detail) SELECT ?, user_id, kind, task_id, actor_user_id, created_at + 1, detail FROM notification_outbox WHERE user_id = ? AND kind = 'proposal_ruled' LIMIT 1").bind(crypto.randomUUID(), holder.id).run();
      to = await linkFor(holder.id);
      expect(to.slug).toBe("ahr");
      expect(to.path).not.toBe(editorPath());
      expect(await opensAs(w, holder.id, to.path)).toBe(200);
      expect(await opensAs(w, holder.id, editorPath())).not.toBe(200);

      // The grant revoked, the project row back: their own workspace's home.
      await seedMember(projectId, holder.id, "cataloguer");
      await env.DB.prepare("DELETE FROM federation_memberships WHERE id = ?").bind(membership).run();
      await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at, detail) SELECT ?, user_id, kind, task_id, actor_user_id, created_at + 2, detail FROM notification_outbox WHERE user_id = ? AND kind = 'proposal_ruled' LIMIT 1").bind(crypto.randomUUID(), holder.id).run();
      to = await linkFor(holder.id);
      const home = (await one<{ slug: string }>("SELECT slug FROM tenants WHERE id = ?", T)).slug;
      expect(to).toEqual({ slug: home, path: "/" });
      expect(await opensAs(w, holder.id, to.path, home)).toBe(200);
      expect(await opensAs(w, holder.id, editorPath())).not.toBe(200);

      // Their own workspace turned off as well: the ruling is named as plain text, with no link to a page that does not open.
      await env.DB.prepare("UPDATE tenants SET disabled_at = 1 WHERE id = ?").bind(T).run();
      await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at, detail) SELECT ?, user_id, kind, task_id, actor_user_id, created_at + 3, detail FROM notification_outbox WHERE user_id = ? AND kind = 'proposal_ruled' LIMIT 1").bind(crypto.randomUUID(), holder.id).run();
      clock += 100_000_000;
      await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(holder.id).run();
      const mails: string[] = [];
      expect(await runNotificationSweep(pdb(), { now: clock, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (_to, _s, html) => void mails.push(html), kinds: TASK_KINDS })).toMatchObject({ sent: 1, failed: 0 });
      expect(mails[0]).toContain("José María Botero");
      expect([...mails[0].matchAll(/href="https:\/\/[a-z0-9-]+\.fisqua\.test(\/[^"]*)"/g)].map((m) => m[1]).filter((path) => path !== "/configuracion")).toEqual([]);
    });

    it("a proposal citing a description links to it for a proposer with records access, else to a page they open", async () => {
      const filedOut = await fileMemberProposal(memberCtx(w, w.proposer, undefined, ahr()), { proposal: newPerson(w.citedId), note: "" });
      if (!filedOut.ok) throw new Error(JSON.stringify(filedOut));
      const taskId = filedOut.taskId;
      expect(await approveTask(leadCtx(w.steward), { taskId, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
      await env.DB.prepare("UPDATE users SET is_records_admin = 1 WHERE id = ?").bind(w.proposer.userId).run();
      let to = await linkFor(w.proposer.userId);
      expect(to).toEqual({ slug: "ahr", path: `/admin/descriptions/${w.citedId}` });
      expect(await opensAs(w, w.proposer.userId, to.path)).toBe(200);
      await env.DB.prepare("UPDATE users SET is_records_admin = 0 WHERE id = ?").bind(w.proposer.userId).run();
      await env.DB.prepare("UPDATE notification_outbox SET sent_at = NULL WHERE user_id = ? AND kind = 'proposal_ruled'").bind(w.proposer.userId).run();
      to = await linkFor(w.proposer.userId);
      expect(to.path).not.toBe(`/admin/descriptions/${w.citedId}`);
      expect(await opensAs(w, w.proposer.userId, to.path)).toBe(200);
    });
  });
});

describe("proposing from the project description editor", () => {
  let pw: ProposalWorld;
  let cat: User, other: User, vol: User;
  let projectId: string, entryId: string, volEntry: string, volumeId: string;

  const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true });
  function context(user: User): any {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, user);
    ctx.set(tenantContext, tenant());
    ctx.set(grantContext, null);
    (ctx as any).cloudflare = { env };
    return ctx;
  }
  const propose = async (user: User, entry: string) => {
    const body = new URLSearchParams({ _action: "propose_record", recordType: "person", name: "Ana Ruiz", surname: "Ruiz", givenName: "Ana", office: "escribana", citedNameAsWritten: "Ana Ruiz", citedRole: "official", note: "" });
    const request = new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entry}`, { method: "POST", body });
    const out = (await editor.action({ request, context: context(user), params: { projectId, entryId: entry } } as any)) as any;
    return out instanceof Response ? { status: out.status } : out;
  };

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    pw = await seedProposalWorld();
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    const u = async (standing: User["standing"]) => {
      const { id } = await createTestUser();
      await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(T, id, standing).run();
      return makeUserContext({ id, standing });
    };
    cat = await u("cataloguer");
    other = await u("cataloguer");
    vol = await u("volunteer");
    projectId = await seedProject(cat.id);
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, other.id, "cataloguer");
    await seedMember(projectId, vol.id, "member", "volunteer");
    volumeId = await seedVolume({ projectId, status: "approved" });
    await holdVolume(projectId, volumeId, 10);
    entryId = await seedEntry(volumeId, 0);
    volEntry = await seedEntry(volumeId, 1);
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    await giveTask("cataloguing.description", projectId, { type: "entry", id: volEntry }, { userId: vol.id, standing: "volunteer" });
  });

  it("files for the Cataloguer and the volunteer holding the entry's task, and refuses anyone else", async () => {
    expect(await propose(cat, entryId)).toEqual({ ok: true, message: "proposal_filed" });
    expect(await propose(vol, volEntry)).toEqual({ ok: true, message: "proposal_filed" });
    expect(await propose(other, entryId)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await n("SELECT COUNT(*) AS n FROM proposal_tasks WHERE cited_entry_id IN (?, ?)", entryId, volEntry)).toBe(2);
  });

  it("a lead's filing on an entry not yet started refuses when its task is released between the check and the batch", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'cataloguer', 1)").bind(T, lead.id).run();
    await seedMember(projectId, lead.id, "lead");
    const actor = await loadTaskActor(pdb(), tenant(), lead);
    const filing = (afterRead?: () => Promise<void>) =>
      fileMemberProposal(
        { ...memberCtx(pw, actor, { records: false, authorities: false }, tenant()), entryEditGuards: (id: string) => entryEditGuards(context(lead), id), afterRead },
        { proposal: fromEntry(entryId), note: "" },
      );
    expect(await one("SELECT description_status AS s FROM entries WHERE id = ?", entryId)).toEqual({ s: "unassigned" });
    const before = await n("SELECT COUNT(*) AS n FROM tasks");
    // The Cataloguer's task goes back to the backlog after the lead's check.
    const release = async () => {
      await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE kind = 'cataloguing.description' AND subject_id = ?").bind(entryId).run();
    };
    expect(await filing(release)).toMatchObject({ ok: false, reason: "changed" });
    expect(await n("SELECT COUNT(*) AS n FROM tasks")).toBe(before);
    // With no task held, the lead may not file at all.
    expect(await filing()).toMatchObject({ ok: false, reason: "not_allowed" });
  });

  it("a lead's filing refuses when the lead membership goes between the check and the batch", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'cataloguer', 1)").bind(T, lead.id).run();
    await seedMember(projectId, lead.id, "lead");
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    const actor = await loadTaskActor(pdb(), tenant(), lead);
    const before = await n("SELECT COUNT(*) AS n FROM tasks");
    const demote = async () => {
      await env.DB.prepare("UPDATE project_members SET role = 'cataloguer' WHERE user_id = ?").bind(lead.id).run();
    };
    const out = await fileMemberProposal(
      { ...memberCtx(pw, actor, { records: false, authorities: false }, tenant()), entryEditGuards: (id: string) => entryEditGuards(context(lead), id), afterRead: demote },
      { proposal: fromEntry(entryId), note: "" },
    );
    expect(out).toMatchObject({ ok: false, reason: "access_changed" });
    expect(await n("SELECT COUNT(*) AS n FROM tasks")).toBe(before);
  });

  it("a refused digest ahead of a volunteer's sent-back proposal that starts and cannot finish: on repeated ticks, clocks untouched, the volunteer is sent theirs", async () => {
    // The volunteer's proposal on their entry, sent back to them: the only mail they have waiting.
    expect(await propose(vol, volEntry)).toEqual({ ok: true, message: "proposal_filed" });
    const taskId = (await one<{ id: string }>("SELECT t.id FROM tasks t JOIN proposal_tasks p ON p.task_id = t.id WHERE p.cited_entry_id = ?", volEntry)).id;
    expect(await sendBackTask(leadCtx(pw.steward), { taskId, note: "Which office?", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    await env.DB.prepare("DELETE FROM notification_outbox WHERE user_id <> ? OR kind <> 'proposal_ruled'").bind(vol.id).run();
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE user_id = ? AND sent_at IS NULL", vol.id)).toBe(1);
    // Ahead of them, a recipient with one question, whose digest the provider refuses every time.
    const refused = await createTestUser({ tenantId: AHR_TENANT_ID });
    await seedHeadingTask({ id: "q-refused", name: "Pregunta", tenantId: AHR_TENANT_ID, assigneeId: refused.id });
    await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at) VALUES ('o-refused', ?, 'task_assigned', 'q-refused', 1)").bind(refused.id).run();
    const config = { hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, kinds: TASK_KINDS };
    const { DigestRejected } = await import("../../app/lib/notification-sweep.server");
    const delivered: string[] = [];
    const provider = async (to: string) => {
      if (to === refused.email) throw new DigestRejected("rejected");
      delivered.push(to);
    };
    const order = async () => {
      await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = 'hourly', last_digest_at = 1, digest_attempted_at = NULL WHERE id = ?").bind(refused.id).run();
      await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = 'hourly', last_digest_at = 2, digest_attempted_at = NULL WHERE id = ?").bind(vol.id).run();
    };
    // What the refused digest costs on its own: past it plus the floor, the volunteer is started.
    let queries = 0;
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => ((queries += 1), target.prepare(q));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { drizzle } = await import("drizzle-orm/d1");
    await order();
    await env.DB.prepare("UPDATE users SET last_digest_at = ? WHERE id = ?").bind(2_600_000_000_000, vol.id).run();
    expect(await runNotificationSweep(drizzle(counted), { ...config, now: 2_600_000_000_001, sendEmail: provider })).toMatchObject({ due: 1, failed: 1 });
    const refusedCost = queries;
    // The budgets at which the volunteer is started after the refused digest and cannot finish theirs.
    const short: number[] = [];
    for (let budget = refusedCost + 30; budget < refusedCost + 120 && delivered.length === 0; budget += 1) {
      await order();
      const out = await runNotificationSweep(pdb(), { ...config, now: 2_600_000_001_000 + budget, sendEmail: provider, queryBudget: budget });
      if (out.deferred === 1 && delivered.length === 0) short.push(budget);
    }
    expect(short.length).toBeGreaterThan(0);
    // Both due, neither started on, the refused recipient ahead; ticks with clocks untouched.
    await env.DB.prepare("UPDATE notification_outbox SET sent_at = NULL").run();
    await order();
    delivered.length = 0;
    const budget = short[short.length - 1];
    let clock = 2_700_000_000_000;
    // On the first tick the volunteer is started: their pending rows are read.
    let volunteerRead = false;
    const watching = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            const statement = target.prepare(q);
            if (!/from "notification_outbox"/.test(q)) return statement;
            return new Proxy(statement, {
              get(t, p) {
                if (p === "bind") return (...args: unknown[]) => ((volunteerRead ||= args.includes(vol.id)), t.bind(...args));
                const value = Reflect.get(t, p);
                return typeof value === "function" ? value.bind(t) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await runNotificationSweep(drizzle(watching), { ...config, now: (clock += 1_000_000), sendEmail: provider, queryBudget: budget })).toMatchObject({ due: 2, sent: 0, failed: 1, deferred: 1 });
    expect(volunteerRead).toBe(true);
    expect(await runNotificationSweep(pdb(), { ...config, now: (clock += 1_000_000), sendEmail: provider, queryBudget: budget })).toMatchObject({ due: 2, sent: 1 });
    expect(delivered).toEqual([(await one<{ email: string }>("SELECT email FROM users WHERE id = ?", vol.id)).email]);
    expect(await n("SELECT COUNT(*) AS n FROM notification_outbox WHERE user_id = ? AND sent_at IS NULL", vol.id)).toBe(0);
  });

  it("the volunteer whose task is done still opens the entry, read-only, for their open proposal; nobody else does", async () => {
    const open = async (user: User, entry: string) => {
      const request = new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entry}`);
      try {
        const data = (await editor.loader({ request, context: context(user), params: { projectId, entryId: entry } } as any)) as any;
        return { status: 200, canEditLinks: data.canEditLinks, proposals: data.proposals?.list?.length ?? 0 };
      } catch (e) {
        if (e instanceof Response) return { status: e.status };
        throw e;
      }
    };
    expect(await propose(vol, volEntry)).toEqual({ ok: true, message: "proposal_filed" });
    // Read as the workspace is stored, whatever the request loaded: with authorities off, the proposal opens nothing.
    const { volunteerReadableEntryIds } = await import("../../app/lib/volunteer.server");
    const describedBy = (id: string) => env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE kind = 'cataloguing.description' AND subject_id = ?").bind(id, volEntry).run();
    // Described by someone else, the entry is theirs to read for the proposal alone.
    await describedBy(cat.id);
    const readable = () => volunteerReadableEntryIds(pdb(), { tenant: tenant(), userId: vol.id, confined: true }, [volEntry]);
    // They still work on the volume, which is the other half of what they may read.
    const work = await seedTaskRow({ projectId, originUserId: cat.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, state: "in_progress", assigneeId: vol.id });
    await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')").bind(work, volumeId).run();
    expect(await readable()).toEqual(new Set([volEntry]));
    await env.DB.prepare("UPDATE tenants SET authorities_enabled = 0 WHERE id = ?").bind(T).run();
    expect(await readable()).toEqual(new Set());
    await env.DB.prepare("UPDATE tenants SET authorities_enabled = 1 WHERE id = ?").bind(T).run();
    await describedBy(vol.id);
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE id = ?").bind(work).run();
    // The volunteer's description task is done and gone from them.
    await env.DB.prepare("UPDATE tasks SET state = 'done', review_required = 0, closed_at = 1 WHERE kind = 'cataloguing.description' AND subject_id = ?").bind(volEntry).run();
    expect(await open(vol, volEntry)).toEqual({ status: 200, canEditLinks: false, proposals: 1 });
    // The other entry, with no proposal of theirs, stays closed to them.
    expect([403, 404]).toContain((await open(vol, entryId)).status);
    // Once the proposal is closed, the entry is closed to them too.
    await env.DB.prepare("UPDATE tasks SET state = 'done', review_required = 0, closed_at = 1 WHERE kind = 'authorities.proposal'").run();
    expect([403, 404]).toContain((await open(vol, volEntry)).status);
  });
});

// @version v0.12.0
