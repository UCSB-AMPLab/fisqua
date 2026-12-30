/**
 * Descriptions Admin — Comments
 *
 * This route deals with the comment threads on a description: what the
 * people who work on the record write to each other about it. Threads are
 * started, answered, resolved, edited and deleted here, and are never
 * published.
 *
 * Staff who work in records may open it, for the workspace's own records.
 * It belongs to the work system. The loader and the action live in
 * `app/lib/record-comments-page.server.ts`, and check all of this.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { RecordComments } from "../components/admin/record-comments";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.descriptions.$id.comments";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, args.data?.record?.name, heading("threads:title"), heading("descriptions_admin:page_title"));
}

export async function loader(args: Route.LoaderArgs) {
  const { loadComments } = await import("../lib/record-comments-page.server");
  return loadComments(args, "description");
}

export async function action(args: Route.ActionArgs) {
  const { actOnComments } = await import("../lib/record-comments-page.server");
  return actOnComments(args, "description");
}

export default function DescriptionCommentsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("descriptions_admin");
  const { record, threads, userId, assignees } = loaderData;
  return <RecordComments eyebrow={t("page_title")} record={record} recordTo={`/admin/descriptions/${record.id}`} threads={threads} userId={userId} assignees={assignees} />;
}

// @version v0.12.0
