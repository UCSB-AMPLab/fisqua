/**
 * Repositories Admin — History
 *
 * This route deals with the history of a repository: one list, newest first,
 * of the changes to its fields, the imports that wrote it
 * and the tasks that covered it, fifty at a time. It exports no action:
 * nothing on the page changes the record.
 *
 * Staff who work in records may open it, for the workspace's own records.
 * What each entry may name is decided in the read itself.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { tenantContext, userContext } from "../context";
import { RecordHistory } from "../components/admin/record-history";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.repositories.$id.history";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, args.data?.record?.name, heading("history:title"), heading("repositories:title"));
}

export async function loader({ params, request, context }: Route.LoaderArgs) {
  const { and, eq } = await import("drizzle-orm");
  const { drizzle } = await import("drizzle-orm/d1");
  const { repositories } = await import("../db/schema");
  const { requireAreaWork } = await import("../lib/user-access.server");
  const { loadRecordHistory } = await import("../lib/record-history.server");

  const user = context.get(userContext);
  requireAreaWork(user, "records");
  const tenant = context.get(tenantContext);

  const db = drizzle(context.cloudflare.env.DB);
  const record = await db
    .select({ id: repositories.id, name: repositories.name, code: repositories.code })
    .from(repositories)
    .where(and(eq(repositories.tenantId, tenant.id), eq(repositories.id, params.id)))
    .get();
  if (!record) throw new Response("Not found", { status: 404 });

  const history = await loadRecordHistory(db, { context, request, recordType: "repository", recordId: record.id });
  return { record, standard: tenant.descriptiveStandard, ...history };
}

export default function RepositoryHistoryPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("repositories");
  const { record, standard, ...history } = loaderData;
  return (
    <RecordHistory
      eyebrow={t("title")}
      recordType="repository"
      record={record}
      recordTo={`/admin/repositories/${record.id}`}
      standard={standard}
      history={history}
    />
  );
}

// @version v0.12.0
