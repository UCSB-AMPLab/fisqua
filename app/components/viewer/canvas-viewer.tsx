/**
 * Viewer — one canvas of a manifest, opened at a box
 *
 * This component deals with showing one page image beside a query's
 * evidence: OpenSeadragon over the image service of one canvas of a
 * IIIF manifest, opened fitted to a box in the image's pixels, with the
 * box outlined in indigo. It is the viewer a crop opens "beside it, at
 * that spot", and it needs no Fisqua volume: a crop names its manifest,
 * canvas and image service, which may be another description's.
 *
 * The tile source comes from what the filing stored with the crop, so
 * the viewer does not depend on the manifest at all. A service of level
 * 1 or 2, or of level 0 with a tile grid, is read through its
 * `info.json`. A level 0 service that lists no tiles serves only the
 * whole image (`full/max`, or `full/full` for version 2), which
 * OpenSeadragon then shows as a single image.
 *
 * OpenSeadragon is the vendored copy (`/vendor/openseadragon.min.js`),
 * loaded once on first use. The cataloguing viewer is not touched.
 * The zoom buttons and the close button are the only chrome.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus, X } from "lucide-react";
import type { Region } from "../../lib/iiif-region";

const OSD_SCRIPT = "/vendor/openseadragon.min.js";

export interface CanvasImage {
  imageServiceId: string;
  serviceVersion: 2 | 3;
  level: 0 | 1 | 2;
  imageSize: { width: number; height: number };
  tiles: { width: number; height: number; scaleFactors: number[] }[];
}

/** Loads a script once; a failed tag is removed so a later call tries again. */
function loadScript(src: string): Promise<void> {
  const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
  if (existing && (window as any).OpenSeadragon) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", () => resolve());
    script.addEventListener("error", () => {
      script.remove();
      reject(new Error(`Failed to load script: ${src}`));
    });
    if (!existing) {
      script.src = src;
      document.head.appendChild(script);
    }
  });
}

/** What OpenSeadragon is given for an image: its `info.json`, or the whole image when a level 0 service lists no tiles. */
export function canvasTileSource(image: CanvasImage): string | { type: "image"; url: string } {
  const base = image.imageServiceId.replace(/\/+$/, "");
  if (image.level === 0 && image.tiles.length === 0) {
    return { type: "image", url: `${base}/full/${image.serviceVersion === 3 ? "max" : "full"}/0/default.jpg` };
  }
  return `${base}/info.json`;
}

export function CanvasViewer({
  image,
  box,
  title,
  caption,
  onClose,
}: {
  image: CanvasImage;
  box: Region;
  title: string;
  caption?: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("queries");
  const host = useRef<HTMLDivElement>(null);
  const viewer = useRef<any>(null);
  const [failed, setFailed] = useState(false);
  const source = canvasTileSource(image);
  const key = typeof source === "string" ? source : source.url;

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    loadScript(OSD_SCRIPT)
      .then(() => {
        if (cancelled || !host.current) return;
        const OSD = (window as any).OpenSeadragon;
        const v = OSD({
          element: host.current,
          tileSources: source,
          showNavigationControl: false,
          crossOriginPolicy: "Anonymous",
          visibilityRatio: 0.5,
          gestureSettingsMouse: { scrollToZoom: true, clickToZoom: false, dblClickToZoom: true },
        });
        v.addHandler("open", () => {
          const item = v.world.getItemAt(0);
          if (!item) return;
          // A single image is shown at its own pixel size; scale the box to it.
          const size = item.getContentSize();
          const sx = size.x / image.imageSize.width;
          const sy = size.y / image.imageSize.height;
          const rect = item.imageToViewportRectangle(box.x * sx, box.y * sy, box.w * sx, box.h * sy);
          const outline = document.createElement("div");
          outline.className = "pointer-events-none border-2 border-indigo";
          v.addOverlay({ element: outline, location: rect });
          const pad = Math.max(rect.width, rect.height) * 0.6;
          v.viewport.fitBounds(new OSD.Rect(rect.x - pad, rect.y - pad, rect.width + 2 * pad, rect.height + 2 * pad), true);
        });
        v.addHandler("open-failed", () => setFailed(true));
        viewer.current = v;
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
      viewer.current?.destroy?.();
      viewer.current = null;
    };
    // The box and the image's address decide what is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, box.x, box.y, box.w, box.h]);

  const zoom = (by: number) => viewer.current?.viewport.zoomBy(by);

  return (
    <aside aria-label={title} className="flex flex-col rounded-lg border border-stone-200 bg-white p-3 shadow-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="font-sans text-sm font-semibold text-indigo">{title}</p>
        <div className="flex items-center gap-1">
          <button type="button" aria-label={t("zoomIn")} onClick={() => zoom(1.4)} className="rounded-md p-1.5 text-indigo hover:bg-stone-100">
            <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button type="button" aria-label={t("zoomOut")} onClick={() => zoom(1 / 1.4)} className="rounded-md p-1.5 text-indigo hover:bg-stone-100">
            <Minus size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button type="button" aria-label={t("closeViewer")} onClick={onClose} className="rounded-md p-1.5 text-indigo hover:bg-stone-100">
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div ref={host} className="h-[34rem] w-full rounded-md bg-stone-100" data-testid="canvas-viewer-stage" />
      {failed && <p className="mt-2 font-sans text-13 text-stone-600">{t("viewerFailed")}</p>}
      {caption && <p className="mt-2 font-sans text-13 text-stone-500">{caption}</p>}
    </aside>
  );
}

// @version v0.12.0
