import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acSectionDigestForDescription } from '../src/routes/tasks/_acBinding.ts';

// Set service credentials BEFORE the dynamic import of app.ts (which
// transitively imports authenticate.ts) so the module-load-time parse
// captures the test credentials instead of an empty value.
process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = JSON.stringify([
  { token: 'tom-service-token-long-enough', actor: 'Tom', approvalTypes: ['spec', 'accepted', 'tech_design', 'qa_agent'] },
  { token: 'quinn-service-token-long-enough', actor: 'Quinn', approvalTypes: ['tech_design'] },
  { token: 'lobster-service-token-long-enough', actor: 'feature_task_lobster', approvalTypes: ['qa_agent'] },
  // Ash is the canonical `qa_agent` writer (`ACTOR_PERMISSIONS` in
  // src/middleware/approvalAuth.ts gives the *lobster* an empty set as of
  // task d9cd8a83 - it no longer writes approval rows). The AC-evidence gate
  // is exercised through Ash because Ash is who mints and spends the
  // attestation in production.
  { token: 'ash-service-token-long-enough', actor: 'Ash', approvalTypes: ['qa_agent'] }
]);

const prismaMock = {
  task: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  taskComment: { create: vi.fn() },
  taskTag: { deleteMany: vi.fn(), createMany: vi.fn() }, tag: { findMany: vi.fn(), upsert: vi.fn() },
  taskDependency: { findFirst: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  taskApproval: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
  approvalSession: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  taskChangeEvent: { create: vi.fn(async () => ({ seq: 1n })) },
  $transaction: vi.fn()
};
vi.mock('../src/lib/prisma.ts', () => ({ prisma: prismaMock }));
const { createApp } = await import('../src/app.ts');

const TASK_ID = '11111111-1111-1111-1111-111111111111';
const TOM_TOKEN = 'tom-service-token-long-enough';
const QUINN_TOKEN = 'quinn-service-token-long-enough';
const LOBSTER_TOKEN = 'lobster-service-token-long-enough';
const ASH_TOKEN = 'ash-service-token-long-enough';
const TOM_SESSION = 'tom-browser-session-long-enough';
const activeTask = {
  id: TASK_ID,
  status: 'ready',
  archivedAt: null,
  taskType: 'feature',
  workflowHandoffRoleId: null,
  workflowHandoffGate: null,
  workflowHandoffReason: null
};
function approval(overrides = {}) { return { id: 'a1', taskId: TASK_ID, type: 'spec', owner: 'Tom', state: 'approved', approvedAt: new Date('2026-08-08T04:00:00Z'), revokedAt: null, note: null, createdAt: new Date(), updatedAt: new Date(), ...overrides }; }

// A well-formed, fresh attestation, exactly as `feature-task
// mechanical-evidence-check` would mint it. Task ad8346ee made this mandatory
// for every `qa_agent` write, so tests that grant qa_agent for reasons *other*
// than the evidence gate must supply one — the gate is not their subject.
function freshAttestation(overrides = {}) {
  return {
    prNumber: 836,
    headSha: 'deb991e0739fedf0e6952643cad05bdafec54b37',
    acSectionDigest: '9f2c4a1b8e6d3057fa1c92b4d8e07f3651ca90bd2e4f18a7c3d5b6e9024af71',
    failures: [],
    verifiedAt: new Date().toISOString(),
    ...overrides
  };
}
function auth(token = TOM_TOKEN) { return { Authorization: `Bearer ${token}` }; }

describe('task approval boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.approvalSession.findUnique.mockResolvedValue(null);
    prismaMock.$transaction.mockImplementation(async (fn) => fn(prismaMock));
  });

  it('allows authenticated service reads', async () => {
    prismaMock.task.findFirst.mockResolvedValue({ id: TASK_ID, approvals: [approval()] });
    const res = await request(createApp()).get(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth());
    expect(res.status).toBe(200); expect(res.body.data[0].owner).toBe('Tom');
  });

  it('rejects an unauthenticated mutation before database access', async () => {
    // The general-mutation auth gate (task 0719a8e3) runs ahead of the
    // approval-specific gate; an unauthenticated request now returns 401
    // AUTH_REQUIRED before reaching the approval-route handler. The intent
    // (rejected before any DB access) is preserved — see
    // requireAuthenticatedUser in src/middleware/requireAuth.ts.
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).send({ type: 'spec' });
    expect(res.status).toBe(401); expect(res.body.error.code).toBe('AUTH_REQUIRED');
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('rejects the retired browser session cookie', async () => {
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set('Cookie', `tasks_api_session=${TOM_SESSION}`).send({ type: 'spec' });
    expect(res.status).toBe(401);
    expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
  });

  it('lets Tom grant tech_design and qa_agent as an override; still blocks Quinn on spec', async () => {
    // Task 2c3bf69b: Tom is authorised to grant tech_design + qa_agent
    // additively (override). Quinn's spec/accepted permissions and Ash's
    // qa_agent permissions are unchanged — the cross-actor denial
    // (Quinn -> spec) still returns 403. The Tom-grant path must reach
    // $transaction and write an approval row owned by Tom.
    const app = createApp();
    prismaMock.task.findUnique.mockResolvedValue(activeTask);
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'tech_design', owner: 'Tom' }));
    prismaMock.taskComment.create.mockResolvedValue({});
    const tomTech = await request(app).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'tech_design' });
    expect(tomTech.status).toBe(200);
    expect(prismaMock.taskApproval.upsert.mock.calls[0][0].create.owner).toBe('Tom');

    prismaMock.taskApproval.findUnique.mockReset().mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockReset().mockResolvedValue(approval({ type: 'qa_agent', owner: 'Tom' }));
    const tomQa = await request(app).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'qa_agent', attestation: freshAttestation() });
    expect(tomQa.status).toBe(200);
    expect(prismaMock.taskApproval.upsert.mock.calls[0][0].create.owner).toBe('Tom');

    const quinnSpec = await request(app).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'spec' });
    expect(quinnSpec.status).toBe(403);
  });

  // --- AC1 of task ad8346ee: qa_agent is gated on live AC evidence --------
  //
  // The gate refuses the WRITE. Every case below asserts both the 409 AND that
  // no approval row was persisted — a regression that returned the right status
  // but still wrote the row would leave the incident fully unmitigated, which
  // is exactly the shape of task 39667e62.
  describe('qa_agent AC-evidence gate', () => {
    function armTask() {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'qa_agent', owner: 'Ash' }));
      prismaMock.taskComment.create.mockResolvedValue({});
    }

    it('refuses a qa_agent approval carrying no attestation at all', async () => {
      armTask();
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({ type: 'qa_agent' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QA_EVIDENCE_GATE_BLOCKED');
      expect(res.body.error.details.reason).toBe('attestation_missing');
      expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
    });

    it('refuses when the live mechanical check reported failures, and returns them', async () => {
      armTask();
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({
        type: 'qa_agent',
        attestation: freshAttestation({ failures: ['AC2 cites file: not in the diff', 'AC3 has no evidence annotation'] })
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QA_EVIDENCE_GATE_BLOCKED');
      expect(res.body.error.details.reason).toBe('attestation_reports_failures');
      // The failures must reach the caller so it can post a useful
      // [qa-agent-blocked] comment rather than just "blocked".
      expect(res.body.error.details.failures).toEqual(['AC2 cites file: not in the diff', 'AC3 has no evidence annotation']);
      expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
    });

    it('refuses a stale attestation past the 15-minute replay guard', async () => {
      armTask();
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({
        type: 'qa_agent',
        attestation: freshAttestation({ verifiedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString() })
      });
      expect(res.status).toBe(409);
      expect(res.body.error.details.reason).toBe('attestation_expired');
      expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
    });

    it('refuses an attestation missing the AC3 digest, not just the head SHA', async () => {
      // The two-field model (design decision D2) is load-bearing: a SHA-only
      // attestation could not fire AC3 for the 39667e62 body-edit incident.
      armTask();
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({
        type: 'qa_agent',
        attestation: { headSha: 'deb991e0739fedf0e6952643cad05bdafec54b37', failures: [], verifiedAt: new Date().toISOString() }
      });
      expect(res.status).toBe(409);
      expect(res.body.error.details.reason).toBe('attestation_malformed');
      expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
    });

    it('accepts a fresh failure-free attestation and pins ALL THREE values onto the row (AC2)', async () => {
      armTask();
      const attestation = freshAttestation();
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({ type: 'qa_agent', attestation });
      expect(res.status).toBe(200);
      const written = prismaMock.taskApproval.upsert.mock.calls[0][0].create;
      // `verifiedPrNumber` must be asserted here specifically: the gate
      // validates it, so a regression that drops it from the write path would
      // still validate, still 200, and still leave the pin dead — which is
      // exactly how it stayed dead through the previous review.
      expect(written.verifiedPrNumber).toBe(attestation.prNumber);
      expect(written.verifiedPrHeadSha).toBe(attestation.headSha);
      expect(written.verifiedAcSectionDigest).toBe(attestation.acSectionDigest);
    });

    it('pins the PR number alongside the other pins on re-approval', async () => {
      // The #803 -> replacement-PR swap is only detectable if the row records
      // *which* PR was attested, so the number must survive the update arm too,
      // not just the create arm.
      armTask();
      const later = freshAttestation({ prNumber: 904, headSha: 'aaaa111122223333444455556666777788889999', acSectionDigest: 'deadbeef' });
      await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({ type: 'qa_agent', attestation: freshAttestation() });
      prismaMock.taskApproval.upsert.mockClear();
      await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({ type: 'qa_agent', attestation: later });
      const update = prismaMock.taskApproval.upsert.mock.calls[0][0].update;
      expect(update.verifiedPrNumber).toBe(904);
      expect(update.verifiedPrHeadSha).toBe('aaaa111122223333444455556666777788889999');
      expect(update.verifiedAcSectionDigest).toBe('deadbeef');
    });

    it('does NOT gate non-qa_agent approvals (design decision D4)', async () => {
      armTask();
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'accepted', owner: 'Tom' }));
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'accepted' });
      expect(res.status).toBe(200);
    });

    it('clears the pins to null when a non-qa_agent type reuses the row shape', async () => {
      armTask();
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'accepted', owner: 'Tom' }));
      await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'accepted' });
      const update = prismaMock.taskApproval.upsert.mock.calls[0][0].update;
      expect(update.verifiedPrNumber).toBeNull();
      expect(update.verifiedPrHeadSha).toBeNull();
      expect(update.verifiedAcSectionDigest).toBeNull();
    });
  });

  // --- Task 7ef87027 (tech design, slice 2): the `tech_design` AC-section
  // binding --------------------------------------------------------------
  //
  // A `tech_design` row must record WHICH acceptance-criteria section it
  // certified, so that a later AC-text change can be detected as "this
  // approval is stale". The digest is computed SERVER-SIDE at the single
  // grant choke point, from the task description the row is written against.
  //
  // Two families live on `TaskApproval.verifiedAcSectionDigest` and must
  // never be confused: the bare-hex `qa_agent` PR-body attestation, and the
  // `taskac:v1:` task-AC family. Mixing them would mass-revoke QA grants.
  describe('tech_design AC-section binding (task 7ef87027)', () => {
    const DESCRIPTION_WITH_ACS = [
      'A task with acceptance criteria.',
      '',
      '## Acceptance criteria',
      '- [ ] AC1: the first criterion says something',
      '- [ ] AC2: the second criterion says something else',
      '',
    ].join('\n');
    const RETIRED_EMPTY_LIST_CHECKSUM =
      '517f06ae561c3af7bc417fe553f68875b52aea856641fcc85cf6ccb5d6c4df05';

    function armTask(description) {
      prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, description });
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn' }));
      prismaMock.taskComment.create.mockResolvedValue({});
    }

    it('persists a taskac:v1 digest of the task CURRENT AC list on a tech_design grant', async () => {
      armTask(DESCRIPTION_WITH_ACS);
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });
      expect(res.status).toBe(200);
      const written = prismaMock.taskApproval.upsert.mock.calls[0][0].create;
      expect(written.verifiedAcSectionDigest).toMatch(/^taskac:v1:[a-f0-9]{64}$/);
      expect(written.verifiedAcSectionDigest).toBe(acSectionDigestForDescription(DESCRIPTION_WITH_ACS));
      // The retired empty-list `specChecksum` identity must never appear as a
      // binding (AC3) - asserted against the LITERAL, not a recomputation.
      expect(written.verifiedAcSectionDigest).not.toBe(RETIRED_EMPTY_LIST_CHECKSUM);
    });

    it('persists null on a task whose description has no parseable acceptance criteria', async () => {
      armTask('Just prose, no acceptance criteria at all.');
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });
      expect(res.status).toBe(200);
      const written = prismaMock.taskApproval.upsert.mock.calls[0][0].create;
      expect(written.verifiedAcSectionDigest).toBeNull();
    });

    it('refreshes the digest on a re-approval after the AC text changed', async () => {
      // The realistic re-approval shape: the row was REVOKED when the ACs
      // changed (the relock invalidation pass), so the grant takes the
      // upsert/update arm rather than the identical-state no-op arm.
      const OLD_DESCRIPTION = '- [ ] AC1: the first criterion says something';
      const NEW_DESCRIPTION = '- [ ] AC1: the first criterion says something DIFFERENT now';
      prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, description: NEW_DESCRIPTION });
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        approval({ type: 'tech_design', owner: 'Quinn', state: 'revoked', revokedAt: new Date() }),
      );
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn' }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });

      expect(res.status).toBe(200);
      const update = prismaMock.taskApproval.upsert.mock.calls[0][0].update;
      expect(update.verifiedAcSectionDigest).toBe(acSectionDigestForDescription(NEW_DESCRIPTION));
      expect(update.verifiedAcSectionDigest).not.toBe(acSectionDigestForDescription(OLD_DESCRIPTION));
    });

    it('binds an UNBOUND tech_design row on a same-actor same-note re-approval', async () => {
      // The live shape, and the one the identical-state no-op arm used to
      // swallow: every `tech_design` row granted BEFORE this feature existed
      // carries `verifiedAcSectionDigest: null` - including this task's own
      // row (granted 2026-12-21). Re-approving it with the same actor and
      // the same note (the no-note shape the standard grant client produces)
      // used to take the no-op arm, which returns the STORED row unchanged, so
      // the row could never acquire a binding - and `isStaleAcApproval`
      // deliberately leaves an unbound row alone, so the defect this task
      // exists to close survived on that row, silently.
      const CURRENT_DIGEST = acSectionDigestForDescription(DESCRIPTION_WITH_ACS);
      prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, description: DESCRIPTION_WITH_ACS });
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        approval({ type: 'tech_design', owner: 'Quinn', state: 'approved', note: null, verifiedAcSectionDigest: null }),
      );
      prismaMock.taskApproval.upsert.mockResolvedValue(
        approval({ type: 'tech_design', owner: 'Quinn', verifiedAcSectionDigest: CURRENT_DIGEST }),
      );
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });

      expect(res.status).toBe(200);
      // The no-op arm must NOT have fired: the row has to be re-written.
      expect(prismaMock.taskApproval.upsert).toHaveBeenCalled();
      const update = prismaMock.taskApproval.upsert.mock.calls[0][0].update;
      expect(update.verifiedAcSectionDigest).toBe(CURRENT_DIGEST);
      // The response carries the CURRENT digest, not the stored null.
      expect(res.body.data.verifiedAcSectionDigest).toBe(CURRENT_DIGEST);
    });

    it('keeps the identical-state no-op arm for a BOUND tech_design row', async () => {
      // The other side of the same guard: a row that already carries the
      // task's CURRENT digest must still be a no-op - no re-write, no
      // restamp, no audit comment.
      const CURRENT_DIGEST = acSectionDigestForDescription(DESCRIPTION_WITH_ACS);
      prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, description: DESCRIPTION_WITH_ACS });
      prismaMock.taskApproval.findUnique.mockResolvedValue(
        approval({ type: 'tech_design', owner: 'Quinn', state: 'approved', note: null, verifiedAcSectionDigest: CURRENT_DIGEST }),
      );
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });

      expect(res.status).toBe(200);
      expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
      expect(prismaMock.taskComment.create).not.toHaveBeenCalled();
      expect(res.body.data.verifiedAcSectionDigest).toBe(CURRENT_DIGEST);
    });

    it('does not let the request body supply the digest', async () => {
      armTask(DESCRIPTION_WITH_ACS);
      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({
        type: 'tech_design',
        verifiedAcSectionDigest: 'taskac:v1:' + 'f'.repeat(64),
      });
      expect(res.status).toBe(200);
      const written = prismaMock.taskApproval.upsert.mock.calls[0][0].create;
      expect(written.verifiedAcSectionDigest).not.toBe('taskac:v1:' + 'f'.repeat(64));
      expect(written.verifiedAcSectionDigest).toBe(acSectionDigestForDescription(DESCRIPTION_WITH_ACS));
    });

    it('leaves the qa_agent PR-body attestation family untouched', async () => {
      // The two families share one column. A `qa_agent` grant must still
      // write the BARE-HEX attestation digest - not a `taskac:v1:` value,
      // and not null.
      prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, description: DESCRIPTION_WITH_ACS });
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'qa_agent', owner: 'Ash' }));
      prismaMock.taskComment.create.mockResolvedValue({});
      const attestation = freshAttestation();

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(ASH_TOKEN)).send({ type: 'qa_agent', attestation });

      expect(res.status).toBe(200);
      const written = prismaMock.taskApproval.upsert.mock.calls[0][0].create;
      expect(written.verifiedAcSectionDigest).toBe(attestation.acSectionDigest);
      expect(written.verifiedAcSectionDigest).not.toMatch(/^taskac:v1:/);
    });

    it('writes no task-AC digest on a non-tech_design, non-qa_agent type', async () => {
      prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, description: DESCRIPTION_WITH_ACS });
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'spec', owner: 'Tom' }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });

      expect(res.status).toBe(200);
      const written = prismaMock.taskApproval.upsert.mock.calls[0][0].create;
      expect(written.verifiedAcSectionDigest).toBeUndefined();
    });
  });

  it('rejects a body owner and derives owner from the credential', async () => {
    const forged = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec', owner: 'Quinn' });
    expect(forged.status).toBe(400); expect(forged.body.error.code).toBe('FORGEABLE_APPROVAL_OWNER');
    prismaMock.task.findUnique.mockResolvedValue(activeTask); prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval()); prismaMock.taskComment.create.mockResolvedValue({});
    await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });
    expect(prismaMock.taskApproval.upsert.mock.calls[0][0].create.owner).toBe('Tom');
  });

  it.each([{ ...activeTask, status: 'done' }, { ...activeTask, archivedAt: new Date() }])('makes done/archived tasks immutable', async (task) => {
    prismaMock.task.findUnique.mockResolvedValue(task);
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });
    expect(res.status).toBe(409); expect(res.body.error.code).toBe('TASK_IMMUTABLE'); expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
  });

  it('writes approval and exact ordinary audit comment in one transaction', async () => {
    prismaMock.task.findUnique.mockResolvedValue(activeTask); prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval()); prismaMock.taskComment.create.mockResolvedValue({});
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });
    expect(res.status).toBe(200); expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.taskComment.create).toHaveBeenCalledWith({ data: { taskId: TASK_ID, author: 'Tom', body: 'Approval spec approved by Tom.' } });
  });

  it('clears a matching workflow handoff in the approval transaction', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      workflowHandoffRoleId: 'product_spec_approver',
      workflowHandoffGate: 'spec',
      workflowHandoffReason: 'Product spec approval is required'
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval());
    prismaMock.task.update.mockResolvedValue({});
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });

    expect(res.status).toBe(200);
    expect(prismaMock.task.update).toHaveBeenCalledWith({
      where: { id: TASK_ID },
      data: {
        workflowHandoffRoleId: null,
        workflowHandoffGate: null,
        workflowHandoffReason: null
      }
    });
  });

  it('does not clear an unrelated workflow handoff when approving another gate', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      workflowHandoffRoleId: 'qa_verifier',
      workflowHandoffGate: 'qa',
      workflowHandoffReason: 'QA approval is required'
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval());
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });

    expect(res.status).toBe(200);
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it('rolls back/surfaces failure when the audit insert fails', async () => {
    prismaMock.$transaction.mockRejectedValue(new Error('audit failed'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });
    expect(res.status).toBe(500); expect(prismaMock.$transaction).toHaveBeenCalledTimes(1); spy.mockRestore();
  });

  it('POST of the identical approved state is a no-op without restamping or commenting', async () => {
    prismaMock.task.findUnique.mockResolvedValue(activeTask); prismaMock.taskApproval.findUnique.mockResolvedValue(approval());
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });
    expect(res.status).toBe(200); expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled(); expect(prismaMock.taskComment.create).not.toHaveBeenCalled();
  });

  it('DELETE revokes atomically and audits the server-derived actor', async () => {
    prismaMock.task.findUnique.mockResolvedValue(activeTask); prismaMock.taskApproval.findUnique.mockResolvedValue(approval());
    prismaMock.taskApproval.update.mockResolvedValue(approval({ state: 'revoked', revokedAt: new Date() })); prismaMock.taskComment.create.mockResolvedValue({});
    const res = await request(createApp()).delete(`/api/v1/tasks/${TASK_ID}/approvals/spec`).set(auth());
    expect(res.status).toBe(200); expect(prismaMock.taskComment.create).toHaveBeenCalledWith({ data: { taskId: TASK_ID, author: 'Tom', body: 'Approval spec revoked by Tom.' } });
  });

  it('restores the required workflow handoff in the revocation transaction', async () => {
    prismaMock.task.findUnique.mockResolvedValue(activeTask);
    prismaMock.taskApproval.findUnique.mockResolvedValue(approval());
    prismaMock.taskApproval.update.mockResolvedValue(approval({ state: 'revoked', revokedAt: new Date() }));
    prismaMock.task.update.mockResolvedValue({});
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).delete(`/api/v1/tasks/${TASK_ID}/approvals/spec`).set(auth());

    expect(res.status).toBe(200);
    expect(prismaMock.task.update).toHaveBeenCalledWith({
      where: { id: TASK_ID },
      data: {
        workflowHandoffRoleId: 'product_spec_approver',
        workflowHandoffGate: 'spec',
        workflowHandoffReason: 'Product spec approval is required'
      }
    });
  });

  it.each([null, approval({ state: 'revoked', revokedAt: new Date() })])('DELETE is an idempotent no-op with no comment', async (existing) => {
    prismaMock.task.findUnique.mockResolvedValue(activeTask); prismaMock.taskApproval.findUnique.mockResolvedValue(existing);
    const res = await request(createApp()).delete(`/api/v1/tasks/${TASK_ID}/approvals/spec`).set(auth());
    expect(res.status).toBe(200); expect(prismaMock.taskApproval.update).not.toHaveBeenCalled(); expect(prismaMock.taskComment.create).not.toHaveBeenCalled();
  });

  // Task a3eaf271: an approval change is board-visible, so the approval
  // write paths must write a durable change-cursor row inside the same
  // transaction as the approval itself. A cursor row can therefore never
  // describe an approval that was rolled back, and a committed approval can
  // never be missing from the cursor.
  describe('durable change cursor on the approval write paths (task a3eaf271)', () => {
    it('writes an approval cursor row in the same transaction as the grant', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(null);
      prismaMock.taskApproval.upsert.mockResolvedValue(approval());
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });

      expect(res.status).toBe(200);
      expect(prismaMock.taskChangeEvent.create).toHaveBeenCalledWith({
        data: { taskId: TASK_ID, kind: 'approval', actor: 'Tom' }
      });
    });

    it('writes an approval cursor row in the same transaction as the revocation', async () => {
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(approval());
      prismaMock.taskApproval.update.mockResolvedValue(approval({ state: 'revoked', revokedAt: new Date() }));
      prismaMock.taskComment.create.mockResolvedValue({});

      const res = await request(createApp()).delete(`/api/v1/tasks/${TASK_ID}/approvals/spec`).set(auth());

      expect(res.status).toBe(200);
      expect(prismaMock.taskChangeEvent.create).toHaveBeenCalledWith({
        data: { taskId: TASK_ID, kind: 'approval', actor: 'Tom' }
      });
    });

    it('does not announce a change when the approval state is unchanged', async () => {
      // An idempotent re-POST of an identical approved row commits no
      // approval change, so it must not wake every connected client.
      prismaMock.task.findUnique.mockResolvedValue(activeTask);
      prismaMock.taskApproval.findUnique.mockResolvedValue(approval());

      const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'spec' });

      expect(res.status).toBe(200);
      expect(prismaMock.taskChangeEvent.create).not.toHaveBeenCalled();
    });
  });

  it('lists the canonical approval-type vocabulary in the 400 error message', async () => {
    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'bogus' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_APPROVAL_TYPE');
    expect(res.body.error.message).toContain('accepted');
    expect(res.body.error.message).toContain('qa_agent');
    expect(res.body.error.message).toContain('spec');
    expect(res.body.error.message).toContain('tech_design');
  });
});

