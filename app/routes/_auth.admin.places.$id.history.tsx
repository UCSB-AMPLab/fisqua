/**
 * Places Admin — History
 *
 * This route deals with the history of a place: one list, newest first,
 * of the changes to its fields, the merges, splits and separations it was part of
 * and the tasks that covered it, fifty at a time. It exports no action:
 * nothing on the page changes the record.
 *
 * Staff who work in authorities may open it, in a workspace with that
 * capability, for a shared record or one of the workspace's own.
 * What each entry may name is decided in the read itself.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { tenantContext, userContext } from "../context";
import { RecordHistory } from "../components/admin/record-history";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.places.$id.history";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, args.data?.record?.name, heading("history:title"), heading("places:title"));
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { and, eq } = await import("drizzle-orm");
  const { drizzle } = await import("drizzle-orm/d1");
  const { places } = await import("../db/schema");
  const { requireAreaWork } = await import("../lib/user-access.server");
  const { requireCapability } = await import("../lib/tenant");
  const { authorityScope } = await import("../lib/authority-ownership.server");
  const { loadRecordHistory } = await import("../lib/record-history.server");

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const db = drizzle(context.cloudflare.env.DB);
  const record = await db
    .select({ id: places.id, name: places.displayName, code: places.placeCode })
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, params.id)))
    .get();
  if (!record) throw new Response("Not found", { status: 404 });

  const history = await loadRecordHistory(db, { context, request, recordType: "place", recordId: record.id });
  return { record, standard: tenant.descriptiveStandard, ...history };
}

export default function PlaceHistoryPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { record, standard, ...history } = loaderData;
  return (
    <RecordHistory
      eyebrow={t("mergeEyebrowPlaces")}
      recordType="place"
      record={record}
      recordTo={`/admin/places/${record.id}`}
      standard={standard}
      history={history}
    />
  );
}

// @version v0.12.0
