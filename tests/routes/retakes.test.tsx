/**
 * Tests — the retake requests on the Retakes screen
 *
 * This suite drives the Retakes route on the capture world: one volume
 * of three openings, published and split into four pages, where pages 2
 * and 3 are the spread 12. It pins where each kind of request stands and
 * in what order they are listed; what a request's dialog offers, with no
 * gap inside an opening; who may act (403 for anyone who is not an admin
 * of capture work) and what each action writes; the note a request with
 * none is sent with, in the sender's language; the rendered rows, with
 * no action for people who cannot act; and that every string is there in
 * both languages. The dialog itself is mounted in
 * `tests/mounted/retake-dialog.test.tsx`.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, RouterContextProvider } from "react-router";
import resources from "../../app/locales";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { refusalKey } from "../../app/components/capture/retake-dialog";
import type { RetakeRequestRow } from "../../app/lib/capture/retakes.server";
import RetakesPage, { action, loader } from "../../app/routes/_auth.admin.capture.retakes";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { captureWorld, catalogue, deliver, HOST, manifest, person, publish, rows, runOn, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";

const REF = "co-test-001";
let world: CaptureWorld;
let pv: string;
let vol: string;

async function ask(id: string, page: number, problem: string, over: Record<string, unknown> = {}): Promise<void> {
  await insertRow("retake_requests", {
    id, tenant_id: T, volume_id: vol, page_id: `${vol}-p${page}`, problem, requested_by: world.admin.id, requested_at: world.clock.now, ...over,
  });
}
async function entry(id: string, position: number, startPage: number, over: Record<string, unknown> = {}): Promise<void> {
  await insertRow("entries", { id, tenant_id: T, volume_id: vol, position, start_page: startPage, start_y: 0, title: id, created_at: 1, updated_at: 1, ...over });
}

function contextOf(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, { ...world.tenant, digitizationEnabled: true });
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  return ctx;
}
const load = async (user: User = world.admin) =>
  (await loader({ request: new Request(`${HOST}/admin/capture/retakes`), context: contextOf(user), params: {} } as any)) as any;
const requestsOf = async (): Promise<RetakeRequestRow[]> => (await load()).requests;

async function act(fields: Record<string, string>, opts: { user?: User; lang?: string } = {}): Promise<{ status: number; body: unknown }> {
  const request = new Request(`${HOST}/admin/capture/retakes`, {
    method: "POST",
    headers: { "Accept-Language": opts.lang ?? "en" },
    body: new URLSearchParams(fields),
  });
  const context = contextOf(opts.user ?? world.admin);
  let out: any;
  const handled = await i18nextMiddleware({ request: request.clone(), context, params: {} } as any, async () => {
    out = await Promise.resolve(action({ request, context, params: {} } as any)).catch((e) => e);
    return new Response(null);
  });
  void handled;
  if (out instanceof Response) return { status: out.status, body: null };
  if (out instanceof Error) throw out;
  return { status: out.init?.status ?? 200, body: out.data };
}

async function render(requests: RetakeRequestRow[], canManage: boolean, lang: "en" | "es" = "en"): Promise<string> {
  const inst = createInstance();
  await inst.init({ lng: lang, defaultNS: "common", resources, interpolation: { escapeValue: false } } as any);
  const loaderData = { volumes: [], requests, canManage, command: { target: "staging", tenant: "test", actorEmail: "a@example.org" } };
  const Stub = createRoutesStub([{ path: "/", Component: () => <RetakesPage {...({ loaderData, params: {}, matches: [] } as any)} /> }]);
  return renderToStaticMarkup(<I18nextProvider i18n={inst}><Stub initialEntries={["/"]} /></I18nextProvider>).replaceAll("&#x27;", "'");
}

beforeAll(applyMigrations);
beforeEach(async () => {
  world = await captureWorld([REF]);
  pv = (await deliver(world, manifest([volume(REF, { noRejected: true })], "1.9"))).volumeId;
  await writeSet(world, pv, [11, 12, 14].map((id) => ({ captuaRecordId: id, decision: "approved" as const })));
  await publish(world, pv);
  vol = await catalogue(world, pv, 4);
  // The route reads the clock itself; the capture world's stands in for it.
  vi.spyOn(Date, "now").mockImplementation(() => world.clock.now);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("where each request stands", () => {
  it("lists those that wait for an entry first, then by page, each with its state", async () => {
    await ask("blur", 1, "blur");
    await ask("twice", 2, "repeated");
    await ask("queued", 3, "glare", { stage: "queued", kind: "replace" });
    await ask("entry", 4, "missing", { stage: "needs_entry", kind: "insert", inserted_page_ids: JSON.stringify([`${vol}-p4`]) });
    expect((await requestsOf()).map((r) => [r.id, r.kind, r.status, r.captua])).toEqual([
      ["entry", "insert", "needs_entry", true],
      ["blur", "replace", "waiting", true],
      ["twice", null, "not_retakable", true],
      ["queued", "replace", "queued", true],
    ]);
  });

  it("says a volume without a page list cannot be met yet", async () => {
    await ask("q", 1, "blur");
    await env.DB.prepare("DELETE FROM pipeline_published_pages").run();
    expect(await requestsOf()).toMatchObject([{ status: "not_processed", choices: null }]);
    await env.DB.prepare("UPDATE volumes SET description_id = NULL").run();
    expect(await requestsOf()).toMatchObject([{ status: "not_processed", captua: false }]);
  });

  it("follows a request from sent to review, processing and back", async () => {
    const sentAt = world.clock.now;
    await ask("q", 1, "blur", { stage: "sent", kind: "replace", sent_at: sentAt });
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'received', reopened_at = ? WHERE id = ?").bind(sentAt, pv).run();
    const status = async () => (await requestsOf())[0].status;
    expect(await status()).toBe("sent");
    await env.DB.prepare("UPDATE capture_deliveries SET received_at = ? WHERE pipeline_volume_id = ?").bind(sentAt + 1, pv).run();
    expect(await status()).toBe("review");
    world.clock.now += 1000;
    await runOn(world, pv);
    expect(await status()).toBe("processing");
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published', reopened_at = NULL WHERE id = ?").bind(pv).run();
    expect(await status()).toBe("sent");
  });
});

describe("what a dialog offers", () => {
  it("gives the pages around the flagged opening, and no gap inside it", async () => {
    await entry("e1", 0, 1, { end_page: 1, end_y: 1 });
    await entry("e2", 1, 2);
    for (const page of [2, 3]) await ask(`q${page}`, page, "missing");
    for (const { choices } of await requestsOf()) {
      expect(choices!.pages.map((p) => p.position)).toEqual([1, 2, 3, 4]);
      expect(choices!.gaps).toEqual([
        { after: 1, entries: [{ id: "e1", title: "e1", startPage: 1 }, { id: "e2", title: "e2", startPage: 2 }] },
        { after: 3, entries: [{ id: "e2", title: "e2", startPage: 2 }] },
      ]);
    }
  });

  it("offers the place before page 1 only where the image is registered with the command", async () => {
    await ask("q", 1, "missing");
    const gaps = async () => (await requestsOf())[0].choices!.gaps.map((g) => g.after);
    expect(await gaps()).toEqual([1]);
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'file', scanner_id = NULL").run();
    expect(await gaps()).toEqual([0, 1]);
  });

  it("gives a replacement its page and no gap, and an inserted page the entries beside it", async () => {
    await entry("e1", 0, 1, { end_page: 1, end_y: 1 });
    await entry("e2", 1, 4);
    await ask("blur", 1, "blur");
    await ask("placed", 1, "missing", { stage: "needs_entry", kind: "insert", inserted_page_ids: JSON.stringify([`${vol}-p2`, `${vol}-p3`]) });
    const [placed, blur] = await requestsOf();
    expect(blur.choices).toMatchObject({ pages: [{ position: 1 }, { position: 2 }], gaps: [] });
    expect(blur.choices!.pages[0].pageKey).toBe((await rows("SELECT page_key FROM pipeline_published_pages WHERE seq = 1"))[0].page_key);
    expect(placed.choices!.gaps).toMatchObject([{ after: 1, entries: [{ id: "e1" }, { id: "e2" }] }]);
  });
});

describe("acting on a request", () => {
  it("answers 403 to a cataloguer, who still cannot list them, and 400 to an unknown action", async () => {
    await ask("q", 1, "blur");
    const cataloguer = await person({ name: "Test Cataloguer" });
    for (const _action of ["send", "withdraw", "place"]) {
      expect((await act({ _action, requestId: "q" }, { user: cataloguer })).status).toBe(403);
    }
    expect((await act({ _action: "other", requestId: "q" })).status).toBe(400);
    expect(await rows("SELECT state, stage FROM retake_requests")).toEqual([{ state: "open", stage: "waiting" }]);
  });

  it("lists them to someone with a staff grant, who cannot manage them", async () => {
    await ask("q", 1, "blur");
    const seen = await load({ ...(await person({ name: "Test Staff" })), worksInEveryArea: true });
    expect(seen.requests).toHaveLength(1);
    expect(seen.canManage).toBe(false);
    expect((await load()).canManage).toBe(true);
  });

  it("sends a missing page to its gap with its entry, then withdraws it", async () => {
    await entry("e1", 0, 1);
    await ask("q", 1, "missing");
    expect(await act({ _action: "send", requestId: "q", problem: "missing" })).toEqual({ status: 409, body: { ok: false, reason: "gap_required" } });
    expect(await act({ _action: "send", requestId: "q", problem: "missing", gapAfter: "1", pagesRevision: "7", entryId: "e1" })).toEqual({ status: 409, body: { ok: false, reason: "changed" } });
    const [{ pagesRevision }] = await requestsOf();
    expect(await act({ _action: "send", requestId: "q", problem: "missing", gapAfter: "1", pagesRevision: String(pagesRevision), entryId: "e1" })).toEqual({ status: 200, body: { ok: true } });
    // The note Fisqua writes goes to the unit, and is not kept as the request's own.
    expect(await rows("SELECT stage, gap_after, entry_id, note FROM retake_requests")).toEqual([{ stage: "sent", gap_after: 1, entry_id: "e1", note: null }]);
    expect(await rows("SELECT note FROM capture_qc_requests")).toEqual([{ note: "A page is missing after page 1." }]);
    expect(await act({ _action: "withdraw", requestId: "q" })).toEqual({ status: 200, body: { ok: true } });
    expect(await rows("SELECT state FROM retake_requests")).toEqual([{ state: "withdrawn" }]);
  });

  it("says when the cataloguing volume shows another manifest, and sends nothing", async () => {
    await env.DB.prepare("UPDATE volumes SET manifest_url = 'https://elsewhere.example.org/manifest.json' WHERE id = ?").bind(vol).run();
    await ask("q", 1, "blur");
    expect(await act({ _action: "send", requestId: "q", problem: "blur" })).toEqual({ status: 409, body: { ok: false, reason: "cataloguing_volume_differs" } });
    expect(await rows("SELECT stage FROM retake_requests")).toEqual([{ stage: "waiting" }]);
    const line = refusalKey("cataloguing_volume_differs").split(".").reduce((at: any, k) => at[k], resources.en.capture) as unknown as string;
    expect(line).toBe("This volume was added to its project with a different IIIF manifest from the one Fisqua published, so its pages cannot be updated. The request was not sent.");
  });

  it("sends a damaged page with a note in the sender's language, and keeps the request's own", async () => {
    await ask("q1", 1, "damaged");
    await ask("q2", 4, "damaged", { note: "Torn corner" });
    await act({ _action: "send", requestId: "q1", problem: "damaged" }, { lang: "es" });
    await act({ _action: "send", requestId: "q2", problem: "damaged" });
    expect(await rows("SELECT note FROM retake_requests ORDER BY id")).toEqual([{ note: "La página está deteriorada." }, { note: "Torn corner" }]);
  });

  it("gives an inserted page its entry", async () => {
    await entry("e1", 0, 1, { end_page: 1, end_y: 1 });
    await entry("e2", 1, 4);
    await ask("q", 1, "missing", { stage: "needs_entry", kind: "insert", inserted_page_ids: JSON.stringify([`${vol}-p2`, `${vol}-p3`]) });
    expect(await act({ _action: "place", requestId: "q", entryId: "e1" })).toEqual({ status: 409, body: { ok: false, reason: "changed" } });
    expect(await act({ _action: "place", requestId: "q", entryId: "e1", pagesRevision: "0", from: "2", through: "3" })).toEqual({ status: 200, body: { ok: true } });
    expect(await rows("SELECT end_page FROM entries WHERE id = 'e1'")).toEqual([{ end_page: 3 }]);
    expect(await rows("SELECT state FROM retake_requests")).toEqual([{ state: "met" }]);
  });
});

describe("the list", () => {
  const row = (over: Partial<RetakeRequestRow>): RetakeRequestRow => ({
    id: "q", volumeId: "v", referenceCode: REF, volumeName: "Test volume", pagePosition: 3, problem: "blur", note: null, askedBy: "Test Admin",
    askedAt: 1, pagesRevision: 0, outstandingDays: 2, kind: "replace", status: "waiting", captua: true, choices: { pages: [], gaps: [] }, ...over,
  });
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)</g)].map((m) => m[1]);

  it("gives each state its label and its actions", async () => {
    const gap = { after: 1, entries: [{ id: "e", title: "e", startPage: 1 }] };
    for (const [over, label, actions] of [
      [{}, "Open", ["Withdraw", "Meet this request"]],
      [{ status: "not_retakable" }, "A new capture cannot fix this problem. Withdraw the request.", ["Withdraw"]],
      [{ status: "not_processed" }, "This volume's images are not registered in Fisqua, so this request cannot be met yet.", ["Withdraw"]],
      [{ status: "queued" }, "To be sent when the volume is published again", ["Withdraw"]],
      [{ status: "sent" }, "Sent to the scanner", ["Withdraw"]],
      [{ status: "review" }, "New image in review", []],
      [{ status: "processing" }, "Being processed", []],
      [{ status: "needs_entry", choices: { pages: [], gaps: [gap] } }, "The entry chosen for this page was edited or deleted.", ["Choose an entry"]],
      [{ status: "needs_entry", choices: { pages: [], gaps: [{ after: 1, entries: [] }] } }, "Choose an entry", ["Withdraw"]],
    ] as Array<[Partial<RetakeRequestRow>, string, string[]]>) {
      const html = await render([row(over)], true);
      expect(html).toContain(label);
      expect(buttons(html)).toEqual(actions);
      expect(html).not.toContain("madder");
      expect(html.includes("saffron")).toBe(over.status === "needs_entry");
    }
  });

  it("keeps who asked, when and for how long, and shows no action to people who cannot act", async () => {
    const html = await render([row({})], false);
    for (const text of ["Asked by", "Asked", "Outstanding", "State", "Test Admin", "Open"]) expect(html).toContain(text);
    expect(buttons(html)).toEqual([]);
  });

  it("tells only people who can manage requests to meet or withdraw them", async () => {
    const rowsShown = [row({ status: "not_retakable" })];
    const managed = await render(rowsShown, true);
    const seen = await render(rowsShown, false);
    for (const html of [managed, seen]) {
      expect(html).toContain("where someone asked for a new image.");
      expect(html).toContain("A new capture cannot fix this problem.");
    }
    for (const instruction of ["Meet each request here", "Withdraw the request."]) {
      expect(managed).toContain(instruction);
      expect(seen).not.toContain(instruction);
    }
  });

  it("has every string in both languages", () => {
    const en = resources.en.capture.retakes as Record<string, string>;
    const es = resources.es.capture.retakes as Record<string, string>;
    // Spanish has a further plural form, `_many`.
    expect(Object.keys(es).filter((k) => !k.endsWith("_many")).sort()).toEqual(Object.keys(en).sort());
    const own = Object.keys(en).slice(Object.keys(en).indexOf("meet"), Object.keys(en).indexOf("note_missing") + 1);
    expect(own.length).toBeGreaterThan(25);
    for (const key of own) expect(es[key], key).not.toBe(en[key]);
  });
});

// @version v0.12.0
