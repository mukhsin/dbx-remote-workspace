/**
 * Shared caps for the log explorer, mirroring the backend's (PLAN_M4
 * contract decision 9): the tail buffer holds the same bound as
 * MAX_RETURN_LINES so a full buffer can ride one search-sized response.
 */

export const MAX_TAIL_LINES = 20000;
/** Largest page the backend honors (main.rs MAX_PAGE_SIZE); the UI never
 * requests more and an over-range envelope value clamps back to this. */
export const MAX_PAGE_SIZE = 500;
/** Fixed row height (px) of the virtualized entry list. */
export const ENTRY_ROW_HEIGHT = 24;
/** Rows rendered above and below the viewport in the virtualized list. */
export const VIRTUAL_OVERSCAN = 8;
/** Highlight segments bounded per row so a pathological match can't loop. */
export const MAX_HIGHLIGHT_SEGMENTS = 200;
