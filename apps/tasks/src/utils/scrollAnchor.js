/**
 * Scroll anchor for the board (task 19690ed8).
 *
 * The board reconciles a background catch-up BY ID, so the rows keep their
 * order - but the CONTENT ABOVE the card the viewer is reading can still
 * change height: a card above was archived, or a card above changed its own
 * display-relevant fields and moved into another column. When that happens
 * the card the viewer was reading slides out from under them, and a silent
 * background catch-up reads as the board "jumping".
 *
 * The anchor is the topmost card still visible in the viewport plus where
 * it sits in that viewport. After a background catch-up the board puts that
 * card back where it was, so the catch-up is invisible to somebody reading
 * the board.
 *
 * The DOM is injected rather than reached for directly, so the behaviour is
 * unit-testable without a browser and the same code can be exercised with
 * synthetic card geometry.
 */

/**
 * Pick the card the viewer is reading: the topmost card that is still
 * visible in the viewport. Cards entirely above or entirely below the
 * viewport are not anchors - a card above the viewport is exactly the thing
 * whose removal shifts the content, and a card below the viewport cannot
 * shift the viewport at all.
 *
 * @param {Array<{id: string, top: number, bottom: number}>} entries
 * @param {number} viewportHeight
 */
export function pickAnchorCard(entries, viewportHeight) {
  let best = null;
  for (const entry of entries) {
    if (!entry) continue;
    const { top, bottom } = entry;
    if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue;
    // Entirely above the viewport.
    if (bottom <= 0) continue;
    // Entirely below the viewport.
    if (top >= viewportHeight) continue;
    if (!best || top < best.top) best = entry;
  }
  return best;
}

/**
 * Capture the current reading position.
 *
 * @param {{entries: Array, viewportHeight: number, scrollY: number}} input
 * @returns {{id: string, top: number, scrollY: number} | null}
 */
export function captureScrollAnchor({ entries, viewportHeight, scrollY }) {
  const card = pickAnchorCard(entries ?? [], viewportHeight);
  if (!card) return null;
  return { id: String(card.id), top: card.top, scrollY };
}

/**
 * Put the anchored card back where it was, after a background catch-up
 * changed the height of the content above it.
 *
 * Returns true when a scroll was issued. Two guards keep this from fighting
 * the viewer:
 *
 *  - the anchor is only honoured while the viewport has not been scrolled
 *    since it was captured (a stale anchor must not undo a scroll the
 *    viewer just made);
 *  - a card that no longer exists cannot be restored, and then the board
 *    leaves the scroll alone rather than guessing.
 *
 * @param {{id: string, top: number, scrollY: number} | null} anchor
 * @param {{entries: Array, scrollY: number, scrollBy: (delta: number) => void}} input
 */
export function restoreScrollAnchor(anchor, { entries, scrollY, scrollBy }) {
  if (!anchor) return false;
  if (scrollY !== anchor.scrollY) return false;
  const entry = (entries ?? []).find((candidate) => candidate && String(candidate.id) === String(anchor.id));
  if (!entry) return false;
  const delta = entry.top - anchor.top;
  if (!Number.isFinite(delta) || delta === 0) return false;
  scrollBy(delta);
  return true;
}
