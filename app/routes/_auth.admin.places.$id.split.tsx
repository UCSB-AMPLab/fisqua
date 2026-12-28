/**
 * Places Admin — Split workbench (full-page)
 *
 * This route is the full-viewport split surface for place authorities
 * (spec §4, handoff surface 2). Every splittable field is assigned
 * Original / Both / New; external identifiers (TGN, HGIS, WHG) are
 * exactly-one- side; coordinates are a deliberate choice rather than
 * the old verbatim copy (spec §2 defect); both halves get distinct
 * names; and linked descriptions are divided by rich context card,
 * grouped by description. The original is updated in place, a new
 * record is inserted, and the required reason lands in the ledger row's
 * `detail.reason`. The original takes a version past the one read,
 * whatever the clock (`nextVersion`), so a save that read it before the
 * split fails after it. The batch opens with a guard that the original
 * is still unmerged and holds the version read, and the original's
 * update is conditioned on that version: a merge or a save that lands
 * between the reads and the batch fails it whole, and the split returns
 * the conflict. A record already merged away is not split.
 *
 * The loader reads the federation's role lists once (`readRolePickers`),
 * and the cards show its labels for the place roles.
 *
 * The new record is written through `composePlaceCreate`, stamped with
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
import { placeRoleLabel } from "~/lib/role-options";
import { redirect, useActionData } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import {
  SplitWorkbench,
  type SplitFieldRow,
} from "~/components/admin/split-workbench";
import type { Route } from "./+types/_auth.admin.places.$id.split";
import { pageMeta, heading } from "../lib/page-title";
import { splitTaskMode } from "~/components/work/split-task-bar";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.place?.label,
    heading("authorities:splitHeading"),
    heading("places:title"),
  );
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq } = await import("drizzle-orm");
  const { places } = await import("~/db/schema");
  const { loadLinkedDescriptionCards } = await import(
    "~/lib/authority-linked-context.server"
  );

  const user = context.get(userContext);
  // A split task's page (`?task=`) is open to the task's holder and
  // reviewer, a volunteer included; without one, to the authorities area.
  const taskId = new URL(request.url).searchParams.get("task");
  const { loadSplitTask } = await import("~/lib/tasks/authority-task-page.server");
  const task = taskId ? await loadSplitTask(context as any, "place", params.id, taskId) : null;
  if (!task) requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const db = drizzle(context.cloudflare.env.DB);
  const id = params.id;

  const place = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
    .get();
  if (!place) throw new Response("Not found", { status: 404 });

  const cards = await loadLinkedDescriptionCards(db, {
    recordType: "place",
    ownerId: id,
    displayName: place.displayName,
    tenantId: tenant.id,
  });

  // The role labels come from the federation's lists.
  const { readRolePickers } = await import("~/lib/vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context);

  // The workspace's links to the record from entries, which the split can send to the new record.
  const { readRecordEntryLinks } = await import("~/lib/entry-links.server");
  // A page at a time; the page asks for the next ones (`entryLinksOffset`) and keeps what was checked.
  const entryLinks = await readRecordEntryLinks(db, { tenant, user, confined: await (await import("~/lib/volunteer.server")).isConfinedVolunteer(db, context) }, "place", id, Number(new URL(request.url).searchParams.get("entryLinksOffset") ?? 0));

  return { place, cards, roles, task, entryLinks };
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
    return splitTaskAction(context as any, "place", params.id, form);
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
    recordType: "place",
    sourceId: id,
    input,
    now: Date.now(),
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

  return redirect(`/admin/places/${id}`);
}

export default function PlaceSplitWorkbench({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { t: tp } = useTranslation("places");
  const actionData = useActionData<typeof action>();
  const { place, cards, roles, task, entryLinks } = loaderData;
  const { t: tq } = useTranslation("queries");

  const coordValue =
    place.latitude != null && place.longitude != null
      ? `${place.latitude}, ${place.longitude}`
      : null;

  const fieldRows: SplitFieldRow[] = [
    { key: "coordinates", label: tp("field.latitude"), value: coordValue, mode: "three" },
    { key: "tgnId", label: tp("field.tgnId"), value: place.tgnId, mode: "twoSided" },
    { key: "hgisId", label: tp("field.hgisId"), value: place.hgisId, mode: "twoSided" },
    { key: "whgId", label: tp("field.whgId"), value: place.whgId, mode: "twoSided" },
  ];

  let variants: string[] = [];
  try {
    variants = JSON.parse(place.nameVariants || "[]");
  } catch {
    variants = [];
  }
  const nameVariantRows: SplitFieldRow[] = variants.map((v, i) => ({
    key: `variant:${i}`,
    label: `${tp("field.nameVariants")}: ${v}`,
    value: null,
    mode: "three",
  }));

  const conflictModifiedAt =
    actionData && "error" in actionData && actionData.error === "conflict"
      ? actionData.modifiedAt
      : null;

  return (
    <SplitWorkbench
      eyebrow={t("mergeEyebrowPlaces")}
      record={place.displayName}
      recordCode={place.placeCode ?? ""}
      cards={cards}
      entryLinks={entryLinks.links}
      entryLinksTotal={entryLinks.total}
      entryLinksPageSize={entryLinks.pageSize}
      showAsRecorded={false}
      roleLabel={(role) => placeRoleLabel(roles.labels, role)}
      placeRoleLabel={(role) => placeRoleLabel(roles.labels, role)}
      fieldRows={fieldRows}
      nameVariantRows={nameVariantRows}
      initialName={place.displayName}
      nameLabel={tp("field.displayName")}
      recordUpdatedAt={place.updatedAt}
      conflictModifiedAt={conflictModifiedAt}
      noCodePrefix={!!actionData && "error" in actionData && actionData.error === "no_code_prefix"}
      t={t}
      task={task ? splitTaskMode(task, tq("submitForReview")) : undefined}
    />
  );
}

// @version v0.12.0
