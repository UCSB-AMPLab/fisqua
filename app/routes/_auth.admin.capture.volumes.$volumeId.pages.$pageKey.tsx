/**
 * Digitization — One Page of a Volume
 *
 * This page shows one page of a volume: the original photograph beside
 * the processed page, what can be asked of it, and what happened to it
 * (`components/capture/volume/volume-page-screen.tsx`). It is for the
 * people of the Volumes screen, and a page that is not in the volume is a
 * bare 404 (`loadVolumePageView`).
 *
 * @version v0.12.0
 */
import { tenantContext, userContext } from "../context";
import { VolumePageScreen } from "../components/capture/volume/volume-page-screen";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.pages.$pageKey";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, args.data?.volume.referenceCode, heading("capture:volume.list"));
}

export async function loader({ context, params }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { loadVolumePageView } = await import("~/lib/capture/volume-page.server");
  const env = context.cloudflare.env;
  return loadVolumePageView(drizzle(env.DB), tenant, user, params.volumeId, params.pageKey, Date.now(), env.PIPELINE_SCRIPT_VERSION ?? "");
}

export default function VolumePageRoute({ loaderData }: Route.ComponentProps) {
  return <VolumePageScreen data={loaderData} />;
}

// @version v0.12.0
