/**
 * Queries — one crop of a page image, in the page
 *
 * This component deals with showing a query's crop where the evidence
 * is read: the box of the page image the filer cut, drawn from the
 * image service as the filing stored it (`cropView` in
 * `app/lib/iiif-region.ts`: one region request for a level 1 or 2
 * service, the tiles that cover the box for a level 0 one, or the whole
 * image clipped to the box when a level 0 service lists no tiles). Its
 * caption names the crop and, when the crop is cut from another
 * record's images, that record's code. Choosing the crop opens the page
 * viewer beside it at that box; the crop open in the viewer is outlined
 * and says so.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { cropView, type CropImage, type Region } from "../../lib/iiif-region";

export const CROP_WIDTH = 240;

export function CropFigure({
  crop,
  otherCode,
  open,
  onOpen,
}: {
  crop: CropImage & { region: Region; label: string };
  otherCode?: string | null;
  open: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation("queries");
  const view = cropView(crop, CROP_WIDTH);
  return (
    <figure className={`flex w-[240px] flex-col gap-1.5 rounded-lg border bg-white p-2 ${open ? "border-indigo" : "border-stone-200"}`}>
      <button type="button" onClick={onOpen} aria-label={`${crop.label}: ${t("openInViewer")}`} className="block overflow-hidden rounded-md bg-stone-100">
        {view.kind === "region" ? (
          <img src={view.url} alt={crop.label} width={view.display.width} height={Math.round(view.display.height)} className="block" />
        ) : (
          <span className="relative block overflow-hidden" style={{ width: view.display.width, height: view.display.height }}>
            <span
              className="absolute left-0 top-0 block origin-top-left"
              style={{ width: view.clip.width, height: view.clip.height, transform: `scale(${view.scale})` }}
            >
              {view.tiles.map((tile) => (
                <img
                  key={tile.url}
                  src={tile.url}
                  alt=""
                  className="absolute max-w-none"
                  style={{ left: tile.left, top: tile.top, width: tile.width, height: tile.height }}
                />
              ))}
            </span>
          </span>
        )}
      </button>
      <figcaption className="flex flex-col gap-0.5 font-sans text-13">
        <span className="text-stone-700">{crop.label}</span>
        {otherCode && <span className="text-stone-500">{t("cropOtherRecord", { code: otherCode })}</span>}
        <button type="button" onClick={onOpen} className="self-start font-semibold text-indigo underline-offset-2 hover:underline">
          {open ? t("inViewer") : t("openInViewer")}
        </button>
      </figcaption>
    </figure>
  );
}

// @version v0.12.0
