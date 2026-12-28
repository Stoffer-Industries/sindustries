import { describe, it, expect, vi } from 'vitest';
import { pickAnchorCard, captureScrollAnchor, restoreScrollAnchor } from './scrollAnchor';

// Task 19690ed8 - the board visibly jumps while Tom is watching it.
//
// The rows keep their order across a background catch-up (the reconciliation
// is BY ID), but the content ABOVE the card the viewer is reading can still
// change height - a card above was archived, or a card above changed its own
// fields and moved column. The card the viewer was reading then slides out
// from under them. The scroll anchor is the other half of AC2: after a
// background catch-up the board puts that card back where it was.

const VIEWPORT = 800;

function card(id, top, height = 100) {
  return { id, top, bottom: top + height };
}

describe('pickAnchorCard', () => {
  it('picks the topmost card that is still visible', () => {
    const entries = [card('below', 900), card('visible', 200), card('above', -150, 80)];
    expect(pickAnchorCard(entries, VIEWPORT)?.id).toBe('visible');
  });

  it('ignores cards entirely above or entirely below the viewport', () => {
    expect(pickAnchorCard([card('above', -200, 100)], VIEWPORT)).toBeNull();
    expect(pickAnchorCard([card('below', 900)], VIEWPORT)).toBeNull();
  });

  it('keeps a card that straddles the top edge - it is the one being read', () => {
    const entries = [card('straddling', -40, 100)];
    expect(pickAnchorCard(entries, VIEWPORT)?.id).toBe('straddling');
  });

  it('skips entries with no usable geometry', () => {
    const entries = [{ id: 'broken', top: NaN, bottom: NaN }, card('good', 10)];
    expect(pickAnchorCard(entries, VIEWPORT)?.id).toBe('good');
  });
});

describe('captureScrollAnchor', () => {
  it('records the anchor card, its viewport position and the scroll offset', () => {
    const anchor = captureScrollAnchor({
      entries: [card('a', 200), card('b', 10)],
      viewportHeight: VIEWPORT,
      scrollY: 420
    });
    expect(anchor).toEqual({ id: 'b', top: 10, scrollY: 420 });
  });

  it('returns null when no card is on screen', () => {
    expect(captureScrollAnchor({ entries: [], viewportHeight: VIEWPORT, scrollY: 0 })).toBeNull();
  });
});

describe('restoreScrollAnchor', () => {
  it('scrolls back by the amount the content above the anchor moved', () => {
    const scrollBy = vi.fn();
    // The anchor was 10px from the top of the viewport. After the catch-up
    // the card above it grew by 60px, so the anchor now sits at 70px.
    const restored = restoreScrollAnchor(
      { id: 'b', top: 10, scrollY: 420 },
      { entries: [card('b', 70)], scrollY: 420, scrollBy }
    );
    expect(restored).toBe(true);
    expect(scrollBy).toHaveBeenCalledWith(60);
  });

  it('does nothing when the anchor did not move', () => {
    const scrollBy = vi.fn();
    const restored = restoreScrollAnchor(
      { id: 'b', top: 10, scrollY: 420 },
      { entries: [card('b', 10)], scrollY: 420, scrollBy }
    );
    expect(restored).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('does not undo a scroll the viewer made after the anchor was captured', () => {
    const scrollBy = vi.fn();
    const restored = restoreScrollAnchor(
      { id: 'b', top: 10, scrollY: 420 },
      { entries: [card('b', 70)], scrollY: 500, scrollBy }
    );
    expect(restored).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('leaves the scroll alone when the anchored card is gone', () => {
    const scrollBy = vi.fn();
    const restored = restoreScrollAnchor(
      { id: 'b', top: 10, scrollY: 420 },
      { entries: [card('other', 70)], scrollY: 420, scrollBy }
    );
    expect(restored).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('is a no-op without an anchor', () => {
    const scrollBy = vi.fn();
    expect(restoreScrollAnchor(null, { entries: [], scrollY: 0, scrollBy })).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