describe('attentionOwners stays untouched on structured approval (task 91864257 AC3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.approvalSession.findUnique.mockResolvedValue(null);
    prismaMock.$transaction.mockImplementation(async (fn) => fn(prismaMock));
  });

  // Helpers to keep the test fixtures compact and readable.
  function attentionOwnersFromList(owners: string[]) {
    return owners.map((owner, position) => ({
      id: `ao-${position}`,
      taskId: TASK_ID,
      owner,
      position,
      addedBy: null,
      note: null,
      createdAt: new Date('2026-08-08T04:00:00Z')
    }));
  }
  function updateArgs() {
    expect(prismaMock.task.update).toHaveBeenCalledTimes(1);
    return prismaMock.task.update.mock.calls[0][0];
  }

  it('approval clears the gate handoff and never writes the attentionOwners stack (AC3)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      workflowHandoffRoleId: 'tech_design_approver',
      workflowHandoffGate: 'tech_design',
      workflowHandoffReason: 'Tech design approval is required',
      attentionOwners: attentionOwnersFromList(['Quinn', 'Rowan', 'Tom'])
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn' }));
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });
    expect(res.status).toBe(200);

    const args = updateArgs();
    expect(args.data.workflowHandoffRoleId).toBeNull();
    expect(args.data.workflowHandoffGate).toBeNull();
    expect(args.data.workflowHandoffReason).toBeNull();
    expect(args.data).not.toHaveProperty('status');
    // AC3 — the approval write never touches the attention stack.
    expect(args.data).not.toHaveProperty('attentionOwners');
  });

  it('approval whose owner does NOT match the head leaves attentionOwners alone (AC3 negative)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      attentionOwners: attentionOwnersFromList(['Rowan', 'Quinn'])
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn' }));
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });
    expect(res.status).toBe(200);
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it('accepted approval by Tom in acceptance does not change task.status and never writes attentionOwners (AC2)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      status: 'acceptance',
      workflowHandoffRoleId: 'product_spec_approver',
      workflowHandoffGate: 'accepted',
      workflowHandoffReason: 'Final acceptance is required',
      attentionOwners: attentionOwnersFromList(['Tom', 'Lox'])
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    prismaMock.taskApproval.upsert.mockResolvedValue(approval({ type: 'accepted', owner: 'Tom' }));
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth()).send({ type: 'accepted' });
    expect(res.status).toBe(200);

    // `accepted` has no entry in APPROVAL_WORKFLOW_HANDOFFS, so the
    // approval never writes to `task.workflowHandoff*` and (since AC3)
    // never writes to `attentionOwners`. No task.update happens.
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'doing', owners: ['Rowan'] },
    { status: 'acceptance', owners: ['Tom', 'Rowan'] }
  ])('approving then revoking accepted at $status leaves attentionOwners unchanged', async ({ status, owners }) => {
    const task = {
      ...activeTask,
      status,
      attentionOwners: attentionOwnersFromList(owners)
    };
    const approved = approval({ type: 'accepted', owner: 'Tom' });
    const revoked = approval({ type: 'accepted', owner: 'Tom', state: 'revoked', revokedAt: new Date() });
    prismaMock.task.findUnique.mockResolvedValue(task);
    prismaMock.taskApproval.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(approved);
    prismaMock.taskApproval.upsert.mockResolvedValue(approved);
    prismaMock.taskApproval.update.mockResolvedValue(revoked);
    prismaMock.taskComment.create.mockResolvedValue({});

    const app = createApp();
    const approveRes = await request(app)
      .post(`/api/v1/tasks/${TASK_ID}/approvals`)
      .set(auth())
      .send({ type: 'accepted' });
    const revokeRes = await request(app)
      .delete(`/api/v1/tasks/${TASK_ID}/approvals/accepted`)
      .set(auth());

    expect(approveRes.status).toBe(200);
    expect(revokeRes.status).toBe(200);
    expect(prismaMock.taskApproval.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.taskApproval.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.task.update).not.toHaveBeenCalled();
  });

  it('POST of the identical approved state is idempotent and never writes the attentionOwners stack (AC3 idempotency)', async () => {
    const withAttention = {
      ...activeTask,
      workflowHandoffRoleId: 'tech_design_approver',
      workflowHandoffGate: 'tech_design',
      workflowHandoffReason: 'Tech design approval is required',
      attentionOwners: attentionOwnersFromList(['Quinn', 'Rowan'])
    };
    const existingApproval = approval({ type: 'tech_design', owner: 'Quinn' });
    prismaMock.task.findUnique.mockResolvedValue(withAttention);
    prismaMock.taskApproval.findUnique.mockResolvedValue(existingApproval);

    const res = await request(createApp()).post(`/api/v1/tasks/${TASK_ID}/approvals`).set(auth(QUINN_TOKEN)).send({ type: 'tech_design' });
    expect(res.status).toBe(200);
    expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
    expect(prismaMock.taskComment.create).not.toHaveBeenCalled();

    const args = updateArgs();
    expect(args.data).not.toHaveProperty('attentionOwners');
  });

  it('revoking a gate restores the handoff fields but never prepends onto attentionOwners (AC3 revoke)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      attentionOwners: attentionOwnersFromList(['Rowan'])
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn' }));
    prismaMock.taskApproval.update.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn', state: 'revoked', revokedAt: new Date() }));
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).delete(`/api/v1/tasks/${TASK_ID}/approvals/tech_design`).set(auth(QUINN_TOKEN));
    expect(res.status).toBe(200);

    const args = updateArgs();
    expect(args.data.workflowHandoffRoleId).toBe('tech_design_approver');
    expect(args.data.workflowHandoffGate).toBe('tech_design');
    expect(args.data.workflowHandoffReason).toBe('Tech design approval is required');
    expect(args.data).not.toHaveProperty('attentionOwners');
  });

  it('revoking a gate whose owner is already at the head still never touches attentionOwners (AC3)', async () => {
    prismaMock.task.findUnique.mockResolvedValue({
      ...activeTask,
      workflowHandoffRoleId: 'tech_design_approver',
      workflowHandoffGate: 'tech_design',
      workflowHandoffReason: 'Tech design approval is required',
      attentionOwners: attentionOwnersFromList(['Quinn', 'Rowan'])
    });
    prismaMock.taskApproval.findUnique.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn' }));
    prismaMock.taskApproval.update.mockResolvedValue(approval({ type: 'tech_design', owner: 'Quinn', state: 'revoked', revokedAt: new Date() }));
    prismaMock.taskComment.create.mockResolvedValue({});

    const res = await request(createApp()).delete(`/api/v1/tasks/${TASK_ID}/approvals/tech_design`).set(auth(QUINN_TOKEN));
    expect(res.status).toBe(200);

    const args = updateArgs();
    expect(args.data.workflowHandoffRoleId).toBe('tech_design_approver');
    expect(args.data).not.toHaveProperty('attentionOwners');
  });
});

