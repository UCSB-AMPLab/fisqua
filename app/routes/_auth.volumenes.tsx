/**
 * The Volume Board
 *
 * This route shows how far each volume of the workspace is: one row per
 * volume, with its stage in capture, processing, preservation,
 * cataloguing and export, and its open tasks. It changes nothing.
 *
 * Who sees what: every volume for the workspace's admins and the
 * cataloguing area's admin; for anyone else, the volumes held by the
 * projects they belong to. Volunteers are refused (403), and the page
 * does not exist in a workspace without the work system. The loader
 * lives in `app/lib/volume-board.server.ts`.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { VolumeFilters } from "../components/work/volume-filters";
import { VolumeTable } from "../components/work/volume-table";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.volumenes";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("volume_board:title"));
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { loadVolumeBoard } = await import("../lib/volume-board.server");
  return loadVolumeBoard(request, context as any);
}

export default function VolumeBoardPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("volume_board");
  const { board, projects } = loaderData;
  const { q, project, held, tasks } = board.filter;
  const filtered = q !== "" || project !== "" || held !== "" || tasks;
  return (
    <div className="mx-auto max-w-[96rem]">
      <h1 className="font-serif text-3xl font-semibold text-stone-700">{t("title")}</h1>
      <p className="mt-1 max-w-3xl font-serif text-15 text-stone-600">{t("intro")}</p>
      <div className="mb-4 mt-4">
        <VolumeFilters filter={board.filter} projects={projects} />
      </div>
      <VolumeTable board={board} empty={filtered ? t("empty_filtered") : t("empty")} />
    </div>
  );
}

// @version v0.12.0
