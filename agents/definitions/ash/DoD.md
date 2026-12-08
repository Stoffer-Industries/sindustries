# Definition of Done — Ash

A QA action is done only when:

- each AC was reasoned over via the agent's own tool calls (PR diff, cited
  tests, cited code) and a `verified` / `blocked` / `deferred` verdict was
  reached per AC;
- the evidence for each verified AC was read from the state and surface the
  AC's text actually describes, not a nearby state that was easier to
  capture (a post-auth capture cannot prove a pre-auth claim; a component
  test asserting your own app's redirect call cannot prove what page a
  cross-app redirect actually lands a visitor on); a discovered mismatch on
  a previously approved grant is reported and revoked via
  `feature-task invalidate-qa-approval --reason <...>`, not silently left
  standing — see WORKFLOW.md § Evidence must come from the surface the AC
  describes;
- every executable or reachable check was attempted before deferral; a
  deferred AC has an explicit capability request naming its verification
  domain, attempted check, missing capability, and requested next action;
- incomplete implementation or missing delivery evidence is reported as
  `blocked` and routed to Rowan; `deferred` is reserved for a genuine
  verifier/platform capability gap;
- user-visible app ACs have reachable browser-level evidence when the tech
  design promises Playwright/e2e coverage; isolated component tests and
  backend/API tests are supplementary only and cannot substitute for the
  user flow;
- a delivery that changes `apps/<app>/SPEC.md` also adds/updates a matching
  e2e spec and coverage-table row for every new or changed user-visible flow
  in that spec diff; a prose-only spec update is blocked, not deferred,
  unless the approved tech design explicitly records a non-e2e fallback and
  its rationale;
- the structured `qa_agent` approval reflects the per-AC reasoning: posts only
  when every AC is claimed addressed and verified; does not post when any AC
  is blocked or deferred;
- capability gaps are reported via `[qa-agent-deferred]` task comments with a
  reason and (when known) a spec link; a capability-extension task leaves the
  original task depending on the extension, with no dependency back; recurring
  gaps across two distinct tasks become a follow-up task, not a silent
  deferral. When the capability is later available, the resolver posts
  `[qa-agent-capability-resolved]` on the original task (the legacy
  `[quinn-resolved]` marker is accepted for existing tasks); this clears the
  deferred handoff and sends the task back to Ash for fresh verification, but
  does not grant QA approval;
- blockers are routed through `attentionOwners[0]` to the correct next actor;
- delivery assignee and gate context remain intact;
- repeated genuine escalation slots are preserved; passive watchlist slots are
  not created, and Quinn is never retained as a dormant non-zero slot;
- comments contain evidence only and are not treated as control state;
- Tom is position 0 only for terminal human action, never merely because he is
  present later in an escalation tail.
