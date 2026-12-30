/**
 * Digitization — What the Page of a Volume Shows
 *
 * This module deals with the shapes and the decisions the volume page
 * and the page of one of its pages share between the server, which reads
 * them (`volume-page.server.ts`), and the components that draw them. It
 * imports nothing from the server.
 *
 *   - `VolumeView` is the volume: where it stands, its images as they are
 *     published, its description, and what can be asked of its pages.
 *   - `VolumeSheetPage` is one of its pages in the sheet, numbered as in
 *     the published list.
 *   - `HistoryEntry` is one thing that happened to the volume, or to one
 *     page, as it is stored.
 *   - `whereNext` says, for a volume that is not published, which text
 *     tells what is happening and which screen has its next step. While
 *     the check of its pages is not ready there is no such screen, and
 *     the text of the wait is the one the Volumes screen has.
 *   - `offeredChanges` lists what can be asked of a page: the full image
 *     of a cropped page, or the crop of a page kept whole, never both,
 *     because the runner makes the same crop of the same photograph. A
 *     new capture is asked of a scanner, so not of a volume registered
 *     from a file.
 *   - `appliedSettings` puts the settings of a run into the names of the
 *     sentences that describe them.
 *
 * @version v0.12.0
 */
import type { CaptureQcReason, PageAnswer, PageCheckOutcome, QcProblem } from "../validation/enums";
import type { ChangeRefusal, MarkedPage, PageChange } from "../pipeline/volume-changes.server";
import type { ScreenState } from "./screens";

export const VOLUME_TABS = ["pages", "history"] as const;
export type VolumeTab = (typeof VOLUME_TABS)[number];
export const PAGE_FILTERS = ["all", "flagged", "changes"] as const;
export type PageFilter = (typeof PAGE_FILTERS)[number];

/** A value of the address, or the first of the list when it is none of them. */
export const chosen = <T extends string>(list: readonly T[], value: string | null): T => list.find((v) => v === value) ?? list[0];

export const volumeAddress = (volumeId: string) => `/admin/capture/volumes/${encodeURIComponent(volumeId)}`;
export const pageAddress = (volumeId: string, pageKey: string) => `${volumeAddress(volumeId)}/pages/${encodeURIComponent(pageKey)}`;

export interface VolumeSheetPage {
  pageKey: string;
  /** The page's place in the published list, from 1. */
  position: number;
  quarterTurns: number;
  /** The runner's codes on the page in the run whose images are shown. */
  flags: string[];
  /** The page is kept with its full image. */
  fullImage: boolean;
}

export interface VolumeView {
  id: string;
  referenceCode: string;
  title: string;
  /** Null for a volume that no scanner or file handed over. */
  state: ScreenState | null;
  /** What the check of the pages waits for, while they have to be checked and there is no check yet. */
  checkWait: "flags" | "check" | null;
  description: {
    id: string;
    published: boolean;
    /** Whether the person may open the description in Fisqua. */
    mayOpen: boolean;
    /** Its page on the workspace's public site, when it is published there. */
    publicPage: { url: string; site: string } | null;
  };
  /** When the images readers see were published; null when none are. */
  imagesPublishedAt: number | null;
  facts: {
    captured: { at: number; photographs: number } | null;
    captureQc: { at: number; done: boolean; approved: number; rejected: number; excluded: number; openings: number } | null;
    processed: { at: number; pages: number } | null;
    checked: { at: number; answered: number } | null;
  };
  /** Where the processed pages are read from; null when there are none. */
  imageBase: string | null;
  /** The delivery whose photographs the pages shown were made from; null when it is not known. */
  deliveryId: string | null;
  /** Whether that delivery's previews can be read. */
  previews: boolean;
  pages: VolumeSheetPage[];
  changes: {
    /** Whether the person may mark and send. */
    may: boolean;
    /** The volume's last run, which every write names. */
    runId: string | null;
    /** The volume was registered from a file, with no scanner to ask for a new capture. */
    fromFile: boolean;
    listId: string | null;
    revision: number;
    marks: MarkedPage[];
    /** Why nothing can be marked or sent now. */
    refusal: ChangeRefusal | null;
    /** The settings or the runner are newer than those it was processed with. */
    outdated: boolean;
  };
}

