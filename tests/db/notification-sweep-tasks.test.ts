/**
 * Tests — the sweep's task rows
 *
 * This suite covers how `runNotificationSweep`
 * (`app/lib/notification-sweep.server.ts`) turns outbox rows that name a
 * task into digest items, end to end against workerd's D1 with a
 * captured transport. It pins that a task item names the
 * kind, the subject's label and the person who acted (with the
 * pronouns they chose), and links to the
 * kind's card link on the task's workspace host, else to the project;
 * that an approval with a changed result is marked; that two rows of one
 * kind on one task collapse into one item naming the later actor; that
 * a task item whose kind is not registered, or whose subject does not
 * read, is dropped while the rest go out and every row is marked; that
 * rows none of which resolve are stepped past, marked with no email
 * sent, so fifty of them ahead of a valid item never hold the window;
 * and that a row naming only a decision is passed over.
 *
 * The workspace is the envelope suites' (`seedTaskWorld`), in the
 * default test tenant (`neogranadina`), with the fixture kinds of
 * `tests/helpers/task-kinds.ts` passed as the sweep's registry.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { seedHeadingTask } from "../helpers/waiting-tasks";
import { applyMigrations, cleanDatabase, DECISIONS_CLOSED_DDL, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { NEOGRANADINA_FEDERATION_ID } from "../../app/lib/tenant";
import { db, fixtureKinds, seedTaskRow, seedTaskWorld, type TaskWorld } from "../helpers/task-envelope";
import { fixtureAfterKind, fixtureKind } from "../helpers/task-kinds";
import { buildRegistry, TASK_KINDS, type KindRegistry } from "../../app/lib/tasks/registry.server";
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";
import type { AppConfig } from "../../app/lib/config.server";

const HOST_SUFFIX = ".fisqua.test";
const HOST = `https://neogranadina${HOST_SUFFIX}`;
const APP_CONFIG: AppConfig = { appName: "Fisqua", senderEmail: "noreply@example.test" };
const NOW = 1_800_000_000_000;

type SentMail = { to: string; subject: string; html: string };

let seq = 0;
async function outboxRow(o: { userId: string; kind: string; taskId?: string; actor?: string | null; at?: number }): Promise<string> {
  const id = `o-${++seq}`;
  await env.DB.prepare(
    "INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
  )
    .bind(id, o.userId, o.kind, o.taskId ?? null, o.actor ?? null, o.at ?? NOW - 1000)
    .run();
  return id;
}
/** A notice about a question of the closed queue: it names no task. */
async function decisionRow(userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DROP TRIGGER pending_decisions_closed_insert"),
    env.DB.prepare(
      "INSERT INTO pending_decisions (id, federation_id, tenant_id, kind, payload, source_module, status, created_at) VALUES ('d-closed', ?, ?, 'authority-proposal', '{}', 'test-fixture', 'open', 1)",
    ).bind(NEOGRANADINA_FEDERATION_ID, DEFAULT_TEST_TENANT_ID),
    env.DB.prepare(DECISIONS_CLOSED_DDL.find((d) => d.includes("pending_decisions_closed_insert"))!),
    env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, decision_id, created_at) VALUES ('o-closed', ?, 'decision_ruled', 'd-closed', 1)").bind(userId),
  ]);
}
const sentAt = async (id: string) =>
  (await env.DB.prepare("SELECT sent_at FROM notification_outbox WHERE id = ?").bind(id).first<{ sent_at: number | null }>())!.sent_at;
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("the sweep's task rows", () => {
  let w: TaskWorld;
  let sent: SentMail[];
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    sent = [];
    await env.DB.prepare("UPDATE users SET locale = 'en' WHERE id = ?").bind(w.cat.userId).run();
  });

  const sweep = (kinds: KindRegistry = fixtureKinds()) =>
    runNotificationSweep(db(), {
      now: NOW,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: async (to, subject, html) => {
        sent.push({ to, subject, html });
      },
      kinds,
    });
  const sentBack = () =>
    seedTaskRow({
      projectId: w.projectId,
      originUserId: w.lead.userId,
      subjectId: w.descId,
      assigneeId: w.cat.userId,
      reviewerId: w.rev.userId,
      state: "sent_back",
      reviewRequired: true,
      reviewOutcome: "sent_back",
    });

  it("links a task on its workspace's host, and passes over a row that names only a decision", async () => {
    const t = await sentBack();
    await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: t, actor: w.rev.userId });
    await decisionRow(w.cat.userId);
    expect(await sweep()).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    const { html, subject } = sent[0];
    expect(subject).toBe("1 update in Fisqua");
    expect(html).toContain("was sent back to you");
    expect(html).toContain(`href="${HOST}/projects/${w.projectId}"`);
    expect(html).toContain(" · Escritura</a>");
    expect(html).toContain(`<span style="color:#78716C;"> · rev</span>`);
    expect(await sentAt("o-closed")).toBe(NOW);
  });

  it("sends nothing to someone whose only row names a decision", async () => {
    await decisionRow(w.cat.userId);
    expect(await sweep()).toMatchObject({ due: 1, sent: 0, failed: 0 });
    expect(sent).toEqual([]);
    // The row is settled, so the next sweep finds nobody waiting.
    expect(await sentAt("o-closed")).toBe(NOW);
    expect(await sweep()).toMatchObject({ due: 0, sent: 0, failed: 0 });
  });

  it("shows the acting person's pronouns beside their name", async () => {
    await env.DB.prepare("UPDATE users SET pronouns = 'she' WHERE id = ?").bind(w.rev.userId).run();
    const t = await sentBack();
    await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: t, actor: w.rev.userId });
    await sweep();
    expect(sent[0].html).toContain(`<span style="color:#78716C;"> · rev (she/her)</span>`);
  });

  it("uses the kind's card link when the card has one", async () => {
    const kinds = buildRegistry([
      fixtureKind({ card: () => ({ titleKey: "x", params: {}, href: `/description/${w.projectId}/${w.descId}` }) }),
      fixtureAfterKind(),
    ]);
    const t = await sentBack();
    await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: t, actor: w.rev.userId });
    await sweep(kinds);
    expect(sent[0].html).toContain(`href="${HOST}/description/${w.projectId}/${w.descId}"`);
  });

  it("marks an item approved with changes when the task's review outcome is edited", async () => {
    const t = await seedTaskRow({
      projectId: w.projectId,
      originUserId: w.lead.userId,
      subjectId: w.descId,
      assigneeId: w.cat.userId,
      reviewerId: w.rev.userId,
      state: "done",
      reviewRequired: true,
      reviewOutcome: "edited",
      closedAt: NOW - 2000,
    });
    await outboxRow({ userId: w.cat.userId, kind: "task_approved", taskId: t, actor: w.rev.userId });
    await sweep();
    expect(sent[0].html).toContain("> with changes</span>");
  });

  it("collapses two send-backs of one task into one item naming the later reviewer", async () => {
    const t = await sentBack();
    const a = await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: t, actor: w.rev2.userId, at: NOW - 5000 });
    const b = await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: t, actor: w.rev.userId, at: NOW - 9000 });
    await sweep();
    const { html } = sent[0];
    expect(occurrences(html, " · Escritura</a>")).toBe(1);
    expect(html).toContain(" · rev2</span>");
    expect(html).not.toContain(" · rev</span>");
    expect(await sentAt(a)).toBe(NOW);
    expect(await sentAt(b)).toBe(NOW);
  });

  it("drops a task item whose kind is not registered or whose subject does not read, sends the rest and marks every row", async () => {
    const good = await sentBack();
    const unknown = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, kind: "records.retired", assigneeId: w.cat.userId });
    const gone = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId });
    const ids = [
      await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: good, actor: w.rev.userId }),
      await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: unknown, actor: w.lead.userId }),
      await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: gone, actor: w.lead.userId }),
    ];
    expect(await sweep()).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sent[0].subject).toBe("1 update in Fisqua");
    expect(sent[0].html).not.toContain("was assigned to you");
    for (const id of ids) expect(await sentAt(id)).toBe(NOW);
  });

  it("leaves every row pending, decision rows too, when a task's subject read fails", async () => {
    const kinds = buildRegistry([
      fixtureKind({
        readSubject: async () => {
          throw new Error("D1 overloaded");
        },
      }),
      fixtureAfterKind(),
    ]);
    const t = await sentBack();
    await seedHeadingTask({ id: "h-1", name: "Encabezado de prueba", assigneeId: w.cat.userId });
    const ids = [
      await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: t, actor: w.rev.userId }),
      await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: "h-1" }),
    ];
    expect(await sweep(kinds)).toEqual({ due: 1, sent: 0, failed: 1 });
    expect(sent).toEqual([]);
    for (const id of ids) expect(await sentAt(id)).toBeNull();
  });

  it("steps past the rows of items that do not resolve, sending nothing and leaving the recipient's clock", async () => {
    const unknown = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, kind: "records.retired", assigneeId: w.cat.userId });
    const id = await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: unknown, actor: w.lead.userId });
    expect(await sweep()).toEqual({ due: 1, sent: 0, failed: 0 });
    expect(sent).toEqual([]);
    expect(await sentAt(id)).toBe(NOW);
    expect(await env.DB.prepare("SELECT last_digest_at AS t FROM users WHERE id = ?").bind(w.cat.userId).first()).toEqual({ t: null });
  });

  it("fifty unresolvable subjects ahead of one valid assignment do not hold the window: the assignment goes out on the next tick", async () => {
    for (let i = 0; i < 50; i += 1) {
      const gone = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, kind: "records.retired", assigneeId: w.cat.userId });
      await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: gone, actor: w.lead.userId, at: NOW - 10_000 + i });
    }
    const valid = await sentBack();
    const id = await outboxRow({ userId: w.cat.userId, kind: "task_sent_back", taskId: valid, actor: w.rev.userId, at: NOW - 1000 });
    expect(await sweep()).toEqual({ due: 1, sent: 0, failed: 0 });
    expect(await sentAt(id)).toBeNull();
    expect(await sweep()).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(await sentAt(id)).toBe(NOW);
    // Nothing is left to send twice.
    await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.cat.userId).run();
    expect(await sweep()).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("links the account settings only while the recipient's workspace is enabled", async () => {
    // The reader's home workspace is another one than the task's.
    await seedHeadingTask({ id: "h-1", name: "Encabezado de prueba", assigneeId: w.cat.userId });
    await env.DB.prepare("UPDATE users SET tenant_id = ? WHERE id = ?").bind(SECOND_TEST_TENANT_ID, w.cat.userId).run();
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES ('grant-1', ?, ?, 'staff', 1)").bind(w.cat.userId, NEOGRANADINA_FEDERATION_ID).run();
    const slug = (await env.DB.prepare("SELECT slug FROM tenants WHERE id = ?").bind(SECOND_TEST_TENANT_ID).first<{ slug: string }>())!.slug;
    const link = `https://${slug}${HOST_SUFFIX}/configuracion`;
    await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: "h-1" });
    await sweep(TASK_KINDS);
    await env.DB.prepare("UPDATE tenants SET disabled_at = 1 WHERE id = ?").bind(SECOND_TEST_TENANT_ID).run();
    await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(w.cat.userId).run();
    await outboxRow({ userId: w.cat.userId, kind: "task_assigned", taskId: "h-1" });
    await sweep(TASK_KINDS);
    expect(sent.map((m) => m.html.includes(link))).toEqual([true, false]);
    expect(sent[1].html).not.toContain("/configuracion");
  });
});

// @version v0.12.0
