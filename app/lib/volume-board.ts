/**
 * The Volume Board — what a row carries
 *
 * This module deals with the shape of the volume board's table, for the
 * screens that show it (the board and a project's Overview). The read
 * that fills it lives in `./volume-board.server.ts`; the shape lives
 * here, apart from it, so the screens can import it without reaching a
 * server module.
 *
 * A row is one volume description. Each module has a cell: the stage the
 * module gives the volume (`none` when it holds nothing for it), what to
 * warn of, and the module's screen when the reader may open it. The
 * open tasks are those the reader sees, as cards, each linked only when
 * its page opens for them, with the number of any beyond the ones listed.
 *
 * `BOARD_MODULES` names the modules that can hold a volume, which the
 * "held by" filter offers. Export is not one: it holds nothing of its
 * own, and its stage is read from the description.
 *
 * @version v0.12.0
 */
import type { TaskCardRow } from "./tasks/cards";

export const BOARD_COLUMNS = ["capture", "processing", "preservation", "cataloguing", "export"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export const BOARD_MODULES = ["capture", "pipeline", "preservation", "cataloguing"] as const;
export type BoardModule = (typeof BOARD_MODULES)[number];

/** `changed`: edited since the last export. */
export type BoardWarning = "failing" | "overdue" | "restricted" | "changed";

export interface BoardCell {
  stage: string;
  warnings: BoardWarning[];
  href: string | null;
}

export interface BoardRow {
  id: string;
  title: string;
  code: string;
  href: string | null;
  cells: Record<BoardColumn, BoardCell>;
  tasks: TaskCardRow[];
  moreTasks: number;
}

export interface BoardFilter {
  q: string;
  project: string;
  held: BoardModule | "";
  tasks: boolean;
}

export interface VolumeBoardPage {
  rows: BoardRow[];
  total: number;
  /** 1-based. */
  page: number;
  pageSize: number;
  filter: BoardFilter;
}

// @version v0.12.0