describe('TASKS_API_APPROVAL_SERVICE_CREDENTIALS module-load validation', () => {
  // Re-import authenticate.ts with a controlled env value, capturing any
  // thrown error from module-load validation. Restores the previous env
  // and resets the module cache so subsequent tests reuse the original
  // (good) module captured at file load.
  async function importAuthenticatorWith(envValue: string | undefined) {
    vi.resetModules();
    const prev = process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS;
    if (envValue === undefined) delete process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS;
    else process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = envValue;
    try {
      return await import('../src/middleware/authenticate.ts');
    } finally {
      if (prev === undefined) delete process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS;
      else process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS = prev;
      vi.resetModules();
    }
  }

  it('throws at module load when credentials env is not valid JSON', async () => {
    await expect(importAuthenticatorWith('{not-json')).rejects.toThrow(/must be valid JSON/);
  });

  it('throws at module load when credentials env is not a JSON array', async () => {
    const object = JSON.stringify({ token: 'a'.repeat(20), actor: 'Tom', approvalTypes: ['spec'] });
    await expect(importAuthenticatorWith(object)).rejects.toThrow(/must be a JSON array/);
  });

  it('throws at module load when an entry is invalid', async () => {
    const badEntry = JSON.stringify([{ token: 'short', actor: 'Tom', approvalTypes: ['spec'] }]);
    await expect(importAuthenticatorWith(badEntry)).rejects.toThrow(/TASKS_API_APPROVAL_SERVICE_CREDENTIALS\[0\] is invalid/);
  });

  it('loads cleanly when credentials env is a valid array', async () => {
    const valid = JSON.stringify([{ token: 'a'.repeat(20), actor: 'Tom', approvalTypes: ['spec', 'accepted'] }]);
    await expect(importAuthenticatorWith(valid)).resolves.toBeDefined();
  });
});

