---
status: approved
task_id: 3ce7d26e-61cc-450b-ba07-9ddec8c64f47
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech design — task board mobile column sizing and card layout

**Task:** `3ce7d26e-61cc-450b-ba07-9ddec8c64f47` — "💻 Improve task board mobile column
sizing and card layouts" (`open` / medium, assignee Rowan, `taskType: code`).
**Repository:** `Stoffer-Industries/sindustries`.
**Branch:** `task-3ce7d26e-task-board-mobile-layout` (off `origin/main` @ `b93ebd70`).
**Worktree:** `/Volumes/WD1/worktrees/rowan/task-3ce7d26e-board-mobile-layout`.
**App:** `apps/tasks` (Vite + React, Playwright e2e, Vitest unit).
**Product spec:** `n/a` — no brain spec; the source is Tom's Telegram report
(`apps/tasks` topic, message 22420, 2026-12-15) with an attached iPhone screenshot.

---

## 1. Product intent

Tom opened the Tasks board on his iPhone and reported three things:

1. The status columns are too narrow on a phone — he wants **one column per screen**, swipeable.
2. The urgency badge and the tags **wrap one letter per line** into vertical strips.
3. Cards have **too much empty vertical space** and the metadata (assignee/avatar, date,
   identifier) is awkwardly placed.

The board is the primary surface for the whole agent team, and it is the surface Tom checks
from a phone. Today the phone board is a 240px-wide desktop board squeezed into 375px of
viewport: four columns at a fixed 240px minimum inside a 375px viewport, so ~1.5 columns are
visible, and the card footer is starved down to ~26px for its tags row.

**Goal:** on a phone, the board reads as a sequence of full-width, snapped status columns,
and every card inside one column is legible without vertical letter strips.

---

## 2. What is broken today (measured, not asserted)

### 2.1 The column width at phone widths is a fixed 240px, not the viewport

`apps/tasks/src/styles/task.css:251-255`

```css
@media (max-width: 768px) {
  .board {
    grid-template-columns: repeat(var(--visible-columns, 5), minmax(240px, 1fr));
    overflow-x: auto;
  }
}
```

`--visible-columns` is the count of selected statuses (`apps/tasks/src/App.jsx:57-58`; the
default selection is `open, ready, doing, acceptance` → **4 columns**). At a 375px viewport:

- `.board-wrap` padding `12px 12px 8px` (`task.css:153-163`) → 351px of content.
- 4 tracks × 240px + 3 × 12px gaps = 996px of grid content inside a 351px box.
- The tracks resolve to their 240px minimum (`1fr` cannot shrink below `minmax(240px, …)`),
  so **each column is 240px** and the board scrolls horizontally inside `.board` — which is
  the only element with `overflow-x: auto` at this width, so `.board` is the horizontal
  scroller. `.board-wrap`'s own `overflow-x: auto` (`task.css:160`) never engages because
  `.board` is `width: 100%` of it.

Net effect at 375px: **1.56 columns visible**, each 240px wide, with no scroll snapping — a
swipe stops wherever momentum carries it.

### 2.2 The letter-strip bug is a footer starvation problem, not a badge problem

`apps/tasks/src/components/TaskCardSummary.jsx:62-93` renders the card footer as **one flex
row**: a tags row and a meta row side by side.

```css
/* task.css:61-93 */
.task-card-footer        { display: flex; gap: 12px; justify-content: space-between; }
.task-card-footer-tags   { display: flex; flex: 1; flex-wrap: wrap; gap: 6px; min-width: 0; }
.task-card-footer-tags .si-badge { max-width: 100%; overflow-wrap: anywhere; }
.task-card-footer-meta   { display: flex; flex-shrink: 0; gap: 10px; margin-left: auto; }
```

The meta row is `flex-shrink: 0`, so it takes its full width first; the tags row (`flex: 1`)
takes what is left. Doing the arithmetic at a 375px viewport, inside a 240px column:

| box | width |
|---|---|
| column track | 240px |
| minus `.si-card-container__content` padding 12px × 2 (`packages/ui/src/react/kit-pulse.css:198-204`) | 216px |
| minus `.si-card` padding `var(--si-space-5)` = 20px × 2 (`packages/design-tokens/styles.css:139`) | **176px** |
| minus meta row: ID button 28px + avatar stack 24px + date ≈ 66px + 2 gaps × 10px | −138px |
| minus the footer gap 12px | **26px for the tags row** |

