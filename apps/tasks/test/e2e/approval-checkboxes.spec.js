import { expect, test } from '@playwright/test';

// The Clerk boundary retired the password-backed session, so this spec no
// longer drives a sign-in form. The harness establishes the session up front:
// the app is mounted with the test-only session seam (see
// apps/tasks/src/auth/e2eSession.js) and the API session is stubbed as an
// already-signed-in actor, which is what the approval controls now require.
test('approval checkboxes approve, revoke, reconcile, and roll back failures', async ({ page }) => {
  const task = {
    id: 'approval-task', title: 'Approval target', description: '', status: 'ready',
    statusChangedAt: new Date().toISOString(), priority: 'medium', archivedAt: null,
    blocked: false, tags: [], taskType: 'feature', approvals: [], comments: []
  };
  let failNextApproval = false;

  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();

    if (method === 'GET' && /\/auth\/session$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          data: {
            actor: 'Tom',
            displayName: 'Tom',
            approvalTypes: ['spec', 'tech_design', 'qa_agent', 'accepted']
          }
        }
      });
      return;
    }
    if (method === 'GET' && /\/task-types\/feature\/required-approvals$/.test(url.pathname)) {
      await route.fulfill({ json: { data: { taskType: 'feature', requiredApprovals: ['spec'], version: 1, source: 'builtin-default' } } });
      return;
    }
    if (method === 'GET' && /\/tasks$/.test(url.pathname)) {
      await route.fulfill({ json: { data: [task] } });
      return;
    }
    if (method === 'GET' && /\/tasks\/approval-task$/.test(url.pathname)) {
      await route.fulfill({ json: { data: task } });
      return;
    }
    if (method === 'POST' && /\/tasks\/approval-task\/approvals$/.test(url.pathname)) {
      expect(request.postDataJSON()).toEqual({ type: 'spec' });
      if (failNextApproval) {
        failNextApproval = false;
        await route.fulfill({ status: 403, json: { error: { message: 'Approval denied' } } });
        return;
      }
      const approval = {
        id: 'approval-1', type: 'spec', owner: 'Tom', state: 'approved',
        approvedAt: new Date().toISOString(), revokedAt: null, note: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      task.approvals = [approval];
      task.comments.push({ id: 'audit-1', author: 'Tom', text: 'Approval spec approved by Tom.', createdAt: new Date().toISOString() });
      await route.fulfill({ json: { data: approval } });
      return;
    }
    if (method === 'DELETE' && /\/tasks\/approval-task\/approvals\/spec$/.test(url.pathname)) {
      task.approvals = [{ ...task.approvals[0], state: 'revoked', revokedAt: new Date().toISOString() }];
      await route.fulfill({ json: { data: task.approvals[0] } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Approval target' }).first().click();
  const checkbox = page.getByRole('checkbox', { name: 'Spec approval' });

  await expect(checkbox).not.toBeChecked();
  await expect(checkbox).toBeEnabled();
  await expect(page.getByText('Signed in as Tom')).toBeVisible();

  // The session already exists, so the first click approves straight away.
  // Use .click() instead of .check() because the optimistic state is rolled
  // back by a rejected request, and the strict .check() helper would time out
  // waiting for the box to settle as checked during that interim state.
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await expect(page.getByText('Approval spec approved by Tom.')).toBeVisible();

  await checkbox.uncheck();
  await expect(checkbox).not.toBeChecked();

  failNextApproval = true;
  // Same swap for the forced-403 rollback path: .click() lets the optimistic
  // state advance briefly and then roll back to unchecked when the server
  // denies; the strict .check() helper would not tolerate that interim state.
  await checkbox.click();
  await expect(page.getByRole('alert')).toContainText('Approval denied');
  await expect(checkbox).not.toBeChecked();
});

// Task `6e0bd691`: Tom overrides the `qa_agent` gate. A bare Tom qa_agent
// POST is refused server-side by the attestation gate, so the UI offers the
// distinct "Request human override" action instead, behind a modal that
// requires a reason. The request is recorded, not granted.
test('Tom requests a qa_agent human override with a required reason', async ({ page }) => {
  const task = {
    id: 'approval-task', title: 'Approval target', description: '', status: 'ready',
    statusChangedAt: new Date().toISOString(), priority: 'medium', archivedAt: null,
    blocked: false, tags: [], taskType: 'feature', approvals: [], comments: []
  };
  const overrideRequests = [];

  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();

    if (method === 'GET' && /\/auth\/session$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          data: {
            actor: 'Tom',
            displayName: 'Tom',
            approvalTypes: ['spec', 'tech_design', 'qa_agent', 'accepted']
          }
        }
      });
      return;
    }
    if (method === 'GET' && /\/task-types\/feature\/required-approvals$/.test(url.pathname)) {
      await route.fulfill({ json: { data: { taskType: 'feature', requiredApprovals: ['spec', 'qa_agent'], version: 1, source: 'builtin-default' } } });
      return;
    }
    if (method === 'GET' && /\/tasks$/.test(url.pathname)) {
      await route.fulfill({ json: { data: [task] } });
      return;
    }
    if (method === 'GET' && /\/tasks\/approval-task$/.test(url.pathname)) {
      await route.fulfill({ json: { data: task } });
      return;
    }
    if (method === 'POST' && /\/tasks\/approval-task\/approvals\/qa_agent\/override-requests$/.test(url.pathname)) {
      const body = request.postDataJSON();
      overrideRequests.push(body);
      const approval = {
        id: 'qa-1', type: 'qa_agent', owner: 'Ash', state: 'pending',
        approvedAt: null, revokedAt: null, note: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        qaGrantSource: null,
        overrideRequestId: 'b5f3c0e2-0000-4000-8000-000000000001',
        overrideRequestedBy: 'Tom',
        overrideRequestedAt: new Date().toISOString(),
        overrideReason: body.reason
      };
      task.approvals = [approval];
      await route.fulfill({ json: { data: approval } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Approval target' }).first().click();

  // Tom gets the override action on the unapproved QA row, and NOT an
  // ordinary QA grant checkbox (the server would refuse it).
  const overrideButton = page.getByRole('button', { name: 'Request human override' });
  await expect(overrideButton).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'QA (Ash) approval' })).toHaveCount(0);

  // Scope the status/alert assertions to the approvals section: the board
  // shell renders its own role="status" regions.
  const approvalsSection = page.getByLabel('Approvals', { exact: true });

  await overrideButton.click();
  const dialog = page.getByRole('dialog', { name: 'Request human override' });
  await expect(dialog).toBeVisible();

  // The reason is mandatory: an empty submit never reaches the API.
  await dialog.getByRole('button', { name: 'Request override' }).click();
  await expect(approvalsSection.getByRole('alert')).toContainText('A reason is required');
  expect(overrideRequests).toHaveLength(0);

  await dialog.getByLabel('Override reason (required)').fill('Ash is unavailable; QA reviewed manually.');
  await dialog.getByRole('button', { name: 'Request override' }).click();

  await expect(dialog).toHaveCount(0);
  // Exactly one request, and the client never supplies the actor.
  expect(overrideRequests).toEqual([{ reason: 'Ash is unavailable; QA reviewed manually.' }]);
  await expect(approvalsSection.getByRole('status')).toContainText('Override requested by Tom');
  await expect(page.getByRole('button', { name: 'Request human override' })).toHaveCount(0);
});
