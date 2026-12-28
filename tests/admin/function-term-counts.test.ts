/**
 * Tests — one meaning for a function term's stored entity count
 *
 * A function term belongs to the federation, and `entity_count` is the
 * number of entities in the federation whose primary function it is,
 * whichever workspace owns them. This suite pins, against the test D1,
 * that every writer of the count leaves that number, with a federation
 * of two workspaces that each own an entity on the term:
 *
 *   - a new entity created on the entity form;
 *   - a merge and a split on the function's page;
 *   - a merge in the vocabulary review;
 *   - a merge in the vocabulary review that leaves another workspace's
 *     entity on the source: source 1, target 1;
 *   - a deletion on the entity page;
 *   - and a new entity whose creation an editor save lands in the middle
 *     of, before the creation's batch: the count ends right.
 *
 * It also pins that a term of another federation is neither recounted
 * (`composeTermCounts`) nor merged by the vocabulary review, which
 * answers `conflict` for it as for a missing term; that a stale review merge of a pair already merged
 * the other way answers `conflict`, read before the batch or landing
 * before it, and leaves no circle; and that a deletion whose record
 * changed owner since the read answers `conflict` and writes nothing.
 * The function page answers `conflict` for an identical, missing or
 * foreign term; and a save or deprecation from a function page or list
 * read before a merge or ruling on the term answers `conflict` and
 * writes nothing, including a merge in the same second as the save. On
 * the function page, such a conflict on a term merged since sends the
 * person to the survivor with `?conflict=1`, which the loader keeps
 * across a chain of merges, carrying only the literal 1. A save carries
 * the fields its form loaded and is refused when any of them was written
 * since, a rename in the same second included, but not after a recount;
 * the edit form is keyed to the term and those fields. A split is refused,
 * with no term made, when its source was merged or ruled on since, or an
 * entity it was confirmed for left the source, before its batch or
 * during it.
 *
 * A merge from the function page carries the source's status as the
 * page showed it and the target's as its search showed it, and is
 * refused when either changed, before its batch or during it, or when
 * the target is not approved; its redirects to a survivor replace the
 * merged term's entry in the history. "Select all" merges or splits
 * every entity on the term, 26 or 130, but the rows unticked after it,
 * and is refused when their number is no longer the one shown, when an
 * excluded entity left the term, or when the exclusion list is longer
 * than the dialog could send, measured in UTF-8 bytes. A split with no entity chosen is refused
 * and makes no term. The list's inline rename is refused for a term
 * renamed, merged or deprecated since it was opened; the review's
 * approval for a proposal renamed since; and a reason given with a
 * ruling is appended to the notes the term holds then. Submissions that
 * are not about these checks carry the state read just before
 * (`asShown`).
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as FED, DEFAULT_TEST_TENANT_ID as OWN } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { personFields, seedCitedDescription } from "../helpers/cited-description";
import { racingDb } from "../helpers/racing-d1";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { AHR_TENANT_ID as OTHER } from "../../app/lib/tenant";
import { drizzle } from "drizzle-orm/d1";
import { composeTermCounts } from "../../app/lib/function-term.server";
import { action as ENTITY_NEW } from "../../app/routes/_auth.admin.entities.new";
import { action as ENTITY_PAGE } from "../../app/routes/_auth.admin.entities.$id";
import { action as FUNCTION_PAGE, loader as FUNCTION_PAGE_LOADER, editFormKey, editableSnapshot, parseSelection } from "../../app/routes/_auth.admin.vocabularies.functions.$id";
import { action as FUNCTION_LIST } from "../../app/routes/_auth.admin.vocabularies.functions";
import { action as REVIEW } from "../../app/routes/_auth.admin.decisions.vocabulary";
import { asShown } from "../helpers/vocabulary-shown";

let admin: User;

async function post(action: (args: any) => Promise<unknown>, params: Record<string, string>, given: Record<string, string>, DB: D1Database = env.DB): Promise<any> {
  // The state the page showed, read just now, unless the test gives it (`asShown`).
  const surface = action === FUNCTION_PAGE ? "function-page" : action === FUNCTION_LIST ? "function-list" : action === REVIEW ? "review" : null;
  const fields = surface ? await asShown(env.DB, surface, params.id, given) : given;
  const ctx: any = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: OWN, authoritiesEnabled: true }));
  ctx.cloudflare = { env: { ...env, DB } };
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/admin/x", { method: "POST", body: new URLSearchParams(fields), headers: { "Content-Type": "application/x-www-form-urlencoded" } }),
      context: ctx,
      params,
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}


/** The function page's loader for `id`, at `search`; a thrown Response is returned. */
async function load(id: string, search: string): Promise<unknown> {
  const ctx: any = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: OWN, authoritiesEnabled: true }));
  ctx.cloudflare = { env };
  try {
    return await FUNCTION_PAGE_LOADER({ request: new Request(`http://neogranadina.fisqua.test/admin/vocabularies/functions/${id}${search}`), context: ctx, params: { id } } as any);
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const term = (id: string, canonical: string, status = "approved") =>
  env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 1, 1)").bind(id, FED, canonical, status).run();
/** An entity owned by `tenantId` whose primary function is `termId`. */
const onTerm = (id: string, tenantId: string, termId: string, office: string) =>
  env.DB.prepare("INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, primary_function, primary_function_id, name_variants, legacy_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'person', ?, ?, '[]', '[]', 1, 1)")
    .bind(id, FED, tenantId, `ne-${id}`, `Persona ${id}`, `Persona ${id}`, office, termId)
    .run();
