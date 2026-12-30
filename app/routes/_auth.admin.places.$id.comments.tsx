/**
 * Places Admin — Comments
 *
 * This route deals with the comment threads on a place: what the
 * people who work on the record write to each other about it. Threads are
 * started, answered, resolved, edited and deleted here, and are never
 * published.
 *
 * Staff who work in authorities may open it, in a workspace with that
 * capability, for a shared record or one of the workspace's own.
 * It belongs to the work system. The loader and the action live in
 * `app/lib/record-comments-page.server.ts`, and check all of this.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { RecordComments } from "../components/admin/record-comments";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.places.$id.comments";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, args.data?.record?.name, heading("threads:title"), heading("places:title"));
}

export async function loader(args: Route.LoaderArgs) {
  const { loadComments } = await import("../lib/record-comments-page.server");
  return loadComments(args, "place");
}

export async function action(args: Route.ActionArgs) {
  const { actOnComments } = await import("../lib/record-comments-page.server");
  return actOnComments(args, "place");
}

export default function PlaceCommentsPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("authorities");
  const { record, threads, userId, assignees } = loaderData;
  return <RecordComments eyebrow={t("mergeEyebrowPlaces")} record={record} recordTo={`/admin/places/${record.id}`} threads={threads} userId={userId} assignees={assignees} />;
}

// @version v0.12.0
