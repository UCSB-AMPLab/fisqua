/**
 * Digitization — One Volume
 *
 * This page shows one volume Fisqua processes: where it stands, its
 * pages and its history, and the changes asked of its pages once it is
 * published (`components/capture/volume/volume-screen.tsx`). It is for
 * the people of the Volumes screen: `loadVolumeView` answers a bare 404
 * without the digitization capability or for a volume of another
 * workspace, and a bare 403 for anyone else. The history is read only for
 * its tab. The changes are posted to the volume's changes route.
 *
 * The filter of the pages (`show`) changes nothing the loader reads, so
 * the page is not read again for it.
 *
 * @version v0.12.0
 */
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { tenantContext, userContext } from "../context";
import { VolumeScreen } from "../components/capture/volume/volume-screen";
import { chosen, VOLUME_TABS } from "../lib/capture/volume-page";
import { heading, pageMeta } from "../lib/page-title";
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, args.data?.volume.referenceCode, heading("capture:volume.list"));
}

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { loadVolumeHistory, loadVolumeView } = await import("~/lib/capture/volume-page.server");
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const volume = await loadVolumeView(db, tenant, user, params.volumeId, Date.now(), env.PIPELINE_SCRIPT_VERSION ?? "");
  const tab = chosen(VOLUME_TABS, new URL(request.url).searchParams.get("tab"));
  return { volume, history: tab === "history" ? await loadVolumeHistory(db, tenant.id, volume.id) : null };
}

export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  if (!formMethod && currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search) {
    return currentUrl.searchParams.get("tab") !== nextUrl.searchParams.get("tab");
  }
  return defaultShouldRevalidate;
}

export default function VolumeRoute({ loaderData }: Route.ComponentProps) {
  return <VolumeScreen key={loaderData.volume.id} volume={loaderData.volume} history={loaderData.history} />;
}

// @version v0.12.0
