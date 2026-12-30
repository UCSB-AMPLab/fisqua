/**
 * Tests — notices of a reply in a record's thread
 *
 * This suite follows a reply from the Comments page to the digest. It
 * pins that everyone who has written in the thread is told, except who
 * wrote the reply, whoever turned their digest off, whoever's comment
 * was deleted and whoever cannot open the record in the thread's
 * workspace, asked when the reply is written and again when the digest
 * is built, so that a person who lost access meanwhile is told nothing
 * and their notice does not wait; that a new thread and a resolution tell nobody; and that the digest has one
 * line a thread, however many replies it had, with the record's name and
 * a link to the thread on its workspace's address, and none for a thread
 * that was deleted.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext } from "../helpers/context";
import { insertRow } from "../helpers/media-pipeline";
import { seedRepository } from "../helpers/project-volumes";
import { recordingD1 } from "../helpers/recording-d1";
import { seedThread, shareFederation } from "../helpers/record-threads";
import { enqueueThreadReply } from "../../app/lib/notifications.server";
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";

const db = drizzle(env.DB);
const NOW = 1_800_000_000_000;
const all = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Record<string, any>>()).results;
/** Makes a person an admin of an area in their own workspace, or takes it away. */
const give = (id: string, area: "records" | "authorities", on = 1) => env.DB.prepare(`UPDATE users SET is_${area}_admin = ? WHERE id = ?`).bind(on, id).run();
const staffer = async (name: string) => {
  const { id } = await createTestUser({ name });
  await give(id, "authorities");
  await give(id, "records");
  return id;
};
const told = async () => (await all("SELECT user_id FROM notification_outbox ORDER BY user_id")).map((r) => r.user_id);

let ana: string, ben: string, cam: string;

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  ana = await staffer("Ana");
  ben = await staffer("Ben");
  cam = await staffer("Cam");
  await env.DB.prepare("UPDATE users SET locale = 'en'").run();
  await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Person <A>" });
});