A 26px tags row cannot hold the word "production". `.si-badge` (`packages/ui/src/react/base.css:143-156`)
sets **no** `white-space`, and the app rule at `task.css:80-83` adds
`overflow-wrap: anywhere` — so the word is allowed to break at *every* character. The badge
becomes a vertical stack of single letters, and the card's height grows by the badge height
instead of shrinking. That is exactly Tom's report: "urgency/tag labels wrapping one letter
per line, excessive card height".

The `overflow-wrap: anywhere` rule was added deliberately ("the badge breaks the word rather
than painting over the footer meta next to it", `task.css:78-79`). It is the right instinct
— a badge must never paint outside its card — but it is the wrong instrument when the real
problem is that the row is 26px wide. Breaking at any character is the correct *last resort*,
not the first line of defence.

**This is not a phone-only defect.** The same arithmetic gives ~27px of tags row at a 1024px
viewport with 4 columns (241px tracks → 177px card content → 27px tags row). The existing
narrow-width e2e suite (`apps/tasks/test/e2e/card-overflow.spec.js:24-25`) runs at 1024px but
asserts *containment*, not *legibility*, so it passes on a board whose tags are unreadable.

### 2.3 There is no scroll snapping, and the page can overflow

- Nothing in `task.css` sets `scroll-snap-type` / `scroll-snap-align`, so the phone board
  free-scrolls (`task.css:251-255`).
- `.board-wrap` and `.board` are **two** horizontal scroll containers stacked on top of each
  other (`task.css:160` and `task.css:254`). Only one of them ever scrolls; the redundancy is
  a trap for the next change and makes "is the page overflowing or the board?" ambiguous.
- `html, body` have no `overflow-x` guard (`apps/tasks/src/styles/reset.css:3-8`), so any
  escape from the board becomes page-level horizontal scroll (AC4).
- The fixed bottom nav (`.mobile-nav`, `layout.css:180-191`, shown at ≤640px, `layout.css:251-254`)
  overlays the bottom of the board; `.content` compensates with `padding-bottom: 100px`
  (`layout.css:256`), which is correct only while the nav is displayed.

---

## 3. Ownership boundary

**Natural source of truth: UI-local state.** This is a presentation change to one app's
layout. There is no new data, no new field, no API route, no database table, no shared
package contract and no workflow/skill/cron change.

- The board already renders from the bounded summary projection (`docs/systems/tasks.md:590-596`);
  the card data contract is unchanged.
- **No `services/tasks-api` change.** Nothing about this task needs a new field or endpoint.
- **No `packages/ui` change.** The badge rule lives in the shared kit
  (`packages/ui/src/react/base.css:143`), and changing `white-space` there would alter every
  app that renders a badge (budget, mission-control, website). The fix is scoped to the
  tasks app's board card, in `apps/tasks/src/styles/task.css`, where the app already
  overrides badge behaviour (`task.css:80-83`).
- **No `.openclaw` boundary work.** Nothing outside this repo is required; the change is
  self-contained in `apps/tasks` plus this design doc.

The one thing that *is* a cross-surface question is the app's behavioural contract:
`apps/tasks/SPEC.md` describes the board, and the phone board behaviour it does not yet
describe is user-visible. `SPEC.md` is updated **in the same PR** as the code (see §5.4).

---

## 4. Implementation plan

Three files change behaviour, one adds tests, one documents the contract.

### 4.1 `apps/tasks/src/styles/task.css` — column sizing and snapping (AC1, AC4)

Replace the phone-width grid with a scrolling strip of full-width columns:

```css
@media (max-width: 768px) {
  .board {
    /* One column per screen: the track is the viewport width less a gutter, so
       the next column peeks and the horizontal gutter stays consistent. */
    grid-auto-columns: min(88vw, 100%);
    grid-auto-flow: column;
    grid-template-columns: none;
    overflow-x: auto;
    scroll-snap-type: x mandatory;
    scroll-padding-inline: 0;
  }

  .board .si-card-container--column {
    scroll-snap-align: start;
    scroll-snap-stop: always;
  }
}
```

- `grid-auto-flow: column` + `grid-auto-columns` replaces the fixed `--visible-columns`
  repeat, so the number of columns no longer has to be known by CSS to size them. The
  `--visible-columns` variable stays for the desktop rule (`task.css:170`) and for
  `App.jsx:57`, which still decides *which* statuses render.
- `min(88vw, 100%)` gives a column ≈ 88% of the viewport at every phone width and never more
  than the board's own width (so a column can never be wider than the scroller). The
  remaining 12% is the gutter that makes the next column visibly "next".
- `scroll-snap-type: x mandatory` + `scroll-snap-align: start` on each column +
  `scroll-snap-stop: always` gives AC1's "horizontal scrolling snaps each status column
  neatly into place when the swipe finishes", and makes one swipe advance exactly one column.
- `.board-wrap` keeps `overflow-x: auto` for the desktop case but, at phone widths, the board
  is the single scroller. To make that unambiguous the wrap gets `overflow-x: clip` inside
  the ≤768px block so it can never become a second scroller (a nested scroller is the classic
  source of "which element is scrolling?" bugs and of page-level overflow on iOS).

### 4.2 `apps/tasks/src/styles/task.css` — card footer (AC2, AC3)

Two changes, both scoped to the board card:

1. **A container query on the card, not a viewport media query.** The defect is "this card is
   narrow", and a card's width is a function of the column, which is a function of the
   viewport *and* of how many columns are selected. A viewport media query cannot see it.

```css
.board-card {
  container-name: task-card;
  container-type: inline-size;
}

@container task-card (max-width: 300px) {
  .task-card-footer {
    align-items: flex-start;
    flex-direction: column;
    gap: 8px;
  }

  .task-card-footer-tags {
    align-self: stretch;
    width: 100%;
  }

  .task-card-footer-meta {
    justify-content: flex-start;
    margin-left: 0;
  }
}
```

   The query measures the `.board-card` content box, not the grid track. At a 375px viewport,
   the 330px track loses the column and card padding and leaves roughly 266px of card content,
   so the 300px threshold correctly stacks the footer into **two rows** — badges/tags first,
   avatars/date/ID second. Stretching the tags row gives it the full content width instead of
   letting its intrinsic width escape the card. The same rule engages for narrow desktop
   columns; genuinely wide cards keep the single-row footer.

2. **Badges truncate instead of exploding into letter strips.**

```css
.board-card .task-card-footer-tags .si-badge {
  max-width: 100%;
  overflow: hidden;
  overflow-wrap: normal;
  white-space: nowrap;
}

.board-card .task-card-badge-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
```

   `text-overflow` lives on a real child label because Chromium does not render an ellipsis
   for the badge's anonymous flex text item. `min-width: 0` lets that child shrink, while the
   badge's `max-width: 100%` and hidden overflow preserve the card-containment guarantee in
   `apps/tasks/SPEC.md:44`. `overflow-wrap: normal` replaces `anywhere`, so a word is never
   broken mid-character. The override remains board-only; the list view is unchanged.

   Tag badges keep `title={tag}` for desktop hover, and the full tag list remains available
   in the task detail view on touch devices — see §5.2.

3. **Metadata hierarchy (AC3).** The meta row order becomes deliberate:
   **avatars → date → ID button**, with the ID button last because it is the least
   frequently read item. Today the order is ID → avatars → date (`TaskCardSummary.jsx:74-89`).
   The date is the widest item (~66px); putting it last in the row means the avatars stay
   left-aligned with the title above and the ID button is the trailing affordance.

### 4.3 `apps/tasks/src/components/TaskCardSummary.jsx` — test hooks and the title attribute

Two small, non-behavioural additions:

- `title={tag}` on each tag badge, so a truncated tag is still readable.
- `data-testid="card-footer-tags"` / `data-testid="card-footer-meta"` on the two footer rows,
  so the e2e suite can measure the *row* rather than guess at it. The existing suite already
  uses `data-testid` conventions (`card-${task.id}`, `column-${status}` — `App.jsx:826, 854`).

No logic changes. `TaskCardSummary` stays a pure presentational component; the layout
decision lives in CSS, where it can be measured.

### 4.4 `apps/tasks/test/e2e/board-mobile-layout.spec.js` — new e2e suite (AC1-AC5)

Follows the proven pattern of `test/e2e/card-overflow.spec.js`: a `page.route('**/api/v1/**')`
harness that serves synthetic tasks (including the **real** long-title/long-tag shapes that
produced Tom's screenshot), then `page.setViewportSize(...)`.

Viewports: **320, 375, 390, 430** (phones), plus **768** (the breakpoint edge) and **1024**
(the narrow-desktop case that has the same starved footer today).

### 4.5 `apps/tasks/SPEC.md` — the behavioural contract (AC1-AC5)

Update the board section of the app spec with the phone-board contract: one column per
viewport, snapped horizontal navigation, the two-row footer at narrow card widths, badge
truncation, and no page-level horizontal overflow. Update the "E2e coverage" table with the
new spec file. This is required by `agents/definitions/rowan/DoD.md` (app spec updated
whenever user-visible behaviour changes) and by the system-spec skill's check that
`docs/systems/tasks.md` is a *system* doc — the board's phone layout is app behaviour, so
`apps/tasks/SPEC.md` is the right surface and `docs/systems/tasks.md` is left alone unless
it turns out to describe the board grid (checked at implementation time; today it describes
the board's *data* contract, not its layout).

---

## 5. Test plan — AC-by-AC verification matrix

| AC | Claim | Verification layer | Where |
|---|---|---|---|
| **AC1** | Each status column occupies the viewport width or slightly less; consistent gutters; horizontal navigation between columns; snapping into place | **E2E (Playwright)** | `board-mobile-layout.spec.js`: for each phone viewport, assert `column.getBoundingClientRect().width` is within `[0.8, 1.0] × viewport width`; assert the gutter (gap between adjacent columns) is the same for every pair; assert `getComputedStyle(board).scrollSnapType` contains `x`; scroll the board by one column width and assert the settled column's `left` equals the board's `left` within 2px |
| **AC2** | Titles stay readable; urgency badges/tags never become one-letter-per-line vertical strips; metadata wraps without overlap or clipping | **E2E + unit** | E2E: each badge label's text fragments share one vertical line, the label uses `text-overflow: ellipsis`, an intentionally oversized tag has `scrollWidth > clientWidth`, and every badge stays inside the tags row; the title stays bounded and the tags/meta rectangles do not intersect. Unit: `TaskCardSummary.test.jsx` — the `title` attribute is present for a tag |
| **AC3** | Cards size to their content without excessive empty vertical space; assignee/avatar, date, identifier have a clear, consistent hierarchy | **E2E** | E2E: a card's height is bounded by (title lines + badges row + meta row + paddings) × 1.3, using the same content in the old and new layout as the comparison; assert the meta order is avatars → date → ID by comparing `boundingBox().x` of the three children |
| **AC4** | Filters and the fixed bottom nav remain usable and do not obscure card content; no page-level horizontal overflow outside the board | **E2E** | E2E: `document.documentElement.scrollWidth ≤ document.documentElement.clientWidth + 1` at every phone viewport; the filter row's bounding box is within the viewport; the bottom nav's top edge is below the last card's bottom edge (or the last card is scrolled above it) and the nav's buttons are hit-testable (`elementFromPoint` returns the button) |
| **AC5** | Verified at 320/375/390/430 with long titles and multiple tags; tablet/desktop still usable; before/after mobile screenshots in the PR | **E2E + manual evidence** | The suite runs at 320/375/390/430/768/1024 with a long-title, multi-tag fixture; the **existing** `card-overflow.spec.js` suite is re-run unchanged as the desktop/containment regression; before/after screenshots use the same seeded fixture at 375px against two builds (below) and attached to the PR body |

### 5.1 Before/after screenshots (AC5)

Before this task there was no screenshot tooling in `apps/tasks`. The evidence uses the
seeded browser fixture rather than an ad-hoc manual screenshot, so it is reproducible:

- `apps/tasks/test/e2e/board-mobile-layout.spec.js` writes
  `artifacts/board-mobile-after-375.png` from the seeded fixture. The baseline
  is captured by running that same fixture against `origin/main` and saved as
  `docs/assets/task-board-mobile-layout/before-375.png`.
- The **before** build is `origin/main` checked out in a second worktree
  (`/Volumes/WD1/worktrees/rowan/task-3ce7d26e-board-mobile-before`), built and served on a
  second port; the **after** build is this branch. One script, one fixture, two builds —
  so the two images differ only by this change.
- Both PNGs are attached to the PR body, and the *after* image is the one that shows the
  full-width column and the readable tag row.

### 5.2 Unit / component layer

`apps/tasks/src/components/TaskCardSummary.test.jsx` (exists) gains:

- the `title` attribute on a tag badge (so a truncated tag is still discoverable);
- the `data-testid` hooks for the two footer rows.

A CSS-only change cannot be meaningfully asserted in jsdom, so **no layout assertion is
written in the unit layer** — the layout claims are all measured in the browser by the e2e
suite. This is deliberate: a jsdom layout assertion would be a fake.

### 5.3 Regression guards

- `apps/tasks/test/e2e/card-overflow.spec.js` — the containment suite — must still pass
  unchanged. It is the guard for the SPEC.md containment guarantee (`SPEC.md:44`) and it
  runs at 1440 and 1024.
- The full `apps/tasks` unit suite (`npm test` / Vitest) and e2e suite must be green.
- The shared `packages/ui` kit is **not** touched, so no other app's badge rendering can
  regress.

### 5.4 Slices (each independently mergeable)

| Slice | Files | ACs | Notes |
|---|---|---|---|
| **S1** | `apps/tasks/src/styles/task.css` + `TaskCardSummary.jsx` (real badge label box + truncation + container-query footer) | AC2, AC3 | The child label is required for Chromium to render the ellipsis; scoped to task cards. Fixes the letter-strip bug at **any** narrow column, including today's 1024px desktop. |
| **S2** | `apps/tasks/src/styles/task.css` (phone column width + snap) | AC1, AC4 | Touches the same file as S1 but different rules. Mergeable independently of S1. |
| **S3** | `apps/tasks/src/components/TaskCardSummary.jsx` + `TaskCardSummary.test.jsx` | AC2 (title attr), test hooks | Required by S4's assertions. |
| **S4** | `apps/tasks/test/e2e/board-mobile-layout.spec.js` + `apps/tasks/SPEC.md` | AC1-AC5 | The evidence and the contract. |

Order: **S1 → S2 → S3 → S4** in one PR (single task, single PR), with the spec and the suite
in the same PR as the code.

---

## 6. Risks and open questions

1. **Container queries vs. the browser matrix.** `container-type: inline-size` is supported in
   every browser the app targets (Chromium 105+, Safari 16+, Firefox 110+). The app is
   internal and already uses `color-mix()` in the shared kit
   (`packages/ui/src/react/base.css:157-160`), so the floor is not being raised. **If the
   floor is older than Chrome 105, the fallback is the same rule set under the existing
   ≤768px media query** — that is a real fallback, not a hand-wave, because the phone column
   is the only case where the card is narrow once S2 lands.
2. **`container-type: inline-size` establishes size containment.** The card's inline size
   stops depending on its content. The card is already `width: 100%` of the column
   (`task.css:3-9`), so nothing changes — but the S1 slice must re-run
   `card-overflow.spec.js` to prove the containment guarantee still holds.
3. **`scroll-snap-type: x mandatory` + drag-and-drop.** The board supports drag-to-change
   status on desktop (`App.jsx:830-833`); the phone layout does not use it (the SPEC says a
   phone changes status from the detail view dropdown, `SPEC.md:61-63`). Snapping is enabled
   only inside the ≤768px block, so desktop drag-and-drop is untouched. A desktop drag that
   ends near a snap point could be swallowed by the scroller — **not applicable at desktop
   widths, because the snap rules only exist under the phone media query.**
4. **iOS momentum scrolling + mandatory snap.** `scroll-snap-type: x mandatory` on iOS can
   feel "sticky" if the content is taller than the viewport. Mitigation: the snap container is
   the horizontal axis only (`x`), and each column scrolls vertically on its own
   (`kit-pulse.css:232-240`), so vertical momentum is not affected.
5. **Column width `min(88vw, 100%)` vs. the 12% peek.** Tom asked for "the available viewport
   width or slightly less". 88% leaves a visible peek of the next column, which signals
   horizontal navigability. If he prefers a full-bleed column, the number is one edit.
6. **Open question for Tom (non-blocking):** on a phone, should the status column order be
   the same as desktop, or should the board open on the column of the task Tom last touched?
   Out of scope here; the change is purely visual.
7. **Decision approved by Quinn:** the embedded Mission Control Tasks view gets the same
   narrow-panel treatment. Media queries inside the iframe evaluate against the iframe's
   CSS-pixel viewport, and Mission Control embeds the app 1:1 at the panel width, so the
   standalone 375px fixture is a faithful proxy for a 375px embedded panel. A transformed
   or scaled embed would change that CSS-pixel viewport and is explicitly out of scope.
8. **Truncation is lossy.** A truncated tag is no longer fully readable on the card. The
   `title` attribute recovers it on desktop hover, and the full tag list is in the task detail
   view. This is the trade for the SPEC.md containment guarantee (`SPEC.md:44`), which is
   not negotiable.

---

## 7. Definition of done

- [ ] S1: badges truncate to one line; the footer stacks in a narrow card; no letter strips.
- [ ] S2: phone columns are ≈88% of the viewport, snapped, with a consistent gutter.
- [ ] S3: `title` attribute on tags; footer-row test hooks; unit test green.
- [ ] S4: the new e2e suite is green at 320/375/390/430/768/1024; `card-overflow.spec.js`
      still green unchanged; before/after screenshots attached to the PR; `SPEC.md` updated.
- [ ] No file outside `apps/tasks/` changes except this design doc.
- [ ] The PR body carries the parent ACs with evidence, per `agents/skills/dev/pr-open/SKILL.md`.
      The AC checklist is **not** included in this design doc's PR body (it is an
      implementation PR, and the AC matrix lives here, per the tech-design skill).
