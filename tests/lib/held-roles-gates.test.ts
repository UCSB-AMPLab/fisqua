/**
 * Tests — project gates read membership and standing
 *
 * A project membership is `lead` or `member`; what a member may do in
 * the project's volume and entry work comes from their standing in the
 * workspace, until tasks replace assignment. This suite pins that:
 *
 *   - saving entries refuses a member with no standing and accepts a
 *     Volunteer given the volume's segmentation task;
 *   - the backlog's pickers list members by standing, and the project's
 *     Lead among the reviewers, with their pronouns;
 *   - a new comment snapshots the highest held role, `volunteer` for a
 *     Volunteer member whose task covers the volume, and nothing for a person with no standing;
 *   - a decision comment snapshots the author's standing, never `admin`;
 *   - accepting an invitation that lists several roles writes one row;
 *   - a grant-holder lead with no stored standing is offered in both
 *     of the backlog's pickers, as a Cataloguer by the federation's
 *     default;
 *   - a member with no standing reads an entry's description only, even
 *     holding its description task;
 *   - each description action follows the entry's task: the named
 *     reviewer cannot submit or save the draft, and the doer cannot
 *     approve or send back their own work.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedProject, seedVolume, holdVolume, seedMember, seedPage, seedEntry } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { giveTask } from "../helpers/task-envelope";
import { commentAuthorRole, decisionCommentRole } from "../../app/lib/people";

const U = "user-u";

async function buildContext(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  return ctx;
}

const form = (fields: Record<string, string>) =>
  new Request("http://neogranadina.fisqua.test/", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

async function statusOf(fn: () => Promise<unknown>): Promise<number> {
  try {
    const r = await fn();
    return r instanceof Response ? r.status : 200;
  } catch (err) {
    if (err instanceof Response) return err.status;
    throw err;
  }
}

describe("comment snapshots from held roles", () => {
  it("a comment snapshots the highest held role, volunteer for a Volunteer, and nothing with no standing", () => {
    expect(commentAuthorRole([{ role: "member" }], "volunteer")).toBe("volunteer");
    expect(commentAuthorRole([{ role: "member" }], "reviewer")).toBe("reviewer");
    expect(commentAuthorRole([{ role: "member" }], "cataloguer")).toBe("cataloguer");
    expect(commentAuthorRole([{ role: "lead" }], "volunteer")).toBe("lead");
    expect(commentAuthorRole([{ role: "lead" }], null)).toBe("lead");
    expect(commentAuthorRole([{ role: "member" }], null)).toBeNull();
    expect(commentAuthorRole([], "reviewer")).toBeNull();
  });

  it("a decision comment by a workspace admin snapshots the standing, never 'admin'", () => {
    expect(decisionCommentRole(makeUserContext({ isAdmin: true, standing: null }))).toBeUndefined();
    expect(decisionCommentRole(makeUserContext({ isAdmin: true, standing: "reviewer" }))).toBe("reviewer");
    for (const file of DECISION_ROUTES) expect(file).not.toMatch(/role: "admin"/);
  });
});

const DECISION_ROUTES = Object.values(
  import.meta.glob(["../../app/routes/_auth.admin.decisions.$id.tsx", "../../app/routes/_auth.admin.decisions.pair.tsx"], {
    query: "?raw",
    eager: true,
    import: "default",
  }) as Record<string, string>,
);

describe("routes over held roles", () => {
  let owner: string, lead: string, cat: string, rev: string, none: string, project: string, volume: string, entry: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    owner = (await createTestUser({ name: "Owner" })).id;
    lead = (await createTestUser({ name: "Lucía Lead" })).id;
    cat = (await createTestUser({ name: "Carla Cataloguer" })).id;
    rev = (await createTestUser({ name: "Ramón Reviewer" })).id;
    none = (await createTestUser({ name: "Nadia None" })).id;
    await env.DB.prepare("UPDATE users SET pronouns = 'she' WHERE id = ?").bind(cat).run();
    project = await seedProject(owner);
    volume = await seedVolume({ projectId: project, status: "in_progress" });
    await holdVolume(project, volume, 10);
    await seedPage(volume, 1);
    entry = await seedEntry(volume, 0);
    await seedMember(project, lead, "lead", "cataloguer");
    await seedMember(project, cat, "cataloguer");
    await seedMember(project, rev, "reviewer");
    await seedMember(project, none, "member");
  });

  const saveEntries = async (user: User) => {
    await giveTask("cataloguing.segmentation", project, { type: "volume", id: volume }, { userId: user.id, standing: user.standing ?? "volunteer" }).catch((e: Error) => {
      if (e.message !== "subject_has_task") throw e;
    });
    const save = await import("../../app/routes/api.entries.save");
    const ctx = await buildContext(user);
    const entries = JSON.stringify([{ id: entry, volumeId: volume, parentId: null, position: 0, startPage: 1, startY: 0, endPage: null, endY: null, type: null, title: null, modifiedBy: null }]);
    return statusOf(() => save.action({ request: form({ volumeId: volume, entries }), context: ctx, params: {} } as any));
  };

  it("api.entries.save refuses a member with no standing and accepts a Volunteer", async () => {
    expect(await saveEntries(makeUserContext({ id: none, standing: null }))).toBe(403);
    expect(await saveEntries(makeUserContext({ id: none, standing: "volunteer" }))).toBe(200);
  });

  it("the backlog's pickers list members by standing, the Lead among the reviewers, with names and pronouns", async () => {
    const page = await import("../../app/routes/_auth.projects.$id.pendientes");
    const ctx = await buildContext(makeUserContext({ id: lead, standing: "cataloguer" }));
    const data = (await page.loader({ request: new Request(`http://neogranadina.fisqua.test/projects/${project}/pendientes`), context: ctx, params: { id: project } } as any)) as any;
    expect(data.assignees.map((o: { id: string }) => o.id).sort()).toEqual([cat, lead, rev].sort());
    expect(data.reviewers.map((o: { id: string }) => o.id).sort()).toEqual([lead, rev].sort());
    expect(data.assignees.find((o: { id: string }) => o.id === cat)).toMatchObject({ name: "Carla Cataloguer", pronouns: "she" });
  });

  it("a new page comment by a Volunteer member snapshots 'volunteer'; by a member without a standing, NULL", async () => {
    const comments = await import("../../app/routes/api.comments");
    const page = (await env.DB.prepare("SELECT id FROM volume_pages WHERE volume_id = ?").bind(volume).first<{ id: string }>())!.id;
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    // A volunteer comments on a volume their task covers.
    await giveTask("cataloguing.segmentation", project, { type: "volume", id: volume }, { userId: none, standing: "volunteer" });
    const post = async (user: User, text: string) => {
      const ctx = await buildContext(user);
      const request = new Request("http://neogranadina.fisqua.test/api/comments", {
        method: "POST",
        body: JSON.stringify({ volumeId: volume, pageId: page, text }),
        headers: { "Content-Type": "application/json" },
      });
      return statusOf(() => comments.action({ request, context: ctx, params: {} } as any));
    };
    expect(await post(await storeAccess(makeUserContext({ id: none, standing: "volunteer" })), "by a volunteer")).toBeLessThan(300);
    expect(await post(await storeAccess(makeUserContext({ id: none, standing: null })), "by no standing")).toBeLessThan(300);
    const roles = (await env.DB.prepare("SELECT text, author_role FROM comments ORDER BY text").all<{ text: string; author_role: string | null }>()).results;
    expect(roles).toEqual([
      { text: "by a volunteer", author_role: "volunteer" },
      { text: "by no standing", author_role: null },
    ]);
  });

  it("accepting an invite that lists lead and reviewer writes one lead row", async () => {
    const { membershipRoleFromInvite } = await import("../../app/lib/invites.server");
    expect(membershipRoleFromInvite(["lead", "reviewer"])).toBe("lead");
    expect(membershipRoleFromInvite(["cataloguer", "reviewer"])).toBe("member");
    expect(membershipRoleFromInvite(["member"])).toBe("member");
  });
  it("a grant-holder lead with no stored standing is offered in both pickers, as a Cataloguer", async () => {
    const holder = (await createTestUser({ name: "Gabriel Grant", tenantId: SECOND_TEST_TENANT_ID })).id;
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)")
      .bind(crypto.randomUUID(), holder, DEFAULT_TEST_FEDERATION_ID).run();
    await seedMember(project, holder, "lead");
    const ctx = await buildContext(makeUserContext({ id: lead, standing: "cataloguer" }));
    const page = await import("../../app/routes/_auth.projects.$id.pendientes");
    const d = (await page.loader({ request: new Request(`http://neogranadina.fisqua.test/projects/${project}/pendientes`), context: ctx, params: { id: project } } as any)) as any;
    expect(d.assignees.find((o: { id: string }) => o.id === holder)).toMatchObject({ standing: "cataloguer" });
    expect(d.reviewers.map((o: { id: string }) => o.id)).toContain(holder);
  });

  it("a member with no standing reads the description of an entry they hold the task of only", async () => {
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entry).run();
    await giveTask("cataloguing.description", project, { type: "entry", id: entry }, { userId: none, standing: "volunteer" });
    const page = await import("../../app/routes/_auth.description.$projectId.$entryId");
    const open = async (user: User) =>
      (await page.loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await buildContext(user), params: { projectId: project, entryId: entry } } as any)) as any;
    expect((await open(makeUserContext({ id: none, standing: null }))).isReadOnly).toBe(true);
    expect((await open(makeUserContext({ id: none, standing: "volunteer" }))).isReadOnly).toBe(false);
  });
  it("each description action follows the task: the doer saves and submits, the named reviewer reviews", async () => {
    await env.DB.prepare(
      "UPDATE entries SET title = 't', resource_type = 'texto', date_expression = 'd', scope_content = 's', language = 'spa', extent = 'e', description_status = 'in_progress' WHERE id = ?",
    ).bind(entry).run();
    // A Reviewer's own work would go in without review; the doer here holds the reviewer standing but is a Cataloguer in the task.
    await giveTask("cataloguing.description", project, { type: "entry", id: entry }, { userId: cat, standing: "cataloguer" }, { reviewerId: rev });
    const save = await import("../../app/routes/api.description.save");
    const post = async (user: User, body: Record<string, unknown>) => {
      const request = new Request("http://neogranadina.fisqua.test/api/description/save", {
        method: "POST",
        body: JSON.stringify({ entryId: entry, ...body }),
        headers: { "Content-Type": "application/json" },
      });
      const res = (await save.action({ request, context: await buildContext(user), params: {} } as any)) as Response;
      return res.status;
    };
    const reviewer = makeUserContext({ id: rev, standing: "reviewer" });
    const describer = makeUserContext({ id: cat, standing: "cataloguer" });
    // The named reviewer may not submit or save the doer's draft.
    expect(await post(reviewer, { action: "submit" })).toBe(403);
    expect(await post(reviewer, { fields: { title: "x" } })).toBe(403);
    expect(await post(describer, { action: "submit" })).toBe(200);
    // The doer may not approve or send back their own work.
    expect(await post(describer, { action: "approve" })).toBe(403);
    expect(await post(describer, { action: "send_back", comment: "No" })).toBe(403);
    // The named reviewer approves.
    expect(await post(reviewer, { action: "approve" })).toBe(200);
  });
});

// @version v0.12.0
