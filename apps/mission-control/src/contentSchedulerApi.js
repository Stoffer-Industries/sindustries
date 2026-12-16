// Thin client for the Content Scheduler API endpoints.
//
// The scheduler is a separate service from tasks-api after the extraction.
// Its base URL is build-time configurable and has a local port fallback for
// the two Mission Control dev modes. All methods throw on non-2xx with the
// parsed error body attached.
//
// Browser identity: the Content Scheduler API accepts a Clerk session bearer
// token (the shared Sindustries identity) or a scheduler service bearer.
// The browser no longer relies on a cross-subdomain cookie — `credentials:
// 'include'` is gone and every request carries `Authorization: Bearer
// <Clerk session JWT>` obtained through the existing in-memory
// `getAccessToken()` seam. A token-acquisition failure performs no fetch.
//
// Task: 115e8d89-be43-4b81-9e0e-9ab422810f5f
// Tech design: docs/specs/content-scheduler-tab-tech-design.md
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md

import { getAccessToken } from './auth/token.js';

const DEFAULT_API_BASE_BY_PORT = {
  '5173': 'http://localhost:4000/api/v1',
  '5174': 'http://localhost:4001/api/v1',
  '5175': 'http://localhost:4004/api/v1',
  '5176': 'http://localhost:4003/api/v1'
};

export function contentSchedulerApiBaseUrl() {
  return (
    import.meta.env.VITE_CONTENT_SCHEDULER_API_BASE_URL
    ?? DEFAULT_API_BASE_BY_PORT[window.location.port]
    ?? 'http://localhost:4003/api/v1'
  );
}

// A uuid-shaped path segment is an item id. Collapsing it to `:id` keeps
// the telemetry event shape stable and keeps the log out of item-index
// territory.
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function routeTemplate(path) {
  return path
    .split('/')
    .map((segment) => (UUID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/');
}

/**
 * Sanitized structured auth-failure event (AC6).
 *
 * Carries only the route template, method, status, and reason category.
 * It never carries a bearer value, a claim, an item id, or item content.
 * The server emits the matching boundary event (services/content-scheduler-api
 * src/middleware/requireAuth.ts) so a staging failure can be correlated
 * across both sides.
 */
function reportAuthFailure({ path, method, status, code }) {
  // eslint-disable-next-line no-console
  console.warn(
    JSON.stringify({
      event: 'auth_failure',
      service: 'mission-control',
      surface: 'content-scheduler',
      routeTemplate: routeTemplate(path),
      method,
      status: status ?? null,
      reason: code
    })
  );
}

async function request(path, { method = 'GET', body, actor } = {}) {
  // A fresh token per request: the Clerk session token is short-lived and
  // is never cached, stored, or persisted by the app.
  //
  // A token-acquisition failure performs NO fetch. `getAccessToken()` throws
  // a plain `Error` — it has no `body` property and no HTTP status — so the
  // failure is reported with its own code (`AUTH_UNAVAILABLE`) and a null
  // status instead of being read off the error object.
  let token;
  try {
    token = await getAccessToken();
  } catch (err) {
    reportAuthFailure({ path, method, status: null, code: 'AUTH_UNAVAILABLE' });
    const error = new Error(err?.message ?? 'Authentication is not available');
    error.code = 'AUTH_UNAVAILABLE';
    error.status = null;
    throw error;
  }

  const res = await fetch(`${contentSchedulerApiBaseUrl()}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...(actor ? { 'x-actor': actor } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const code = parsed?.error?.code ?? 'UNKNOWN';
    if (res.status === 401 || res.status === 403) {
      reportAuthFailure({ path, method, status: res.status, code });
    }
    const error = new Error(parsed?.error?.message ?? `Content Scheduler API ${res.status}`);
    error.code = code;
    error.status = res.status;
    throw error;
  }
  return parsed?.data ?? null;
}

/**
 * Principal probe for the scheduler surface.
 *
 * The tab calls this BEFORE it loads any scheduler data. `200` means the
 * caller may load data; `403` means the signed-in subject is not on the
 * scheduler allowlist and the tab must render a not-authorized state
 * instead of mounting the calendar (AC3). `401` is a fail-closed
 * authentication error (AC6).
 */
export async function fetchPrincipal() {
  return request('/auth/principal');
}

export async function listItems(status) {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return request(`/content-scheduler/items${qs}`);
}

export async function createItem({ kind, body, parts, source, sourceRef, scheduledFor, actor }) {
  // Thread items (task 1016cbff PR B) send `parts` (an ordered array of
  // { body } entries) and omit `body` — the server stores parts[0].body
  // as the root and parts[1..n] as ordered reply rows. Single-tweet items
  // still use `body` unchanged. The server validates the discrimination
  // and rejects mixed shape (body + parts) on thread creates.
  const payload = { kind, source, sourceRef, scheduledFor };
  if (kind === 'thread') {
    payload.parts = parts;
  } else {
    payload.body = body;
  }
  return request('/content-scheduler/items', {
    method: 'POST',
    body: payload,
    actor
  });
}

export async function updateItem(id, patch, { actor } = {}) {
  return request(`/content-scheduler/items/${id}`, {
    method: 'PATCH',
    body: patch,
    actor
  });
}

export async function approveItem(id, actor) {
  return request(`/content-scheduler/items/${id}/approve`, { method: 'POST', actor });
}

export async function unapproveItem(id, actor) {
  return request(`/content-scheduler/items/${id}/unapprove`, { method: 'POST', actor });
}

export async function publishItem(id) {
  // Browser manual publish uses its OWN route. The worker-owned
  // `POST /content-scheduler/items/:id/publish` demands the machine
  // `x-actor-secret` credential in production — a secret the browser must
  // never hold — so the browser calls `manual-publish`, which is gated by
  // the same Clerk-or-service bearer as every other browser command.
  //
  // No `x-actor` header is sent: the verified principal is the only actor
  // the server accepts for this command (AC5).
  return request(`/content-scheduler/items/${id}/manual-publish`, { method: 'POST' });
}

export async function removeItem(id, actor) {
  return request(`/content-scheduler/items/${id}/remove`, { method: 'POST', actor });
}

export async function reorderItems(ids, actor) {
  return request('/content-scheduler/reorder', { method: 'POST', body: { ids }, actor });
}

export async function getTodayStatus() {
  return request('/content-scheduler/today-status');
}