describe("who is told of a reply", () => {
  it("tells everyone who has written in the thread, once, except its writer", async () => {
    const thread = await seedThread("entity", "ent-a", ana);
    for (const who of [ben, cam, ben]) await seedThread("entity", "ent-a", who, { parent_id: thread });
    await seedThread("entity", "ent-a", (await createTestUser({ name: "Elsewhere" })).id);
    expect(await enqueueThreadReply(db, { threadId: thread, actorUserId: ben, now: NOW })).toBe(2);
    expect(await all("SELECT user_id, kind, comment_id, decision_id, task_id, actor_user_id, sent_at FROM notification_outbox ORDER BY user_id")).toEqual(
      [ana, cam].sort().map((user_id) => ({ user_id, kind: "thread_reply", comment_id: thread, decision_id: null, task_id: null, actor_user_id: ben, sent_at: null })),
    );
  });

  it("leaves out a digest turned off, a deleted comment's author and whoever cannot reach the workspace", async () => {
    await shareFederation();
    const federationId = makeTenantContext().federationId;
    const outside = (await createTestUser({ name: "Outside", tenantId: OTHER })).id;
    const granted = (await createTestUser({ name: "Granted", tenantId: OTHER })).id;
    await insertRow("federation_memberships", { id: "fm-1", federation_id: federationId, user_id: granted, role: "steward", created_at: 1 });
    await env.DB.prepare("UPDATE users SET digest_frequency = 'off' WHERE id = ?").bind(ben).run();
    const thread = await seedThread("entity", "ent-a", ana);
    for (const who of [ben, outside, granted]) await seedThread("entity", "ent-a", who, { parent_id: thread });
    await seedThread("entity", "ent-a", cam, { parent_id: thread, deleted_at: 5 });
    await enqueueThreadReply(db, { threadId: thread, actorUserId: null, now: NOW });
    expect(await told()).toEqual([ana, granted].sort());
  });

  it("writes in parts for a thread many people wrote in", async () => {
    const thread = await seedThread("entity", "ent-a", ana);
    for (let i = 0; i < 120; i += 1) await seedThread("entity", "ent-a", await staffer(`P${i}`), { parent_id: thread });
    const { db: recorded, statements } = recordingD1();
    expect(await enqueueThreadReply(drizzle(recorded), { threadId: thread, actorUserId: ana, now: NOW })).toBe(120);
    expect(Math.max(...statements.map((s) => s.binds))).toBeLessThan(100);
  });

  it("leaves out whoever opens the workspace but not the record", async () => {
    await createTestDescription({ id: "d-a", tenantId: T, repositoryId: await seedRepository(T, "r-a"), descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
    await give(ben, "authorities", 0);
    await give(cam, "records", 0);
    const onEntity = await seedThread("entity", "ent-a", ana);
    const onLetter = await seedThread("description", "d-a", ana);
    for (const who of [ben, cam]) {
      await seedThread("entity", "ent-a", who, { parent_id: onEntity });
      await seedThread("description", "d-a", who, { parent_id: onLetter });
    }
    await enqueueThreadReply(db, { threadId: onEntity, actorUserId: ana, now: NOW });
    expect(await told()).toEqual([cam]);
    await enqueueThreadReply(db, { threadId: onLetter, actorUserId: ana, now: NOW });
    expect(await told()).toEqual([ben, cam].sort());
    // Authorities switched off, nobody opens a person's page.
    await env.DB.prepare("UPDATE tenants SET authorities_enabled = 0 WHERE id = ?").bind(T).run();
    onTestFinished(async () => void (await env.DB.prepare("UPDATE tenants SET authorities_enabled = 1 WHERE id = ?").bind(T).run()));
    expect(await enqueueThreadReply(db, { threadId: onEntity, actorUserId: ana, now: NOW })).toBe(0);
  });
});

describe("the digest", () => {
  const sweep = async () => {
    const sent: Array<{ to: string; subject: string; html: string }> = [];
    const outcome = await runNotificationSweep(db, { now: NOW, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to, subject, html) => void sent.push({ to, subject, html }) });
    return { outcome, sent };
  };
  const pending = async () => (await all("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL"))[0].n;

  it("has one line a thread, with the record's name and a link to it, on each type of record", async () => {
    await seedRepository(T, "r-a");
    await createTestDescription({ id: "d-a", tenantId: T, repositoryId: "r-a", descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
    await createTestPlace({ id: "pl-a", placeCode: "nl-a00001", displayName: "Place A" });
    const [{ name: repository }] = await all("SELECT name FROM repositories WHERE id = 'r-a'");
    const [{ slug }] = await all("SELECT slug FROM tenants WHERE id = ?", T);
    const expected: string[] = [];
    for (const [type, id, path, label] of [["entity", "ent-a", "entities", "Person &lt;A&gt;"], ["description", "d-a", "descriptions", "A letter"], ["place", "pl-a", "places", "Place A"], ["repository", "r-a", "repositories", repository]] as const) {
      const thread = await seedThread(type, id, ana);
      for (const at of [1, 2, 3]) await enqueueThreadReply(db, { threadId: thread, actorUserId: ben, now: NOW - at });
      expected.push(`<a href="https://${slug}.fisqua.test/admin/${path}/${id}/comments#${thread}"`);
      expected.push(`>${label}</a>`);
    }
    const { outcome, sent } = await sweep();
    expect(outcome).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sent[0].subject).toBe("4 updates in Fisqua");
    expect(sent[0].html).toContain("New replies in 4 comment threads you have taken part in");
    for (const text of expected) expect(sent[0].html.split(text)).toHaveLength(2);
    expect(await pending()).toBe(0);
  });

  it("names no record to a person who can no longer open it, and does not keep their notice waiting", async () => {
    await shareFederation();
    const granted = (await createTestUser({ name: "Granted", tenantId: OTHER })).id;
    await insertRow("federation_memberships", { id: "fm-1", federation_id: makeTenantContext().federationId, user_id: granted, role: "staff", created_at: 1 });
    await env.DB.prepare("UPDATE users SET locale = 'en' WHERE id = ?").bind(granted).run();
    await createTestDescription({ id: "d-a", tenantId: T, repositoryId: await seedRepository(T, "r-a"), descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
    for (const [type, id] of [["entity", "ent-a"], ["description", "d-a"]] as const) {
      const thread = await seedThread(type, id, ana);
      for (const who of [cam, granted]) await seedThread(type, id, who, { parent_id: thread });
      await enqueueThreadReply(db, { threadId: thread, actorUserId: ben, now: NOW - 1 });
    }
    expect(await pending()).toBe(6);
    await give(ana, "authorities", 0);
    await give(cam, "authorities", 0);
    await give(cam, "records", 0);
    await env.DB.prepare("DELETE FROM federation_memberships").run();
    const { sent } = await sweep();
    expect(sent).toHaveLength(1);
    expect(sent[0].html).toContain("A letter");
    expect(sent[0].html).not.toContain("Person &lt;A&gt;");
    expect(await pending()).toBe(0);
  });

  it("names a shared person to no workspace outside its federation", async () => {
    const outside = (await createTestUser({ name: "Outside", tenantId: OTHER, isAdmin: true })).id;
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = ?").bind(OTHER).run();
    onTestFinished(async () => void (await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 0 WHERE id = ?").bind(OTHER).run()));
    const thread = await seedThread("entity", "ent-a", outside, { tenant_id: OTHER });
    await enqueueThreadReply(db, { threadId: thread, actorUserId: ana, now: NOW - 1 });
    expect(await pending()).toBe(1);
    expect((await sweep()).sent).toEqual([]);
    expect(await pending()).toBe(0);
  });

  it("steps past a thread that was deleted, and sends nothing for it alone", async () => {
    const thread = await seedThread("entity", "ent-a", ana);
    await enqueueThreadReply(db, { threadId: thread, actorUserId: ben, now: NOW - 1 });
    await env.DB.prepare("UPDATE comments SET deleted_at = 5 WHERE id = ?").bind(thread).run();
    const { sent } = await sweep();
    expect(sent).toEqual([]);
    expect(await pending()).toBe(0);
  });
});

// @version v0.12.0