export type AppliedSetting = "crop_black" | "crop" | "brighten" | "contrast" | "levels" | "bilevel";

export type HistoryEntry = { at: number; person: string | null } & (
  | { kind: "delivered"; again: boolean; openings: number; route: "link" | "file" }
  | { kind: "capture_qc"; approved: number; rejected: number; excluded: number; openings: number; people: string[] }
  | { kind: "processed"; status: "running" | "done" | "failed"; pages: number; settings: AppliedSetting[]; whole: number }
  | { kind: "checked"; outcome: PageCheckOutcome; answered: number }
  | { kind: "changes_sent"; outcome: PageCheckOutcome; pages: number }
  | { kind: "answered"; answer: PageAnswer; asked: boolean; reason: CaptureQcReason | null; note: string | null }
  | { kind: "capture_asked"; position: number | null; reason: CaptureQcReason | null; problem: QcProblem | null; note: string | null }
  | { kind: "capture_withdrawn"; position: number | null }
  | { kind: "published" }
);

/** What the page of one page shows. */
export interface VolumePageView {
  volume: Omit<VolumeView, "pages" | "facts">;
  page: VolumeSheetPage;
  /** The keys of the pages before and after it. */
  previous: string | null;
  next: string | null;
  history: HistoryEntry[];
}

/** What can be asked of a page (module header). */
export const offeredChanges = (page: Pick<VolumeSheetPage, "fullImage">, changes: Pick<VolumeView["changes"], "fromFile">): PageChange[] => [
  ...(changes.fromFile ? [] : (["recapture"] as const)),
  page.fullImage ? "crop_again" : "full_image",
];

/** The text of a volume that is not published, and the screen with its next step or the text of what it waits for. */
export function whereNext(
  volumeId: string,
  state: ScreenState | null,
  checkWait: VolumeView["checkWait"],
): { text: string; to: string; link: string } | { text: string; wait: string } | null {
  const volumes = { to: "/admin/capture/volumes", link: "volume.go.volumes" };
  switch (state) {
    case null:
    case "published":
      return null;
    case "in_capture_qc":
      return { text: "volume.now.in_capture_qc", to: `/admin/capture/qc/${encodeURIComponent(volumeId)}`, link: "volume.go.capture_qc" };
    case "retakes_requested":
      return { text: "volume.now.retakes_requested", to: "/admin/capture/retakes", link: "volume.go.retakes" };
    case "pages_to_check":
      if (checkWait !== null) return { text: "volume.now.pages_to_check", wait: checkWait === "flags" ? "check.refused.flags_pending" : "volumes.why.check_waiting" };
      return { text: "volume.now.pages_to_check", to: `/admin/capture/qc/${encodeURIComponent(volumeId)}?view=check`, link: "volume.go.page_check" };
    default:
      return { text: `volume.now.${state}`, ...volumes };
  }
}

/** The parameters of the preprocess and render stages of a stored recipe. */
export interface StoredStages {
  preprocess: { run?: boolean; params?: Record<string, unknown> } | null;
  render: { run?: boolean; params?: Record<string, unknown> } | null;
}

/** What a run's settings did to its pages, in the order it was done (module header). */
export function appliedSettings({ preprocess, render }: StoredStages): AppliedSetting[] {
  if (!preprocess?.run) return [];
  const pre = preprocess.params ?? {};
  const out: AppliedSetting[] = [];
  if (pre.crop !== "off") out.push(pre.surround === "black" ? "crop_black" : "crop");
  if (pre.brighten === "on") out.push("brighten");
  if (typeof pre.clahe_clip === "number" && pre.clahe_clip > 0) out.push("contrast");
  if (typeof pre.autolevel_mode === "string" && pre.autolevel_mode !== "off") out.push("levels");
  const binarise = render?.params?.binarise;
  if (typeof binarise === "string" && binarise !== "none") out.push("bilevel");
  return out;
}

// @version v0.12.0