// --- AC3 of task ad8346ee: revoke-only permission for the lobster ---------
//
// AC3 requires the lobster to revoke a `qa_agent` approval whose AC-evidence
// pins no longer match the PR. The lobster must never be able to GRANT one:
// that is the gate AC1 exists to police, and handing it grant rights would
// defeat the whole task. These tests pin both halves of that asymmetry.
describe('revoke-only permission (AC3 of task ad8346ee)', () => {
  function armRevoke() {
    prismaMock.task.findUnique.mockResolvedValue({ ...activeTask, status: 'doing' });
    prismaMock.taskApproval.findUnique.mockResolvedValue(
      approval({ type: 'qa_agent', owner: 'Ash', state: 'approved' })
    );
    prismaMock.taskApproval.update.mockResolvedValue(
      approval({ type: 'qa_agent', owner: 'Ash', state: 'revoked' })
    );
    prismaMock.taskComment.create.mockResolvedValue({});
  }

  beforeEach(() => {
    prismaMock.taskApproval.update.mockReset();
    prismaMock.task.findUnique.mockReset();
  });

  it('lets the lobster REVOKE a qa_agent approval', async () => {
    armRevoke();
    const res = await request(createApp())
      .delete(`/api/v1/tasks/${TASK_ID}/approvals/qa_agent`)
      .set(auth(LOBSTER_TOKEN));
    expect(res.status).toBe(200);
    expect(prismaMock.taskApproval.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: 'revoked' }) })
    );
  });

  it('still refuses the lobster a qa_agent GRANT', async () => {
    // The asymmetry is the whole point: revoke-only, never grant. A future
    // edit that collapsed both into one permission set would silently let
    // the lobster approve the gate it is supposed to police.
    armRevoke();
    prismaMock.taskApproval.findUnique.mockResolvedValue(null);
    const res = await request(createApp())
      .post(`/api/v1/tasks/${TASK_ID}/approvals`)
      .set(auth(LOBSTER_TOKEN))
      .send({ type: 'qa_agent', attestation: freshAttestation() });
    expect(res.status).toBe(403);
    expect(prismaMock.taskApproval.upsert).not.toHaveBeenCalled();
  });

  it('does not widen the lobster beyond qa_agent revocation', async () => {
    // Revoke-only is scoped to exactly one type. `spec` revocation stays with
    // Quinn's reconciler; the lobster gains nothing else.
    armRevoke();
    const res = await request(createApp())
      .delete(`/api/v1/tasks/${TASK_ID}/approvals/spec`)
      .set(auth(LOBSTER_TOKEN));
    expect(res.status).toBe(403);
    expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
  });

  it('does not widen the lobster into accepted or tech_design either', async () => {
    armRevoke();
    for (const type of ['accepted', 'tech_design']) {
      prismaMock.taskApproval.update.mockClear();
      const res = await request(createApp())
        .delete(`/api/v1/tasks/${TASK_ID}/approvals/${type}`)
        .set(auth(LOBSTER_TOKEN));
      expect(res.status).toBe(403);
    }
    expect(prismaMock.taskApproval.update).not.toHaveBeenCalled();
  });
});
