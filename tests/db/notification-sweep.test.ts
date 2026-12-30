/**
 * Tests — notification sweep and digest rendering
 *
 * This suite covers `app/lib/notification-sweep.server.ts` and its digest
 * rendering end to end against a real D1 binding: who the sweep considers
 * due, how many emails a pile of pending outbox rows collapses into, what
 * the links and labels in those emails say, and what happens when the mail
 * transport fails: the digest is marked before it is sent, so a sweep
 * running meanwhile sends it no second time; a digest the provider
 * rejects has its rows and the recipient's clock put back as they were;
 * and one whose outcome is unknown stays claimed, sent under its claim's
 * idempotency key.
 *
 * The transport is a captured fake — an array of `{to, subject, html}`
 * the assertions read back — so nothing here touches the network and
 * the rendered body can be inspected directly. That is how the
 * escaping, locale, and grouping cases are checked: not by trusting the
 * renderer's contract, but by reading the HTML the recipient would get.
 *
 * The digest's language follows the rule every email follows: the
 * recipient's saved locale, then their workspace's default language,
 * then Spanish (the cron has no request to take a language from).
 *
 * FIXTURES sit inside the Neogranadina federation seeded by
 * `cleanDatabase()`: the lead tenant (`neogranadina`) plus one member
 * (`sweep-member`), whose tasks the notices name
 * (`tests/helpers/waiting-tasks.ts`).
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { seedHeadingTask, seedPairTask } from "../helpers/waiting-tasks";
import { NEOGRANADINA_FEDERATION_ID } from "../../app/lib/tenant";
import { DigestRejected, runNotificationSweep } from "../../app/lib/notification-sweep.server";
import type { AppConfig } from "../../app/lib/config.server";

const MEMBER_TENANT_ID = "5a5a0000-0000-4000-8000-00000000000a";
const MEMBER_TENANT_SLUG = "sweep-member";

const HOST_SUFFIX = ".fisqua.test";
const APP_CONFIG: AppConfig = {
  appName: "Fisqua",
  senderEmail: "noreply@example.test",
};

const HOUR = 3_600_000;
const DAY = 86_400_000;

async function seedMemberTenant(): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO tenants (id, slug, name, kind, descriptive_standard, status, " +
      "crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, " +
      "quota_storage_bytes, federation_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  )
    .bind(
      MEMBER_TENANT_ID,
      MEMBER_TENANT_SLUG,
      "Sweep Member",
      "tenant",
      "isadg",
      "active",
      0,
      1,
      0,
      0,
      null,
      NEOGRANADINA_FEDERATION_ID,
      now,
      now,
    )
    .run();
}

async function seedUser(opts: {
  id: string;
  tenantId?: string;
  digestFrequency?: string;
  lastDigestAt?: number | null;
  locale?: "en" | "es" | null;
}): Promise<string> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO users (id, tenant_id, email, is_admin, digest_frequency, last_digest_at, locale, created_at, updated_at) " +
      "VALUES (?,?,?,?,?,?,?,?,?)",
  )
    .bind(
      opts.id,
      opts.tenantId ?? MEMBER_TENANT_ID,
      `${opts.id}@test.local`,
      1,
      opts.digestFrequency ?? "hourly",
      opts.lastDigestAt ?? null,
      opts.locale ?? null,
      now,
      now,
    )
    .run();
  return `${opts.id}@test.local`;
}

async function seedEntity(id: string, displayName: string): Promise<void> {
  const db = drizzle(env.DB, { schema });
  const now = Date.now();
  await db.insert(schema.entities).values({
    id,
    federationId: NEOGRANADINA_FEDERATION_ID,
    tenantId: MEMBER_TENANT_ID,
    displayName,
    sortName: displayName,
    entityType: "person",
    createdAt: now,
    updatedAt: now,
  });
}

async function seedOutbox(opts: {
  id: string;
  userId: string;
  kind: "task_assigned" | "task_comment";
  taskId: string;
  createdAt?: number;
}): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at, sent_at) " +
      "VALUES (?,?,?,?,?,?,?)",
  )
    .bind(
      opts.id,
      opts.userId,
      opts.kind,
      opts.taskId,
      null,
      opts.createdAt ?? Date.now(),
      null,
    )
    .run();
}

type SentMail = { to: string; subject: string; html: string };

function capturingSender(sink: SentMail[]) {
  return async (to: string, subject: string, html: string) => {
    sink.push({ to, subject, html });
  };
}

async function outboxRow(id: string) {
  const db = drizzle(env.DB, { schema });
  return db
    .select()
    .from(schema.notificationOutbox)
    .where(eq(schema.notificationOutbox.id, id))
    .get();
}

async function userRow(id: string) {
  const db = drizzle(env.DB, { schema });
  return db.select().from(schema.users).where(eq(schema.users.id, id)).get();
}

describe("notification sweep", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    await seedMemberTenant();
  });

  // -------------------------------------------------------------------
  // 1-3. Due-ness
  // -------------------------------------------------------------------

  it("sends a first digest to an hourly recipient who has never had one", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    const email = await seedUser({ id: "u-1", lastDigestAt: null });
    await seedHeadingTask({ id: "t-1", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-1",
      userId: "u-1",
      kind: "task_assigned",
      taskId: "t-1",
    });

    const sink: SentMail[] = [];
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    expect(counts).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sink).toHaveLength(1);
    expect(sink[0].to).toBe(email);
    expect(sink[0].html).toContain(
      `https://${MEMBER_TENANT_SLUG}${HOST_SUFFIX}/tareas/t-1`,
    );
    expect(sink[0].html).toContain("Encabezado de prueba");
    // The account link goes to the recipient's own workspace.
    expect(sink[0].html).toContain(
      `https://${MEMBER_TENANT_SLUG}${HOST_SUFFIX}/configuracion`,
    );

    expect((await outboxRow("o-1"))?.sentAt).toBe(now);
    expect((await userRow("u-1"))?.lastDigestAt).toBe(now);
  });

  it("leaves an hourly recipient alone ten minutes after their last digest", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-2", lastDigestAt: now - 10 * 60_000 });
    await seedHeadingTask({ id: "t-2", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-2",
      userId: "u-2",
      kind: "task_assigned",
      taskId: "t-2",
    });

    const sink: SentMail[] = [];
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    expect(counts).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(sink).toHaveLength(0);
    expect((await outboxRow("o-2"))?.sentAt).toBeNull();
    expect((await userRow("u-2"))?.lastDigestAt).toBe(now - 10 * 60_000);
  });

  it("holds a weekly recipient at six days and releases them at eight", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({
      id: "u-3",
      digestFrequency: "weekly",
      lastDigestAt: now - 6 * DAY,
    });
    await seedHeadingTask({ id: "t-3", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-3",
      userId: "u-3",
      kind: "task_assigned",
      taskId: "t-3",
    });

    const early: SentMail[] = [];
    expect(
      await runNotificationSweep(db, {
        now,
        hostSuffix: HOST_SUFFIX,
        appConfig: APP_CONFIG,
        sendEmail: capturingSender(early),
      }),
    ).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(early).toHaveLength(0);

    const late: SentMail[] = [];
    expect(
      await runNotificationSweep(db, {
        now: now + 2 * DAY,
        hostSuffix: HOST_SUFFIX,
        appConfig: APP_CONFIG,
        sendEmail: capturingSender(late),
      }),
    ).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(late).toHaveLength(1);
  });

  it("holds a 15min recipient at ten minutes and releases them at twenty", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({
      id: "u-4",
      digestFrequency: "15min",
      lastDigestAt: now - 10 * 60_000,
    });
    await seedHeadingTask({ id: "t-4", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-4",
      userId: "u-4",
      kind: "task_comment",
      taskId: "t-4",
    });

    const early: SentMail[] = [];
    expect(
      await runNotificationSweep(db, {
        now,
        hostSuffix: HOST_SUFFIX,
        appConfig: APP_CONFIG,
        sendEmail: capturingSender(early),
      }),
    ).toEqual({ due: 0, sent: 0, failed: 0 });

    const late: SentMail[] = [];
    expect(
      await runNotificationSweep(db, {
        now: now + 10 * 60_000,
        hostSuffix: HOST_SUFFIX,
        appConfig: APP_CONFIG,
        sendEmail: capturingSender(late),
      }),
    ).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(late).toHaveLength(1);
  });

  // -------------------------------------------------------------------
  // 4. Coalescing
  // -------------------------------------------------------------------

  it("collapses three pending rows into one email with two items", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-5", lastDigestAt: null });
    await seedHeadingTask({ id: "t-5a", name: "Comentada", tenantId: MEMBER_TENANT_ID });
    await seedHeadingTask({ id: "t-5b", name: "Resuelta", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-5a",
      userId: "u-5",
      kind: "task_comment",
      taskId: "t-5a",
    });
    await seedOutbox({
      id: "o-5b",
      userId: "u-5",
      kind: "task_comment",
      taskId: "t-5a",
    });
    await seedOutbox({
      id: "o-5c",
      userId: "u-5",
      kind: "task_assigned",
      taskId: "t-5b",
    });

    const sink: SentMail[] = [];
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    expect(counts).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sink).toHaveLength(1);
    // Two items, not three: the duplicate comment row collapses.
    expect(sink[0].subject).toBe("2 novedades en Fisqua");
    expect(sink[0].html.match(/<li[\s>]/g)).toHaveLength(2);
    expect(sink[0].html).toContain("Te asignaron 1 tarea");
    expect(sink[0].html).toContain(
      "Hay comentarios nuevos en 1 tarea en la que participas",
    );
    expect(sink[0].html).toContain("Comentada");
    expect(sink[0].html).toContain("Resuelta");

    for (const id of ["o-5a", "o-5b", "o-5c"]) {
      expect((await outboxRow(id))?.sentAt).toBe(now);
    }
  });

  // -------------------------------------------------------------------
  // 5. Locale
  // -------------------------------------------------------------------

  it("renders in English for an en recipient and Spanish when locale is null", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-6en", locale: "en" });
    await seedUser({ id: "u-6es", locale: null });
    await seedHeadingTask({ id: "t-6", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-6en",
      userId: "u-6en",
      kind: "task_assigned",
      taskId: "t-6",
    });
    await seedOutbox({
      id: "o-6es",
      userId: "u-6es",
      kind: "task_assigned",
      taskId: "t-6",
    });

    const sink: SentMail[] = [];
    await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    const english = sink.find((m) => m.to === "u-6en@test.local");
    const spanish = sink.find((m) => m.to === "u-6es@test.local");
    expect(english?.subject).toBe("1 update in Fisqua");
    expect(english?.html).toContain("1 task was assigned to you");
    expect(spanish?.subject).toBe("1 novedad en Fisqua");
    expect(spanish?.html).toContain("Te asignaron 1 tarea");
  });

  it("renders in the workspace default when the recipient has no saved locale", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await env.DB.prepare("UPDATE tenants SET default_locale = 'en' WHERE id = ?")
      .bind(MEMBER_TENANT_ID)
      .run();
    try {
      await seedUser({ id: "u-6ws", locale: null });
      await seedUser({ id: "u-6own", locale: "es" });
      await seedHeadingTask({ id: "t-6ws", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
      await seedOutbox({
        id: "o-6ws",
        userId: "u-6ws",
        kind: "task_assigned",
        taskId: "t-6ws",
      });
      await seedOutbox({
        id: "o-6own",
        userId: "u-6own",
        kind: "task_assigned",
        taskId: "t-6ws",
      });

      const sink: SentMail[] = [];
      await runNotificationSweep(db, {
        now,
        hostSuffix: HOST_SUFFIX,
        appConfig: APP_CONFIG,
        sendEmail: capturingSender(sink),
      });

      const workspace = sink.find((m) => m.to === "u-6ws@test.local");
      const own = sink.find((m) => m.to === "u-6own@test.local");
      expect(workspace?.subject).toBe("1 update in Fisqua");
      expect(workspace?.html).toContain('<html lang="en">');
      expect(own?.subject).toBe("1 novedad en Fisqua");
      expect(own?.html).toContain('<html lang="es">');
    } finally {
      await env.DB.prepare("UPDATE tenants SET default_locale = NULL WHERE id = ?")
        .bind(MEMBER_TENANT_ID)
        .run();
    }
  });

  // -------------------------------------------------------------------
  // 6. Transport failure
  // -------------------------------------------------------------------

  it("leaves nothing marked when the provider rejects the digest and delivers on the next sweep", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-7", lastDigestAt: null });
    await seedHeadingTask({ id: "t-7", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-7",
      userId: "u-7",
      kind: "task_assigned",
      taskId: "t-7",
    });

    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: async () => {
        throw new DigestRejected("provider rejected");
      },
    });
    expect(counts).toEqual({ due: 1, sent: 0, failed: 1 });
    expect((await outboxRow("o-7"))?.sentAt).toBeNull();
    expect((await userRow("u-7"))?.lastDigestAt).toBeNull();

    const sink: SentMail[] = [];
    const retry = await runNotificationSweep(db, {
      now: now + HOUR,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });
    expect(retry).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(sink).toHaveLength(1);
    expect((await outboxRow("o-7"))?.sentAt).toBe(now + HOUR);
    expect((await userRow("u-7"))?.lastDigestAt).toBe(now + HOUR);
  });

  it("marks the digest before it is sent, so a sweep running meanwhile sends it no second time", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-7b", lastDigestAt: now - 2 * HOUR });
    await seedHeadingTask({ id: "t-7b", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({ id: "o-7b", userId: "u-7b", kind: "task_assigned", taskId: "t-7b" });
    const sink: SentMail[] = [];
    let during: Awaited<ReturnType<typeof runNotificationSweep>> | null = null;
    let markedWhenSent: number | null | undefined;
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: async (to, subject, html) => {
        markedWhenSent = (await outboxRow("o-7b"))?.sentAt;
        // Another sweep, as an overlapping cron tick would run it.
        during = await runNotificationSweep(db, { now: now + 1, hostSuffix: HOST_SUFFIX, appConfig: APP_CONFIG, sendEmail: capturingSender(sink) });
        sink.push({ to, subject, html } as SentMail);
      },
    });
    expect(counts).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(markedWhenSent).toBe(now);
    expect(during).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(sink).toHaveLength(1);
  });

  it("puts a refused digest's rows and the recipient's clock back as they were", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-7c", lastDigestAt: now - 2 * HOUR });
    await seedHeadingTask({ id: "t-7c", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({ id: "o-7c", userId: "u-7c", kind: "task_assigned", taskId: "t-7c" });
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: async () => {
        throw new DigestRejected("provider rejected");
      },
    });
    expect(counts).toEqual({ due: 1, sent: 0, failed: 1 });
    expect((await outboxRow("o-7c"))?.sentAt).toBeNull();
    expect((await userRow("u-7c"))?.lastDigestAt).toBe(now - 2 * HOUR);
  });

  it("keeps a digest claimed when the send's outcome is unknown, and names the claim in the idempotency key", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-7d", lastDigestAt: now - 2 * HOUR });
    await seedHeadingTask({ id: "t-7d", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({ id: "o-7d", userId: "u-7d", kind: "task_assigned", taskId: "t-7d" });
    const keys: Array<string | undefined> = [];
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: async (_to, _subject, _html, options) => {
        keys.push(options?.idempotencyKey);
        // No answer, a 5xx, or an answer that does not read.
        throw new Error("network");
      },
    });
    expect(counts).toEqual({ due: 1, sent: 0, failed: 1 });
    expect(keys).toEqual([`digest/u-7d/${now}`]);
    // The message may have gone: nothing is put back, and the next sweep sends nothing again.
    expect((await outboxRow("o-7d"))?.sentAt).toBe(now);
    expect((await userRow("u-7d"))?.lastDigestAt).toBe(now);
    const sink: SentMail[] = [];
    expect(await runNotificationSweep(db, { now: now + 2 * HOUR, hostSuffix: HOST_SUFFIX, appConfig: APP_CONFIG, sendEmail: capturingSender(sink) })).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(sink).toEqual([]);
  });

  // -------------------------------------------------------------------
  // 7-8. Labels and URLs
  // -------------------------------------------------------------------

  it("names both records of a possible duplicate and links its task", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-8" });
    await seedEntity("e-8a", "Bogotá");
    await seedEntity("e-8b", "Santafé");
    await seedPairTask({
      id: "t-8",
      tenantId: MEMBER_TENANT_ID,
      pair: ["e-8a", "e-8b"],
    });
    await seedOutbox({
      id: "o-8",
      userId: "u-8",
      kind: "task_comment",
      taskId: "t-8",
    });

    const sink: SentMail[] = [];
    await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    expect(sink).toHaveLength(1);
    expect(sink[0].html).toContain(
      `https://${MEMBER_TENANT_SLUG}${HOST_SUFFIX}/tareas/t-8`,
    );
    expect(sink[0].html).toContain("Bogotá · Santafé");
  });

  // -------------------------------------------------------------------
  // 9. Preference is prospective
  // -------------------------------------------------------------------

  it("skips an off recipient and leaves a stray pending row untouched", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-10", digestFrequency: "off", lastDigestAt: null });
    await seedHeadingTask({ id: "t-10", name: "Encabezado de prueba", tenantId: MEMBER_TENANT_ID });
    await seedOutbox({
      id: "o-10",
      userId: "u-10",
      kind: "task_assigned",
      taskId: "t-10",
    });

    const sink: SentMail[] = [];
    const counts = await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    expect(counts).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(sink).toHaveLength(0);
    expect((await outboxRow("o-10"))?.sentAt).toBeNull();
    expect((await userRow("u-10"))?.lastDigestAt).toBeNull();
  });

  // -------------------------------------------------------------------
  // 10. Escaping
  // -------------------------------------------------------------------

  it("escapes markup in an archival display name", async () => {
    const db = drizzle(env.DB, { schema });
    const now = 1_800_000_000_000;
    await seedUser({ id: "u-11" });
    await seedEntity("e-11a", "Tunja <b>&");
    await seedEntity("e-11b", "Tunxa");
    await seedPairTask({
      id: "t-11",
      tenantId: MEMBER_TENANT_ID,
      pair: ["e-11a", "e-11b"],
    });
    await seedOutbox({
      id: "o-11",
      userId: "u-11",
      kind: "task_comment",
      taskId: "t-11",
    });

    const sink: SentMail[] = [];
    await runNotificationSweep(db, {
      now,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: capturingSender(sink),
    });

    expect(sink).toHaveLength(1);
    expect(sink[0].html).toContain("Tunja &lt;b&gt;&amp; · Tunxa");
    expect(sink[0].html).not.toContain("<b>");
  });
});

// @version v0.12.0
