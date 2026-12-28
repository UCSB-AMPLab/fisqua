/**
 * Tests — one count of D1 queries for the fifteen-minute cron
 *
 * This suite drives the Worker's sweeps (`runSweeps`, `workers/app.ts`)
 * through one counted D1 binding (`countInvocationQueries`) and pins
 * that the notification sweep takes as its budget what the steps before
 * it left of the invocation's 1,000 queries:
 *
 *   - with the count fresh, every due recipient gets their digest, and
 *     the invocation stays under the limit;
 *   - with most of the count spent before the sweep, the invocation
 *     still stays under the limit, and the recipients past it keep their
 *     rows pending;
 *   - with the count all but spent, the sweep does not start;
 *   - the capture QC sweep files pending reviews with the count fresh,
 *     and with most of the count spent stops before a filing that could
 *     pass it, leaving the rest for the next run;
 *   - through the Resend transport, a 4xx rejection puts the digests
 *     back and a 5xx keeps them claimed, each request carrying its
 *     claim's idempotency key (`fetch` is stubbed).
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedHeadingTask } from "../helpers/waiting-tasks";
import { countInvocationQueries, INVOCATION_QUERY_LIMIT, INVOCATION_QUERY_MARGIN } from "../../app/lib/invocation-queries.server";
import { captureWorld, deliver, manifest, volume } from "../helpers/capture-world";
import { QC_FILING_MAX_QUERIES } from "../../app/lib/capture/qc-tasks.server";

const QC_CODES = Array.from({ length: 6 }, (_, i) => `co-test-${String(i + 1).padStart(3, "0")}`);

/** Deliveries waiting for their capture QC review, as the registration command leaves them. */
async function seedPendingQc(): Promise<void> {
  const world = await captureWorld(QC_CODES);
  for (const code of QC_CODES) await deliver(world, manifest([volume(code)]));
}
const qcTasks = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'capture.qc'").first<{ n: number }>())!.n;

const RECIPIENTS = 3;

async function seedPending(): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < RECIPIENTS; i += 1) {
    const user = await createTestUser();
    await env.DB.prepare("UPDATE users SET digest_frequency = 'hourly', last_digest_at = NULL, locale = 'en' WHERE id = ?").bind(user.id).run();
    await seedHeadingTask({ id: `t-${i}`, name: `Persona ${i}`, assigneeId: user.id });
    await env.DB.prepare("INSERT INTO notification_outbox (id, user_id, kind, task_id, created_at) VALUES (?, ?, 'task_assigned', ?, 1)").bind(`o-${i}`, user.id, `t-${i}`).run();
    ids.push(user.id);
  }
  return ids;
}

const pending = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE sent_at IS NULL").first<{ n: number }>())!.n;

describe("the cron's sweeps share one count of queries", () => {
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  const sweeps = async (spentBefore: number) => {
    const { runSweeps } = await import("../../workers/app");
    const counter = countInvocationQueries(env.DB);
    // Statements the steps before the sweep would have prepared.
    for (let i = 0; i < spentBefore; i += 1) counter.d1.prepare("SELECT 1");
    const sent: string[] = [];
    await runSweeps({ ...env } as any, { counter, sendEmail: async (to) => void sent.push(to) });
    return { counter, sent };
  };

  it("with the count fresh, every due recipient gets their digest, under the limit", async () => {
    await seedPending();
    const { counter, sent } = await sweeps(0);
    expect(sent).toHaveLength(RECIPIENTS);
    expect(await pending()).toBe(0);
    expect(counter.used()).toBeLessThanOrEqual(INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN);
  });

  it("with most of the count spent before it, the sweep stays under the limit and leaves the rest pending", async () => {
    await seedPending();
    const before = INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN - 45;
    const { counter, sent } = await sweeps(before);
    expect(counter.used()).toBeLessThanOrEqual(INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(RECIPIENTS);
    expect(await pending()).toBe(RECIPIENTS - sent.length);
  });

  it("with the count all but spent, the sweep does not start", async () => {
    await seedPending();
    const { counter, sent } = await sweeps(INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN - 1);
    expect(sent).toEqual([]);
    expect(await pending()).toBe(RECIPIENTS);
    // The steps before the sweep read a little more, inside the margin.
    expect(counter.used()).toBeLessThanOrEqual(INVOCATION_QUERY_LIMIT);
  });

  it("files pending capture QC reviews with the count fresh, under the limit", async () => {
    await seedPendingQc();
    expect(await qcTasks()).toBe(0);
    await seedPending();
    const { counter, sent } = await sweeps(0);
    expect(await qcTasks()).toBe(QC_CODES.length);
    expect(sent).toHaveLength(RECIPIENTS);
    expect(counter.used()).toBeLessThanOrEqual(INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN);
  });

  it("stops the capture QC sweep before a filing that could pass the count", async () => {
    await seedPendingQc();
    // Room for two filings at most after the steps before it.
    const spent = INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN - 2 * QC_FILING_MAX_QUERIES - 1;
    const { counter } = await sweeps(spent);
    const filed = await qcTasks();
    expect(filed).toBeGreaterThan(0);
    expect(filed).toBeLessThan(QC_CODES.length);
    expect(counter.used()).toBeLessThanOrEqual(INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN);
  });

  it("through the Resend transport, puts back a digest rejected with a 4xx and keeps one whose outcome is unknown, each sent with its claim's key", async () => {
    await seedPending();
    const calls: Array<{ key: string | null }> = [];
    const answer = { status: 422, body: JSON.stringify({ name: "validation_error", statusCode: 422, message: "Invalid `to` field." }) };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      calls.push({ key: new Headers((init as RequestInit)?.headers).get("Idempotency-Key") });
      return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
    });
    try {
      const { runSweeps } = await import("../../workers/app");
      await runSweeps({ ...env, RESEND_API_KEY: "re_test" } as any);
      // Rejected for good: every digest goes back to pending.
      expect(calls).toHaveLength(RECIPIENTS);
      expect(calls.every((c) => c.key !== null && c.key.startsWith("digest/"))).toBe(true);
      expect(await pending()).toBe(RECIPIENTS);
      // A 5xx: the outcome is unknown, so the claims stand.
      answer.status = 500;
      answer.body = JSON.stringify({ name: "internal_server_error", statusCode: 500, message: "boom" });
      calls.length = 0;
      await runSweeps({ ...env, RESEND_API_KEY: "re_test" } as any);
      expect(calls).toHaveLength(RECIPIENTS);
      expect(await pending()).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// @version v0.12.0
