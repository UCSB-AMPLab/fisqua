/**
 * Entities Admin — Split workbench (full-page)
 *
 * This route is the full-viewport split surface for entity authorities
 * (spec §4, handoff surface 2), replacing the old modal. Every splittable
 * field is assigned Original / Both / New; external identifiers (Wikidata,
 * VIAF) are exactly-one-side; both halves get distinct, editable names;
 * and linked descriptions are divided by checkbox. The original record is
 * updated in place and a new record is inserted; the required reason lands
 * in the ledger row's `detail.reason`. Confirm is server-revalidated
 * (reason present, names distinct, every row assigned) so a hand-crafted
 * POST cannot bypass the client gate.
 *
 * Per spec §4 the action lands on the ORIGINAL with a link to the new
 * record; both records stay live (a split does not supersede either
 * half — only a merge does).
 *
 * Linked descriptions render as rich context cards grouped by
 * description; a multi-role description is routed as one unit.
 *
 * The new record gets a copy of the source's `entity_functions` rows,
 * in their order, in the same batch; the source keeps its own. A row
 * of a function an earlier row holds, case and spacing aside, is not
 * copied: its empty fields' values go to the earlier row's copy
 * (`copiedEntityFunctions`). The
 * `entities.functions` column is not written. The original takes a new
 * `updated_at` past the version read even when the clock has not passed
 * it (`nextVersion`), so a save that read it before the split fails
 * after it. The batch opens with `entitiesAsReadGuard`: it runs only
 * while the original is unmerged and holds the version and the function
 * rows the split read, so a merge or save that lands between the reads
 * and the batch fails it whole and the split returns the conflict. A
 * record already merged away is not split.
 *
 * The loader reads the federation's role lists once (`readRolePickers`),
 * and the cards show its labels for the document and place roles, a
 * relation side's from the relation roles.
 *
 * The new record is written through `composeEntityCreate`, stamped with
 * the person splitting and journalled with a `create` row; the original
 * takes that person as its `updatedBy`.
 *
 * The stewardship journal records the split in its batch: the
 * sibling's `create` row, the original's `update` row of the fields the
 * split changes, under the original's own condition, and an `unlink`
 * and a `link` row for each link moved to the sibling
 * (`composeLinksMove`, one set), read from the stored link and written only
 * while the link still points at the original.
 *
 * The action reads the form and sends the batch; the split itself is
 * composed by `composeSplit` (`app/lib/authority-split.server.ts`),
 * which the split task applies through the same code.
 *
 * With `?task=` the page is a split task's: open to the task's holder and
 * reviewer (`loadSplitTask`), a volunteer included, with the task bar at
 * the top. The holder submits the split for review in place of splitting
 * it, and the reviewer sees the doer's choices read-only and approves
 * them, which applies the split; the moves are posted as `task_*`
 * intents to this action (`splitTaskAction`).
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";
import { entityRoleLabel, placeRoleLabel } from "~/lib/role-options";
import { redirect, useActionData } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requestTimeZone } from "~/lib/format";
import {
  SplitWorkbench,
  type SplitFieldRow,
} from "~/components/admin/split-workbench";
import type { Route } from "./+types/_auth.admin.entities.$id.split";
import { pageMeta, heading } from "../lib/page-title";
import { splitTaskMode } from "~/components/work/split-task-bar";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.entity?.displayName,
    heading("authorities:splitHeading"),
    heading("entities:title"),
  );
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq } = await import("drizzle-orm");
  const { entities } = await import("~/db/schema");
  const { loadLinkedDescriptionCards } = await import(
    "~/lib/authority-linked-context.server"
  );

  const user = context.get(userContext);
  // A split task's page (`?task=`) is open to the task's holder and
  // reviewer, a volunteer included; without one, to the authorities area.
  const taskId = new URL(request.url).searchParams.get("task");
  const { loadSplitTask } = await import("~/lib/tasks/authority-task-page.server");
  const task = taskId ? await loadSplitTask(context as any, "entity", params.id, taskId) : null;
  if (!task) requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const db = drizzle(context.cloudflare.env.DB);
  const id = params.id;

  const entity = await db
    .select()
    .from(entities)
    .where(and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, id)))
    .get();
  if (!entity) throw new Response("Not found", { status: 404 });

  const cards = await loadLinkedDescriptionCards(db, {
    recordType: "entity",
    ownerId: id,
    displayName: entity.displayName,
    tenantId: tenant.id,
  });

  // The role labels come from the federation's lists.
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context);

  // The workspace's links to the record from entries, which the split can send to the new record.
  const { readRecordEntryLinks } = await import("~/lib/entry-links.server");
  // A page at a time; the page asks for the next ones (`entryLinksOffset`) and keeps what was checked.
  const entryLinks = await readRecordEntryLinks(db, { tenant, user, confined: await (await import("~/lib/volunteer.server")).isConfinedVolunteer(db, context) }, "entity", id, Number(new URL(request.url).searchParams.get("entryLinksOffset") ?? 0));

  // The page shows no sources, and they can name a record the reader cannot open.
  return { entity: { ...entity, sources: null }, cards, roles, task, entryLinks };
}

export async function action({ params, request, context }: Route.ActionArgs) {
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { composeSplit, splitInputFromForm } = await import("~/lib/authority-split.server");
  const { userGate } = await import("~/lib/pair-merge.server");

  const user = context.get(userContext);
  const form = await request.formData();
  // A split task's moves go through the envelope, for the task's holder or reviewer.
  const intent = form.get("_action");
  if (typeof intent === "string" && intent.startsWith("task_")) {
    requireCapability(context.get(tenantContext), "authorities");
    const { splitTaskAction } = await import("~/lib/tasks/authority-task-page.server");
    return splitTaskAction(context as any, "entity", params.id, form);
  }
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");
  const db = drizzle(context.cloudflare.env.DB);

  const id = params.id;
  // The split is composed in `authority-split.server.ts`, which the
  // split task shares; the source's ownership governs it (the gate).
  const input = splitInputFromForm(form);
  const split = await composeSplit(db, {
    tenant,
    gate: userGate(user),
    recordType: "entity",
    sourceId: id,
    input,
    now: Date.now(),
    timeZone: requestTimeZone(request),
  });
  if (!split.ok) {
    const { ok: _ok, ...refusal } = split;
    return { ok: false as const, ...refusal };
  }
  try {
    await db.batch(split.items as any);
  } catch (err) {
    const conflict = await split.diagnose(err);
    if (!conflict) throw err;
    return { ok: false as const, ...conflict };
  }

  return redirect(`/admin/entities/${id}`);
}

export default function EntitySplitWorkbench({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { t: te } = useTranslation("entities");
  const actionData = useActionData<typeof action>();
  const { entity, cards, roles, task, entryLinks } = loaderData;
  const { t: tq } = useTranslation("queries");

  const fieldRows: SplitFieldRow[] = [
    { key: "datesOfExistence", label: te("field.datesOfExistence"), value: entity.datesOfExistence, mode: "three" },
    { key: "history", label: te("field.history"), value: entity.history ? "—" : null, mode: "three" },
    { key: "wikidataId", label: te("field.wikidataId"), value: entity.wikidataId, mode: "twoSided" },
    { key: "viafId", label: te("field.viafId"), value: entity.viafId, mode: "twoSided" },
    { key: "dbeId", label: te("field.dbeId"), value: entity.dbeId, mode: "twoSided" },
  ];

  let variants: string[] = [];
  try {
    variants = JSON.parse(entity.nameVariants || "[]");
  } catch {
    variants = [];
  }
  const nameVariantRows: SplitFieldRow[] = variants.map((v, i) => ({
    key: `variant:${i}`,
    label: `${te("field.nameVariants")}: ${v}`,
    value: null,
    mode: "three",
  }));

  const conflictModifiedAt =
    actionData && "error" in actionData && actionData.error === "conflict"
      ? actionData.modifiedAt
      : null;

  return (
    <SplitWorkbench
      eyebrow={t("mergeEyebrowEntities")}
      record={entity.displayName}
      recordCode={entity.entityCode ?? ""}
      cards={cards}
      entryLinks={entryLinks.links}
      entryLinksTotal={entryLinks.total}
      entryLinksPageSize={entryLinks.pageSize}
      showAsRecorded
      roleLabel={(role, relationSide) => entityRoleLabel(roles.labels, role, relationSide)}
      placeRoleLabel={(role) => placeRoleLabel(roles.labels, role)}
      fieldRows={fieldRows}
      nameVariantRows={nameVariantRows}
      initialName={entity.displayName}
      nameLabel={te("field.displayName")}
      recordUpdatedAt={entity.updatedAt}
      conflictModifiedAt={conflictModifiedAt}
      noCodePrefix={!!actionData && "error" in actionData && actionData.error === "no_code_prefix"}
      t={t}
      task={task ? splitTaskMode(task, tq("submitForReview")) : undefined}
    />
  );
}

/* @version v0.12.0 */