const countOf = async (id: string) => (await env.DB.prepare("SELECT entity_count AS n FROM vocabulary_terms WHERE id = ?").bind(id).first<{ n: number }>())!.n;

describe("a function term's stored entity count", () => {
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'ahr', 'Archivo de prueba', 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
    )
      .bind(OTHER, FED, now, now)
      .run();
    admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true, tenantId: OWN });
    await term("t-src", "notario");
    await term("t-tgt", "escribano");
  });

  it("counts both workspaces' entities when the entity form creates one on the term", async () => {
    await seedCitedDescription();
    await onTerm("e1", OTHER, "t-tgt", "escribano");
    const res = await post(ENTITY_NEW, {}, { _action: "create", displayName: "Pedro Pérez", sortName: "Pérez, Pedro", entityType: "person", ...personFields("Pérez", "Pedro", "escribano") });
    expect(res).toBeInstanceOf(Response);
    expect(await countOf("t-tgt")).toBe(2);
  });

  it("counts both workspaces' entities after a merge on the function's page", async () => {
    await onTerm("e1", OWN, "t-src", "notario");
    await onTerm("e2", OTHER, "t-tgt", "escribano");
    expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: JSON.stringify(["e1"]) })).toBeInstanceOf(Response);
    expect(await countOf("t-tgt")).toBe(2);
    expect(await countOf("t-src")).toBe(0);
  });

  it("counts both workspaces' entities after a split on the function's page", async () => {
    await onTerm("e1", OWN, "t-src", "notario");
    await onTerm("e2", OWN, "t-src", "notario");
    await onTerm("e3", OTHER, "t-src", "notario");
    const res = await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "split", newName: "notario de número", linkIds: JSON.stringify(["e1"]), statusAsRead: "approved" });
    expect(res).toBeInstanceOf(Response);
    const newId = (res as Response).headers.get("Location")!.split("/").pop()!;
    expect(await countOf("t-src")).toBe(2);
    expect(await countOf(newId)).toBe(1);
  });

  it("counts both workspaces' entities after a merge in the vocabulary review", async () => {
    await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
    await onTerm("e1", OWN, "t-src", "notario");
    await onTerm("e2", OTHER, "t-tgt", "escribano");
    await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt", reason: "mismo oficio" });
    expect(await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = 'e1'").first()).toEqual({ t: "t-tgt" });
    expect(await countOf("t-tgt")).toBe(2);
  });

  it("leaves another workspace's entity counted on the source after a review merge", async () => {
    await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
    await onTerm("e1", OWN, "t-src", "notario");
    await onTerm("e2", OTHER, "t-src", "notario");
    await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt", reason: "mismo oficio" });
    expect(await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = 'e2'").first()).toEqual({ t: "t-src" });
    expect(await countOf("t-src")).toBe(1);
    expect(await countOf("t-tgt")).toBe(1);
  });

  const farTerm = async () => {
    await env.DB.prepare("INSERT INTO federations (id, slug, name, lead_tenant_id, created_at) VALUES ('f-far', 'far', 'Far', ?, 1)").bind(OWN).run();
    await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES ('t-far', 'f-far', 'escribano', 'approved', 5, 1, 1)").run();
  };

  it("recounts no term of another federation", async () => {
    await farTerm();
    await drizzle(env.DB).batch(composeTermCounts(drizzle(env.DB), FED, ["t-far"], 9) as any);
    expect(await env.DB.prepare("SELECT entity_count AS n, updated_at AS u FROM vocabulary_terms WHERE id = 't-far'").first()).toEqual({ n: 5, u: 1 });
  });

  it("merges no term of another federation in the vocabulary review", async () => {
    await farTerm();
    await onTerm("e1", OWN, "t-src", "notario");
    await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
    for (const [sourceId, targetId] of [["t-src", "t-far"], ["t-far", "t-tgt"], ["t-src", "t-gone"]]) {
      // Answered on the page's banner, not as a page of its own.
      expect(await post(REVIEW, {}, { _action: "merge", sourceId, targetId })).toEqual({ ok: false, error: "conflict" });
    }
    expect(await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = 'e1'").first()).toEqual({ t: "t-src" });
    expect(await env.DB.prepare("SELECT entity_count AS n, updated_at AS u, merged_into AS m FROM vocabulary_terms WHERE id = 't-far'").first()).toEqual({ n: 5, u: 1, m: null });
    expect(await env.DB.prepare("SELECT merged_into AS m FROM vocabulary_terms WHERE id = 't-src'").first()).toEqual({ m: null });
  });

  describe("a stale review merge of a pair merged the other way", () => {
    beforeEach(async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
      await onTerm("e2", OWN, "t-tgt", "escribano");
    });
    const states = async () => (await env.DB.prepare("SELECT id, status, merged_into AS m FROM vocabulary_terms WHERE id IN ('t-src', 't-tgt') ORDER BY id").all()).results;

    it("is refused when the first merge is read before it", async () => {
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt" })).toMatchObject({ ok: true });
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-tgt", targetId: "t-src" })).toMatchObject({ ok: false, error: "conflict" });
      expect(await states()).toEqual([
        { id: "t-src", status: "deprecated", m: "t-tgt" },
        { id: "t-tgt", status: "approved", m: null },
      ]);
    });

    it("is refused when the first merge lands before its batch", async () => {
      let first: unknown;
      const raced = racingDb(async () => {
        first = await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt" });
      });
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-tgt", targetId: "t-src" }, raced)).toMatchObject({ ok: false, error: "conflict" });
      expect(first).toMatchObject({ ok: true });
      expect(await states()).toEqual([
        { id: "t-src", status: "deprecated", m: "t-tgt" },
        { id: "t-tgt", status: "approved", m: null },
      ]);
      expect(await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = 'e2'").first()).toEqual({ t: "t-tgt" });
    });

    it("refuses a merge of a term into itself", async () => {
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-src" })).toMatchObject({ ok: false, error: "conflict" });
      expect(await states()).toEqual([
        { id: "t-src", status: "proposed", m: null },
        { id: "t-tgt", status: "approved", m: null },
      ]);
    });
  });

  describe("a merge on the function page", () => {
    const states = async () => (await env.DB.prepare("SELECT id, status, merged_into AS m FROM vocabulary_terms WHERE id IN ('t-src', 't-tgt') ORDER BY id").all()).results;

    it("refuses the reverse of a merge made on the function page", async () => {
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]" })).toBeInstanceOf(Response);
      expect(await post(FUNCTION_PAGE, { id: "t-tgt" }, { intent: "merge", targetId: "t-src", linkIds: "[]" })).toEqual({ error: "conflict" });
      expect(await states()).toEqual([
        { id: "t-src", status: "deprecated", m: "t-tgt" },
        { id: "t-tgt", status: "approved", m: null },
      ]);
    });

    it("refuses the reverse of a merge made in the vocabulary review", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt" })).toMatchObject({ ok: true });
      expect(await post(FUNCTION_PAGE, { id: "t-tgt" }, { intent: "merge", targetId: "t-src", linkIds: "[]" })).toEqual({ error: "conflict" });
      expect(await states()).toEqual([
        { id: "t-src", status: "deprecated", m: "t-tgt" },
        { id: "t-tgt", status: "approved", m: null },
      ]);
    });

    for (const [label, change] of [
      ["an approval of the source", "UPDATE vocabulary_terms SET status = 'approved' WHERE id = 't-src'"],
      ["an approval of the target", "UPDATE vocabulary_terms SET status = 'approved' WHERE id = 't-tgt'"],
      ["a rejection of the source", "UPDATE vocabulary_terms SET status = 'deprecated' WHERE id = 't-src'"],
      ["a rejection of the target", "UPDATE vocabulary_terms SET status = 'deprecated' WHERE id = 't-tgt'"],
    ] as const) {
      it(`refuses a merge when ${label} lands before its batch`, async () => {
        await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id IN ('t-src', 't-tgt')").run();
        const raced = racingDb(async () => {
          await env.DB.prepare(change).run();
        });
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]" }, raced)).toEqual({ error: "conflict" });
        expect((await states()).map((t: any) => t.m)).toEqual([null, null]);
      });
    }
  });

  it("merges no identical, missing or foreign term on the function page", async () => {
    await farTerm();
    for (const [id, targetId] of [["t-src", "t-src"], ["t-src", "t-gone"], ["t-src", "t-far"], ["t-far", "t-tgt"], ["t-gone", "t-tgt"]]) {
      expect(await post(FUNCTION_PAGE, { id }, { intent: "merge", targetId, linkIds: "[]" })).toEqual({ error: "conflict" });
    }
    expect((await env.DB.prepare("SELECT merged_into AS m FROM vocabulary_terms WHERE id IN ('t-src', 't-tgt', 't-far') ORDER BY id").all()).results).toEqual([{ m: null }, { m: null }, { m: null }]);
  });

  describe("a function page or list read before a merge or ruling on its term", () => {
    const term = async (id: string) => env.DB.prepare("SELECT status, merged_into AS m FROM vocabulary_terms WHERE id = ?").bind(id).first();
    const deprecations = async (id: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM changelog WHERE record_id = ? AND note LIKE 'Deprecated:%'").bind(id).first<{ n: number }>())!.n;
    /** Where a redirect answer sends the person, or the answer itself when it is not a redirect. */
    const toSurvivor = (answer: unknown) => (answer instanceof Response ? answer.headers.get("Location") : answer);
    /** The edit form's snapshot of what it loaded (`editableSnapshot`). */
    const loaded = (canonical: string, status: string, notes: string | null = null) => editableSnapshot({ canonical, category: null, status, notes });
    const save = (statusAsRead: string, status: string, DB?: D1Database) =>
      post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "notario", category: "", status, asRead: loaded("notario", statusAsRead) }, DB);

    it("does not save a term merged since the page was read", async () => {
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]" })).toBeInstanceOf(Response);
      expect(toSurvivor(await save("approved", "approved"))).toBe("/admin/vocabularies/functions/t-tgt?conflict=1");
      expect(await term("t-src")).toEqual({ status: "deprecated", m: "t-tgt" });
    });

    it("does not undo an approval made in the review since the page was read", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src" })).toMatchObject({ ok: true });
      expect(await save("proposed", "proposed")).toEqual({ error: "conflict" });
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt" })).toEqual({ ok: false, error: "conflict" });
      expect(await term("t-src")).toEqual({ status: "approved", m: null });
    });

    it("does not save over a merge that lands before its batch in the same second", async () => {
      // The merge keeps the term's updated_at, as a write in the same second would.
      const raced = racingDb(async () => {
        await env.DB.prepare("UPDATE vocabulary_terms SET status = 'deprecated', merged_into = 't-tgt' WHERE id = 't-src'").run();
      });
      expect(toSurvivor(await save("approved", "approved", raced))).toBe("/admin/vocabularies/functions/t-tgt?conflict=1");
      expect(await term("t-src")).toEqual({ status: "deprecated", m: "t-tgt" });
    });

    it("refuses a stale form's save after a rename in the same second, rather than reversing it", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      try {
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "doctor", category: "", status: "approved", asRead: loaded("notario", "approved") })).toEqual({ success: true });
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "  abogado  ", category: "", status: "approved", asRead: loaded("doctor", "approved") })).toEqual({ success: true });
        expect(await post(FUNCTION_LIST, {}, { intent: "rename", termId: "t-src", canonical: "contador" })).toEqual({ success: true });
        // The form that saved "abogado" is submitted again, unchanged.
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "  abogado  ", category: "", status: "approved", asRead: loaded("abogado", "approved") })).toEqual({ error: "conflict" });
      } finally {
        clock.mockRestore();
      }
      expect(await env.DB.prepare("SELECT canonical FROM vocabulary_terms WHERE id = 't-src'").first()).toEqual({ canonical: "contador" });
    });

    it("saves after a recount of the term that changed none of the fields the form edits", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET entity_count = 7, updated_at = 99 WHERE id = 't-src'").run();
      expect(await save("approved", "approved")).toEqual({ success: true });
    });

    it("refuses a save whose notes changed since the form loaded", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET notes = 'nota nueva' WHERE id = 't-src'").run();
      expect(await save("approved", "approved")).toEqual({ error: "conflict" });
    });

    it("refuses a save that carries no snapshot of the fields it loaded", async () => {
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "notario", category: "", status: "approved" })).toEqual({ error: "conflict" });
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "notario", category: "", status: "approved", asRead: "{" })).toEqual({ error: "conflict" });
    });

    it("carries a conflict through the loader's redirect to the survivor, across a chain of merges", async () => {
      await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES ('t-end', ?, 'amanuense', 'approved', 0, 1, 1)").bind(FED).run();
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]" })).toBeInstanceOf(Response);
      expect(await post(FUNCTION_PAGE, { id: "t-tgt" }, { intent: "merge", targetId: "t-end", linkIds: "[]" })).toBeInstanceOf(Response);
      expect(toSurvivor(await load("t-src", "?conflict=1"))).toBe("/admin/vocabularies/functions/t-tgt?conflict=1");
      expect(toSurvivor(await load("t-tgt", "?conflict=1"))).toBe("/admin/vocabularies/functions/t-end?conflict=1");
      expect(toSurvivor(await load("t-src", ""))).toBe("/admin/vocabularies/functions/t-tgt");
      // Only the literal 1 is carried.
      for (const search of ["?conflict=0", "?conflict=", "?conflict=yes"]) {
        expect(toSurvivor(await load("t-src", search))).toBe("/admin/vocabularies/functions/t-tgt");
      }
    });

    it("keys the edit form to the term and the fields it edits, not to its version or count", () => {
      const read = { id: "t-src", canonical: "notario", category: null, status: "proposed", notes: null };
      const keys = [
        read,
        { ...read, id: "t-tgt" },
        { ...read, canonical: "notaria" },
        { ...read, category: "office" },
        { ...read, status: "approved" },
        { ...read, notes: "nota" },
      ].map(editFormKey);
      expect(new Set(keys).size).toBe(6);
      expect(editFormKey({ ...read, updatedAt: 99, entityCount: 7 } as typeof read)).toBe(keys[0]);
    });

    it("saves a term in the status the page showed", async () => {
      expect(await save("approved", "approved")).toEqual({ success: true });
    });

    for (const [where, deprecate] of [
      ["page", (statusAsRead: string) => post(FUNCTION_PAGE, { id: "t-src" }, { intent: "deprecate", statusAsRead })],
      ["list", (statusAsRead: string) => post(FUNCTION_LIST, {}, { intent: "deprecate", termId: "t-src", statusAsRead })],
    ] as const) {
      it(`does not deprecate from the function ${where} a term merged since`, async () => {
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]" })).toBeInstanceOf(Response);
        const before = await deprecations("t-src");
        const answer = await deprecate("approved");
        // The page sends the person to the survivor with the conflict; the list answers it in place.
        if (where === "page") expect(toSurvivor(answer)).toBe("/admin/vocabularies/functions/t-tgt?conflict=1");
        else expect(answer).toEqual({ error: "conflict" });
        expect(await term("t-src")).toEqual({ status: "deprecated", m: "t-tgt" });
        expect(await deprecations("t-src")).toBe(before);
      });

      it(`does not deprecate from the function ${where} a term approved since`, async () => {
        await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
        expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src" })).toMatchObject({ ok: true });
        expect(await deprecate("proposed")).toEqual({ error: "conflict" });
        expect(await term("t-src")).toEqual({ status: "approved", m: null });
        expect(await deprecations("t-src")).toBe(0);
      });

      it(`deprecates from the function ${where} a term in the status shown`, async () => {
        expect(await deprecate("approved")).toEqual({ success: true });
        expect(await term("t-src")).toEqual({ status: "deprecated", m: null });
        expect(await deprecations("t-src")).toBe(1);
      });
    }
  });

  describe("a split confirmed before a merge or ruling on its term, or a move of its entities", () => {
    const juristas = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM vocabulary_terms WHERE canonical = 'jurista'").first<{ n: number }>())!.n;
    const split = (id: string, linkIds: string[], statusAsRead: string, DB?: D1Database) =>
      post(FUNCTION_PAGE, { id }, { intent: "split", newName: "jurista", linkIds: JSON.stringify(linkIds), statusAsRead }, DB);
    const onTermNow = async (id: string) => (await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = ?").bind(id).first<{ t: string }>())!.t;

    beforeEach(async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
      await onTerm("e1", OWN, "t-src", "notario");
    });

    it("makes no term when the source was merged since, and a second confirmation makes none either", async () => {
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: JSON.stringify(["e1"]) })).toBeInstanceOf(Response);
      const first = await split("t-src", ["e1"], "proposed");
      expect(first instanceof Response && first.headers.get("Location")).toBe("/admin/vocabularies/functions/t-tgt?conflict=1");
      // The dialog's values submitted again, now on the survivor's page.
      expect(await split("t-tgt", ["e1"], "proposed")).toEqual({ error: "conflict" });
      expect(await juristas()).toBe(0);
      expect(await onTermNow("e1")).toBe("t-tgt");
    });

    it("makes no term when the source was approved since", async () => {
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src" })).toMatchObject({ ok: true });
      expect(await split("t-src", ["e1"], "proposed")).toEqual({ error: "conflict" });
      expect(await juristas()).toBe(0);
    });

    it("makes no term when an entity it was confirmed for left the source since", async () => {
      await env.DB.prepare("UPDATE entities SET primary_function_id = 't-tgt' WHERE id = 'e1'").run();
      expect(await split("t-src", ["e1"], "proposed")).toEqual({ error: "conflict" });
      expect(await juristas()).toBe(0);
    });

    it("makes no term when an entity it was confirmed for leaves the source before its batch", async () => {
      const raced = racingDb(async () => {
        await env.DB.prepare("UPDATE entities SET primary_function_id = 't-tgt' WHERE id = 'e1'").run();
      });
      expect(await split("t-src", ["e1"], "proposed", raced)).toEqual({ error: "conflict" });
      expect(await juristas()).toBe(0);
      expect(await onTermNow("e1")).toBe("t-tgt");
    });

    it("makes no term when the source is merged before its batch", async () => {
      const raced = racingDb(async () => {
        await env.DB.prepare("UPDATE vocabulary_terms SET status = 'deprecated', merged_into = 't-tgt' WHERE id = 't-src'").run();
      });
      const answer = await split("t-src", ["e1"], "proposed", raced);
      expect(answer instanceof Response && answer.headers.get("Location")).toBe("/admin/vocabularies/functions/t-tgt?conflict=1");
      expect(await juristas()).toBe(0);
    });

    it("splits a term in the status shown, of entities still on it", async () => {
      const made = await split("t-src", ["e1"], "proposed");
      expect(made).toBeInstanceOf(Response);
      const newId = (made as Response).headers.get("Location")!.split("/").pop()!;
      expect(await onTermNow("e1")).toBe(newId);
      expect(await juristas()).toBe(1);
    });
  });

  describe("a review card read before another ruling on its term", () => {
    beforeEach(async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
    });
    const term = async (id: string) => env.DB.prepare("SELECT status, merged_into AS m FROM vocabulary_terms WHERE id = ?").bind(id).first();

    it("does not merge a term approved since", async () => {
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src" })).toMatchObject({ ok: true });
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt" })).toEqual({ ok: false, error: "conflict" });
      expect(await term("t-src")).toEqual({ status: "approved", m: null });
    });

    it("does not approve or reject a term merged since", async () => {
      expect(await post(REVIEW, {}, { _action: "merge", sourceId: "t-src", targetId: "t-tgt" })).toMatchObject({ ok: true });
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src" })).toEqual({ ok: false, error: "conflict" });
      expect(await post(REVIEW, {}, { _action: "reject", termId: "t-src", reason: "duplicado" })).toEqual({ ok: false, error: "conflict" });
      expect(await term("t-src")).toEqual({ status: "deprecated", m: "t-tgt" });
    });
  });

  it("answers conflict and writes nothing when the record changes owner before the deletion's batch", async () => {
    await env.DB.prepare("INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, primary_function, primary_function_id, name_variants, legacy_ids, created_at, updated_at) VALUES ('e1', ?, NULL, 'ne-e1', 'Persona e1', 'Persona e1', 'person', 'escribano', 't-tgt', '[]', '[]', 1, 1)")
      .bind(FED)
      .run();
    // A claim moves the record to another workspace and leaves its version as it was.
    const raced = racingDb(async () => {
      await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = 'e1'").bind(OTHER).run();
    });
    expect(await post(ENTITY_PAGE, { id: "e1" }, { _action: "delete" }, raced)).toMatchObject({ ok: false, error: "conflict" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE id = 'e1'").first()).toEqual({ n: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM authority_operations WHERE operation = 'delete'").first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT updated_at AS u FROM vocabulary_terms WHERE id = 't-tgt'").first()).toEqual({ u: 1 });
  });

  it("counts one fewer when the entity page deletes an entity on the term", async () => {
    await onTerm("e1", OWN, "t-tgt", "escribano");
    await onTerm("e2", OTHER, "t-tgt", "escribano");
    await env.DB.prepare("UPDATE vocabulary_terms SET entity_count = 2 WHERE id = 't-tgt'").run();
    const res = await post(ENTITY_PAGE, { id: "e1" }, { _action: "delete" });
    expect(res).toBeInstanceOf(Response);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE id = 'e1'").first()).toEqual({ n: 0 });
    expect(await countOf("t-tgt")).toBe(1);
  });

  describe("a merge dialog read before a ruling on either term", () => {
    const merge = (fields: Record<string, string>, DB?: D1Database) =>
      post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]", ...fields }, DB);
    const src = async () => env.DB.prepare("SELECT status, merged_into AS m FROM vocabulary_terms WHERE id = 't-src'").first();

    it("does not merge a source approved since the dialog showed it proposed", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
      await onTerm("e1", OWN, "t-src", "notario");
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src" })).toMatchObject({ ok: true });
      expect(await merge({ statusAsRead: "proposed", targetStatusAsRead: "approved", linkIds: JSON.stringify(["e1"]) })).toEqual({ error: "conflict" });
      expect(await src()).toEqual({ status: "approved", m: null });
      expect(await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = 'e1'").first()).toEqual({ t: "t-src" });
    });

    it("does not merge into a target made proposed since its search result showed it approved", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-tgt'").run();
      expect(await merge({ statusAsRead: "approved", targetStatusAsRead: "approved" })).toEqual({ error: "conflict" });
      expect(await src()).toEqual({ status: "approved", m: null });
    });

    it("never merges into a proposed target, so no survivor is proposed", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-tgt'").run();
      expect(await merge({ statusAsRead: "approved", targetStatusAsRead: "proposed" })).toEqual({ error: "conflict" });
      expect(await src()).toEqual({ status: "approved", m: null });
    });

    it("does not merge into a target made proposed before its batch", async () => {
      const raced = racingDb(async () => {
        await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-tgt'").run();
      });
      expect(await merge({ statusAsRead: "approved", targetStatusAsRead: "approved" }, raced)).toEqual({ error: "conflict" });
      expect(await src()).toEqual({ status: "approved", m: null });
    });

    it("replaces the merged term's entry in the history when it sends the person to the survivor", async () => {
      const merged = await merge({ statusAsRead: "approved", targetStatusAsRead: "approved" });
      expect(merged instanceof Response && merged.headers.get("X-Remix-Replace")).toBe("true");
      const loaded = await load("t-src", "?conflict=1");
      expect(loaded instanceof Response && loaded.headers.get("X-Remix-Replace")).toBe("true");
      const stale = await save("approved", "approved");
      expect(stale instanceof Response && stale.headers.get("X-Remix-Replace")).toBe("true");
    });

    /** The edit form's save of t-src as a page that loaded it approved, unchanged, submits it. */
    const save = (statusAsRead: string, status: string) =>
      post(FUNCTION_PAGE, { id: "t-src" }, { intent: "save", canonical: "notario", category: "", status, asRead: editableSnapshot({ canonical: "notario", category: null, status: statusAsRead, notes: null }) });
  });

  describe("select all in the merge and split dialogs", () => {
    const many = async (n: number, termId = "t-src") => {
      for (let i = 0; i < n; i++) await onTerm(`m${i}`, OWN, termId, "notario");
    };
    const onTermNow = async (termId: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE primary_function_id = ?").bind(termId).first<{ n: number }>())!.n;
    const mergeAll = (expectedCount: string, DB?: D1Database) =>
      post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", selectAll: "1", expectedCount, linkIds: "[]" }, DB);

    for (const n of [26, 130]) {
      it(`merges every one of ${n} entities on the term, beyond the loaded page and the parameter limit`, async () => {
        await many(n);
        expect(await mergeAll(String(n))).toBeInstanceOf(Response);
        expect(await onTermNow("t-src")).toBe(0);
        expect(await onTermNow("t-tgt")).toBe(n);
        expect(await countOf("t-tgt")).toBe(n);
        expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM changelog WHERE record_type = 'entity' AND diff LIKE '%primaryFunctionId%'").first<{ n: number }>())!.n).toBe(n);
      }, 120_000);
    }

    for (const n of [26, 130]) {
      it(`merges every one of ${n} entities on the term after a row is unticked and ticked again`, async () => {
        await many(n);
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", selectAll: "1", expectedCount: String(n), excludedIds: "[]", linkIds: "[]" })).toBeInstanceOf(Response);
        expect(await onTermNow("t-tgt")).toBe(n);
        expect(await onTermNow("t-src")).toBe(0);
      }, 120_000);

      it(`merges every one of ${n} entities but the unticked one, which stays on the term`, async () => {
        await many(n);
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", selectAll: "1", expectedCount: String(n), excludedIds: JSON.stringify(["m3"]), linkIds: "[]" })).toBeInstanceOf(Response);
        expect(await onTermNow("t-tgt")).toBe(n - 1);
        expect(await env.DB.prepare("SELECT primary_function_id AS t FROM entities WHERE id = 'm3'").first()).toEqual({ t: "t-src" });
        expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM changelog WHERE record_type = 'entity' AND diff LIKE '%primaryFunctionId%'").first<{ n: number }>())!.n).toBe(n - 1);
      }, 120_000);
    }

    it("does not merge when an excluded entity left the term since", async () => {
      await many(26);
      await onTerm("elsewhere", OWN, "t-tgt", "escribano");
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", selectAll: "1", expectedCount: "26", excludedIds: JSON.stringify(["elsewhere"]), linkIds: "[]" })).toEqual({ error: "conflict" });
      expect(await onTermNow("t-src")).toBe(26);
    });

    it("refuses an exclusion list longer than the dialog could send, with the generic failure", async () => {
      await many(2);
      const long = JSON.stringify(Array.from({ length: 5000 }, (_, i) => `excluded-entity-${i}`));
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", selectAll: "1", expectedCount: "5000", excludedIds: long, linkIds: "[]" })).toEqual({ error: "conflict" });
      expect(await onTermNow("t-src")).toBe(2);
    });

    it("measures the exclusion list in bytes, refusing a multibyte one over the limit but under it in characters", async () => {
      await many(2);
      const ids = Array.from({ length: 3500 }, (_, i) => `ñññññ${String(i).padStart(4, "0")}`);
      const long = JSON.stringify(ids);
      expect(long.length).toBeLessThan(50_000);
      expect(new TextEncoder().encode(long).length).toBeGreaterThan(50_000);
      const form = (excludedIds: string) => {
        const f = new FormData();
        f.set("selectAll", "1");
        f.set("expectedCount", "3500");
        f.set("excludedIds", excludedIds);
        return f;
      };
      expect(parseSelection(form(long))).toBeNull();
      // The same list in single-byte ids, under the limit in bytes, parses.
      expect(parseSelection(form(JSON.stringify(ids.map((id) => id.replace(/ñ/g, "n")))))).toMatchObject({ all: true, expected: 3500 });
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", selectAll: "1", expectedCount: "3500", excludedIds: long, linkIds: "[]" })).toEqual({ error: "conflict" });
      expect(await onTermNow("t-src")).toBe(2);
    });

    it("splits every one of 26 entities but the unticked one into the new term", async () => {
      await many(26);
      const made = await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "split", newName: "jurista", selectAll: "1", expectedCount: "26", excludedIds: JSON.stringify(["m3"]), linkIds: "[]", statusAsRead: "approved" });
      const newId = (made as Response).headers.get("Location")!.split("/").pop()!;
      expect(await onTermNow(newId)).toBe(25);
      expect(await onTermNow("t-src")).toBe(1);
    });

    it("refuses a split whose select all leaves every entity unticked", async () => {
      await many(1);
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "split", newName: "jurista", selectAll: "1", expectedCount: "1", excludedIds: JSON.stringify(["m0"]), linkIds: "[]", statusAsRead: "approved" })).toEqual({ error: "selection_required" });
    });

    it("does not merge when the number on the term is no longer the one the dialog showed", async () => {
      await many(27);
      expect(await mergeAll("26")).toEqual({ error: "conflict" });
      expect(await onTermNow("t-src")).toBe(27);
      expect(await env.DB.prepare("SELECT merged_into AS m FROM vocabulary_terms WHERE id = 't-src'").first()).toEqual({ m: null });
    });

    it("does not merge when an entity arrives on the term before its batch", async () => {
      await many(26);
      const raced = racingDb(async () => {
        await onTerm("late", OWN, "t-src", "notario");
      });
      expect(await mergeAll("26", raced)).toEqual({ error: "conflict" });
      expect(await onTermNow("t-src")).toBe(27);
      expect(await env.DB.prepare("SELECT merged_into AS m FROM vocabulary_terms WHERE id = 't-src'").first()).toEqual({ m: null });
    });

    it("answers conflict for a malformed count", async () => {
      await many(2);
      expect(await mergeAll("dos")).toEqual({ error: "conflict" });
      expect(await onTermNow("t-src")).toBe(2);
    });

    it("splits every one of 26 entities on the term into the new term", async () => {
      await many(26);
      const made = await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "split", newName: "jurista", selectAll: "1", expectedCount: "26", linkIds: "[]", statusAsRead: "approved" });
      expect(made).toBeInstanceOf(Response);
      const newId = (made as Response).headers.get("Location")!.split("/").pop()!;
      expect(await onTermNow(newId)).toBe(26);
      expect(await onTermNow("t-src")).toBe(0);
    });
  });

  describe("a split with no entity chosen", () => {
    const juristas = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM vocabulary_terms WHERE canonical = 'jurista'").first<{ n: number }>())!.n;

    it("is refused and makes no term, however often it is confirmed", async () => {
      await onTerm("e1", OWN, "t-src", "notario");
      for (let i = 0; i < 2; i++) {
        expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "split", newName: "jurista", linkIds: "[]", statusAsRead: "approved" })).toEqual({ error: "selection_required" });
      }
      expect(await juristas()).toBe(0);
    });

    it("is refused when select all covers no entity", async () => {
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "split", newName: "jurista", selectAll: "1", expectedCount: "0", linkIds: "[]", statusAsRead: "approved" })).toEqual({ error: "selection_required" });
      expect(await juristas()).toBe(0);
    });
  });

  describe("an inline rename on the list opened before another write to the term", () => {
    const rename = (canonicalAsRead: string, DB?: D1Database) =>
      post(FUNCTION_LIST, {}, { intent: "rename", termId: "t-src", canonical: "abogado", canonicalAsRead }, DB);
    const name = async () => (await env.DB.prepare("SELECT canonical AS c FROM vocabulary_terms WHERE id = 't-src'").first<{ c: string }>())!.c;

    it("does not overwrite a name given since", async () => {
      expect(await post(FUNCTION_LIST, {}, { intent: "rename", termId: "t-src", canonical: "contador", canonicalAsRead: "notario" })).toEqual({ success: true });
      expect(await rename("notario")).toEqual({ error: "conflict" });
      expect(await name()).toBe("contador");
    });

    it("does not rename a term merged or deprecated since", async () => {
      expect(await post(FUNCTION_PAGE, { id: "t-src" }, { intent: "merge", targetId: "t-tgt", linkIds: "[]" })).toBeInstanceOf(Response);
      expect(await rename("notario")).toEqual({ error: "conflict" });
      await env.DB.prepare("UPDATE vocabulary_terms SET merged_into = NULL WHERE id = 't-src'").run();
      expect(await rename("notario")).toEqual({ error: "conflict" });
      expect(await name()).toBe("notario");
    });

    it("does not rename a term renamed before its batch", async () => {
      const raced = racingDb(async () => {
        await env.DB.prepare("UPDATE vocabulary_terms SET canonical = 'contador' WHERE id = 't-src'").run();
      });
      expect(await rename("notario", raced)).toEqual({ error: "conflict" });
      expect(await name()).toBe("contador");
    });

    it("renames a term still under the name it was opened on", async () => {
      expect(await rename("notario")).toEqual({ success: true });
      expect(await name()).toBe("abogado");
    });
  });

  describe("a review row read before a rename or a save of notes", () => {
    beforeEach(async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET status = 'proposed' WHERE id = 't-src'").run();
    });
    const row = async () => env.DB.prepare("SELECT canonical, status, notes FROM vocabulary_terms WHERE id = 't-src'").first();

    it("does not approve a proposal renamed since under its new name", async () => {
      await env.DB.prepare("UPDATE vocabulary_terms SET canonical = 'médico' WHERE id = 't-src'").run();
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src", canonicalAsRead: "notario" })).toEqual({ ok: false, error: "conflict" });
      expect(await row()).toMatchObject({ canonical: "médico", status: "proposed" });
    });

    /**
     * The test D1 with a save of notes landing just before the ruling's
     * update of the term runs, after any read the ruling made.
     */
    const notesSavedBeforeUpdate = () => {
      let fired = false;
      const hook = async () => {
        if (fired) return;
        fired = true;
        await env.DB.prepare("UPDATE vocabulary_terms SET notes = 'archivo' WHERE id = 't-src'").run();
      };
      const held = (stmt: any): any =>
        new Proxy(stmt, {
          get(target, prop) {
            const v = target[prop];
            if (prop === "bind") return (...args: unknown[]) => held(v.apply(target, args));
            if (["run", "all", "raw", "first"].includes(prop as string)) return async (...args: unknown[]) => (await hook(), v.apply(target, args));
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      return new Proxy(env.DB, {
        get(target, prop) {
          const v = (target as any)[prop];
          if (prop === "prepare") return (q: string) => (/^\s*update\s+"?vocabulary_terms/i.test(q) ? held(v.call(target, q)) : v.call(target, q));
          return typeof v === "function" ? v.bind(target) : v;
        },
      }) as D1Database;
    };

    it("keeps notes saved between its read and its update when it rejects with a reason", async () => {
      expect(await post(REVIEW, {}, { _action: "reject", termId: "t-src", reason: "duplicate" }, notesSavedBeforeUpdate())).toMatchObject({ ok: true });
      expect(await row()).toMatchObject({ status: "deprecated", notes: "archivo\nRejected: duplicate" });
    });

    it("keeps notes saved between its read and its update when it approves with a reason", async () => {
      expect(await post(REVIEW, {}, { _action: "approve", termId: "t-src", canonicalAsRead: "notario", reason: "distinto" }, notesSavedBeforeUpdate())).toMatchObject({ ok: true });
      expect(await row()).toMatchObject({ status: "approved", notes: "archivo\ndistinto" });
    });

    it("writes the reason alone on a term with no notes", async () => {
      expect(await post(REVIEW, {}, { _action: "reject", termId: "t-src", reason: "duplicate" })).toMatchObject({ ok: true });
      expect(await row()).toMatchObject({ notes: "Rejected: duplicate" });
    });
  });

  it("ends at the right count when an editor save lands before a creation's batch", async () => {
    await seedCitedDescription();
    await onTerm("e1", OTHER, "t-tgt", "escribano");
    const edited = (await createTestEntity({ entityCode: "ne-ct0001", displayName: "Juan" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(OWN, edited).run();
    const version = (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(edited).first<{ u: number }>())!.u;
    let saved: unknown;
    const raced = racingDb(async () => {
      saved = await post(ENTITY_PAGE, { id: edited }, { _action: "update", _updatedAt: String(version), primaryFunction: "escribano" });
    });
    const res = await post(ENTITY_NEW, {}, { _action: "create", displayName: "Pedro Pérez", sortName: "Pérez, Pedro", entityType: "person", ...personFields("Pérez", "Pedro", "escribano") }, raced);
    expect(saved).toMatchObject({ ok: true });
    expect(res).toBeInstanceOf(Response);
    expect(await countOf("t-tgt")).toBe(3);
  });
});

// @version v0.12.0
