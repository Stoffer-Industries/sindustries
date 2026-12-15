import { getAccessToken } from './auth/token.js';

// Task-related types
export interface TaskFilters {
  q?: string;
  status?: string;
  priority?: string;
  tag?: string;
  assignee?: string;
  taskType?: TaskType | '';
  includeArchived?: boolean;
  // Discovery-queue ownership filters. Both query the API for tasks where the
  // named owner has an outstanding handoff (`workflowGateOwner`) or an
  // exceptional / unmodelled attention request (`attentionOwner`). They are
  // independent surfaces — see `apps/tasks/SPEC.md` Flow 9.
  workflowGateOwner?: string;
  attentionOwner?: string;
  // Note: 'ready' boolean filter is deprecated; use status='ready' instead
}

export type TaskType = 'content' | 'code' | 'research' | 'feature';

export interface Comment {
  id?: string | number;
  author: string;
  text: string;
  createdAt?: string;
}

export interface DependencyReference {
  id: string | number;
  title: string;
  status: string;
  completedAt?: string | null;
}

/**
 * The bounded list row — exactly what `GET /api/v1/tasks` ships
 * (task `f597a4a3`, AC2).
 *
 * The list used to carry the description, the comment thread, the approval
 * rows, attention-owner audit rows and dependency histories for every task,
 * and the board re-read and re-shipped all of it on every poll. The compact
 * card projection keeps only ordered owner names, the current derived gate,
 * and the dependency-blocked scalar; full relation histories remain detail-only.
 *
 * A component that renders a board row types the row as `TaskSummary`, so
 * reaching for a detail-only field is a compile error instead of an
 * `undefined` at runtime.
 */
export interface TaskSummary {
  id: string | number;
  title: string;
  status: string;  // open | ready | doing | acceptance | done
  statusChangedAt: string;
  priority: string;
  dueAt: string | null;
  completedAt: string | null;
  assignee: string | null;
  archivedAt: string | null;
  blocked: boolean;
  createdAt: string;
  updatedAt: string;
  taskType: TaskType | null;
  tags: string[];
  dependencyBlocked: boolean;
  attentionOwners: string[];
  workflowGates: Array<{ type?: string; gate?: string; owner?: string | null; state: string }>;
}

/**
 * The complete task contract — `GET /tasks/:id`, and the body every task
 * mutation returns.
 */
export interface TaskDetail {
  id: string | number;
  title: string;
  description?: string | null;
  status: string;  // open | ready | doing | acceptance | done
  priority: string;
  assignee?: string | null;
  dueAt?: string | null;
  tags?: Array<{ name: string } | string>;
  blocked?: boolean;
  taskType?: TaskType | null;
  archivedAt?: string | null;
  createdAt?: string | null;
  completedAt?: string | null;
  updatedAt?: string | null;
  statusChangedAt?: string | null;
  comments?: Comment[];
  approvals?: TaskApproval[];
  dependsOn?: DependencyReference[];
  dependsOnIds?: Array<string | number>;
  dependencyBlocked?: boolean;
  workflowGates?: Array<{ type?: string; gate?: string; owner?: string | null; state: string }>;
  attentionOwners?: string[];
  topAttentionOwner?: string | null;
  attentionOwnerDetails?: Array<{ id: string; owner: string; position: number; addedBy?: string | null; note?: string | null; createdAt: string }>;
}

/** Legacy alias — every mutation and the detail route return the full task. */
export type Task = TaskDetail;

export interface CreateTaskPayload {
  title: string;
  description?: string | null;
  priority?: string;
  dueAt?: string | null;
  assignee?: string | null;
  tags?: string[];
  blocked?: boolean;
  dependsOnIds?: Array<string | number>;
  taskType?: TaskType | null;
  // Note: 'ready' field removed; use status='ready' instead
}

export interface UpdateTaskPayload {
  title?: string;
  description?: string | null;
  status?: string;
  priority?: string;
  assignee?: string | null;
  dueAt?: string | null;
  tags?: string[];
  blocked?: boolean;
  taskType?: TaskType | null;
  dependsOnIds?: Array<string | number>;
  // Note: 'ready' field removed — use status field instead
}

export interface CreateCommentPayload {
  author: string;
  text: string;
}

export type ApprovalType = 'spec' | 'tech_design' | 'qa_agent' | 'accepted';
export type ApprovalState = 'approved' | 'revoked';

/**
 * How a `qa_agent` gate was granted (task `6e0bd691`).
 *
 * `attested` is Ash's evidence-backed grant. `human_override` is Tom's
 * override, which only ever exists after a request AND a workflow
 * fulfilment that sealed it with live PR evidence pins.
 */
export type QaGrantSource = 'attested' | 'human_override';

export interface TaskApproval {
  id: string;
  type: ApprovalType;
  owner: string;
  state: ApprovalState;
  approvedAt: string;
  revokedAt: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  /** `qa_agent` only: which path granted the gate. */
  qaGrantSource?: QaGrantSource | null;
  /** `qa_agent` only: the id of a pending override request. */
  overrideRequestId?: string | null;
  /** `qa_agent` only: the server-derived requester of an override. */
  overrideRequestedBy?: string | null;
  /** `qa_agent` only: when the override was requested. */
  overrideRequestedAt?: string | null;
  /** `qa_agent` only: the mandatory reason for an override. */
  overrideReason?: string | null;
}

export interface RequiredApprovals {
  taskType: TaskType;
  requiredApprovals: ApprovalType[];
  version: number;
  source: 'config-file' | 'builtin-default';
}

export interface CreateTaskApprovalPayload {
  type: ApprovalType;
  note?: string;
}

export interface AuthActor {
  actor?: string;
  username?: string;
  displayName?: string | null;
  approvalTypes: ApprovalType[];
  expiresAt?: string;
}


// API Response wrapper
interface ApiResponse<T> {
  data: T;
  error?: {
    message: string;
    code?: string;
  };
}


export class TasksApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'TasksApiError';
  }
}
const DEFAULT_API_BASE_BY_PORT: Record<string, string> = {
  '5173': 'http://localhost:4000/api/v1',
  '5174': 'http://localhost:4001/api/v1'
};

const API_BASE =
  import.meta.env.VITE_TASKS_API_BASE_URL
  ?? DEFAULT_API_BASE_BY_PORT[window.location.port]
  ?? 'http://localhost:4001/api/v1';

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const token = await getAccessToken();
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(options?.headers ?? {}),
      authorization: `Bearer ${token}`
    }
  });

  const body = response.status === 204
    ? ({ data: null } as ApiResponse<T>)
    : await response.json() as ApiResponse<T>;
  if (!response.ok) {
    throw new TasksApiError(body?.error?.message ?? 'Request failed', response.status, body?.error?.code);
  }
  return body.data;
}

/**
 * The result of a conditional list read.
 *
 * `notModified` is true when the server answered `304 Not Modified`: the
 * board data did not change since the last read, the full payload was not
 * transferred, and `tasks` carries no rows — the caller keeps the rows it
 * already has.
 */
export interface TaskListResult {
  tasks: TaskSummary[];
  etag: string | null;
  notModified: boolean;
}

/**
 * One entity tag per normalised list query.
 *
 * The API answers `304 Not Modified` when the board data did not change, so
 * the client keeps one validator per filter set and sends it back on the
 * next poll. The validator is keyed by the exact query string, so two
 * different filter sets never share one. It is cleared when the
 * authenticated principal changes: a validator must never cross an
 * authorisation boundary.
 */
const listValidators = new Map<string, string>();

/** Forget every cached list validator (principal change, sign-out). */
export function clearTaskListValidators(): void {
  listValidators.clear();
}

/** The principal the cached validators belong to; `undefined` until known. */
let knownPrincipal: string | undefined;

function readHeader(response: Response, name: string): string | null {
  const value = response.headers?.get?.(name);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Fetch the task list with optional filters, using the API's conditional
 * read path.
 *
 * The first request for a filter set has no validator and gets a `200` plus
 * an entity tag. Every later request sends that tag back; when nothing
 * changed the server answers `304` and no list payload is transferred.
 */
export async function fetchTasks(filters: TaskFilters): Promise<TaskListResult> {
  const query = new URLSearchParams({ sort: 'priority', limit: '10000' });
  if (filters.q) query.set('q', filters.q);
  if (filters.status) query.set('status', filters.status);
  if (filters.priority) query.set('priority', filters.priority);
  if (filters.tag) query.set('tag', filters.tag);
  if (filters.assignee) query.set('assignee', filters.assignee);
  if (filters.taskType) query.set('taskType', filters.taskType);
  if (filters.workflowGateOwner) query.set('workflowGateOwner', filters.workflowGateOwner);
  if (filters.attentionOwner) query.set('attentionOwner', filters.attentionOwner);
  if (filters.includeArchived) query.set('includeArchived', 'true');
  // Note: 'ready' boolean filter is deprecated; use status='ready' instead
  const queryString = query.toString();

  const token = await getAccessToken();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`
  };
  const known = listValidators.get(queryString);
  if (known) headers['if-none-match'] = known;

  const response = await fetch(`${API_BASE}/tasks?${queryString}`, { headers });

  if (response.status === 304) {
    // Nothing changed: the caller keeps the rows it already has.
    return { tasks: [], etag: known ?? null, notModified: true };
  }

  const body = await response.json() as ApiResponse<TaskSummary[]>;
  if (!response.ok) {
    throw new TasksApiError(body?.error?.message ?? 'Request failed', response.status, body?.error?.code);
  }

  const etag = readHeader(response, 'etag');
  if (etag) listValidators.set(queryString, etag);
  else listValidators.delete(queryString);
  return { tasks: body.data ?? [], etag, notModified: false };
}

/**
 * Create a new task
 */
export async function createTask(payload: CreateTaskPayload): Promise<Task> {
  return api<Task>('/tasks', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * Update an existing task
 */
export async function updateTask(id: string | number, patch: UpdateTaskPayload): Promise<Task> {
  return api<Task>('/tasks/' + id, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}

/**
 * Fetch a single task by ID — the complete detail contract.
 */
export async function fetchTask(id: string | number): Promise<TaskDetail> {
  return api<TaskDetail>('/tasks/' + id);
}

/** One frame delivered by the task change stream (SSE). */
export interface TaskChangeFrame {
  event: 'hello' | 'task-change' | 'resync' | 'heartbeat' | string;
  /** The durable cursor. `null` when the server sent no `id:` field. */
  id: string | null;
  data: Record<string, unknown>;
}

/** Parse one raw SSE block (`id:` / `event:` / `data:` lines). */
function parseTaskChangeFrame(raw: string): TaskChangeFrame | null {
  let event = 'message';
  let id: string | null = null;
  const dataLines: string[] = [];

  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'id') id = value;
    else if (field === 'data') dataLines.push(value);
  }

  if (event === 'message' && dataLines.length === 0) return null;

  let data: Record<string, unknown> = {};
  if (dataLines.length > 0) {
    try {
      data = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      data = {};
    }
  }

  return { event, id, data };
}

/**
 * Open the task change stream (SSE) and hand every frame to `onFrame`.
 *
 * `fetch` + a streamed body instead of `EventSource`: the bearer credential
 * has to travel in the `Authorization` header, and an `EventSource` cannot
 * send headers - a token in the query string would land in every access log.
 *
 * The promise resolves when the server closes the stream and rejects when the
 * connection fails, so the caller can reconnect with the last cursor it saw.
 */
export async function openTaskChangeStream(options: {
  lastEventId?: string | null;
  signal: AbortSignal;
  onFrame: (frame: TaskChangeFrame) => void;
}): Promise<void> {
  const token = await getAccessToken();
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'text/event-stream'
  };
  if (options.lastEventId) headers['last-event-id'] = options.lastEventId;

  const response = await fetch(`${API_BASE}/tasks/stream`, { headers, signal: options.signal });
  if (!response.ok) {
    throw new TasksApiError(
      'Task change stream unavailable',
      response.status,
      response.status === 503 ? 'SSE_OVER_CAPACITY' : undefined
    );
  }
  if (!response.body) {
    throw new Error('Task change stream unavailable');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame = parseTaskChangeFrame(raw);
        if (frame) options.onFrame(frame);
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * Archive a task
 */
export async function archiveTask(id: string | number): Promise<null> {
  return api<null>('/tasks/' + id, { method: 'DELETE' });
}

/**
 * Add a comment to a task
 */
export async function createTaskComment(id: string | number, payload: CreateCommentPayload): Promise<Comment> {
  return api<Comment>('/tasks/' + id + '/comments', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * Fetch the required approvals for a given task type.
 * Used by the editor's Approvals section to resolve which `<ApprovalType>`
 * rows to render for a task. The Tasks API reads a configurable YAML file
 * plus a built-in default; this endpoint exposes the resolved list.
 */
export async function fetchRequiredApprovals(taskType: TaskType): Promise<RequiredApprovals> {
  return api<RequiredApprovals>(`/task-types/${taskType}/required-approvals`);
}

/**
 * Resolve the current allowlisted Clerk principal.
 *
 * A different principal means a different authorisation scope, so the
 * cached list validators are dropped: they belong to the previous scope and
 * must not be replayed against it.
 */
export async function fetchAuthSession(): Promise<AuthActor> {
  const session = await api<AuthActor>('/auth/session');
  const principal = session?.actor ?? session?.username ?? 'anonymous';
  if (knownPrincipal !== undefined && knownPrincipal !== principal) {
    clearTaskListValidators();
  }
  knownPrincipal = principal;
  return session;
}

/**
 * Approve a task as the authenticated browser user. Ownership is derived from
 * the session by the API and must never be supplied by the UI.
 */
export async function createTaskApproval(
  id: string | number,
  payload: CreateTaskApprovalPayload
): Promise<TaskApproval> {
  return api<TaskApproval>(`/tasks/${id}/approvals`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * Request a human override of the `qa_agent` gate (task `6e0bd691`).
 *
 * This is a REQUEST, not a grant: the API records the server-derived
 * requester, the time and the required reason on the pending approval row,
 * and the delivery workflow seals it with live PR evidence on its next
 * pass. Only Tom may call it — the API refuses every other actor with
 * `QA_OVERRIDE_FORBIDDEN`.
 */
export async function requestQaAgentOverride(
  id: string | number,
  payload: { reason: string }
): Promise<TaskApproval> {
  return api<TaskApproval>(`/tasks/${id}/approvals/qa_agent/override-requests`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/** Revoke an approval as the authenticated browser user. */
export async function deleteTaskApproval(
  id: string | number,
  type: ApprovalType
): Promise<TaskApproval | null> {
  return api<TaskApproval | null>(`/tasks/${id}/approvals/${type}`, {
    method: 'DELETE'
  });
}

/** Per-row write payload for the attention-owner stack (AC2). */
export interface CreateAttentionOwnerPayload {
  owner: string;
  note: string;
  position?: number;
}

/** Per-row update payload — at least one field must be supplied. */
export interface UpdateAttentionOwnerPayload {
  owner?: string;
  note?: string;
  position?: number;
}

export interface AttentionOwnerRowResponse {
  id: string;
  owner: string;
  addedBy?: string | null;
  note?: string | null;
  position: number;
  createdAt: string;
}

export interface AttentionOwnerMutationResponse {
  data: Task;
  row?: AttentionOwnerRowResponse;
  resolved?: string;
  nextTopOwner?: string | null;
  removed?: { id: string; owner: string };
}

/**
 * POST /tasks/:id/attention-owners — add a row with a required reason
 * (AC2). Returns the refreshed task mapper payload plus the new row.
 */
export async function createAttentionOwner(
  id: string | number,
  payload: CreateAttentionOwnerPayload
): Promise<AttentionOwnerMutationResponse> {
  return api<AttentionOwnerMutationResponse>(`/tasks/${id}/attention-owners`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

/**
 * PATCH /tasks/:id/attention-owners/:rowId — rename / move / edit reason.
 */
export async function updateAttentionOwner(
  id: string | number,
  rowId: string,
  payload: UpdateAttentionOwnerPayload
): Promise<AttentionOwnerMutationResponse> {
  return api<AttentionOwnerMutationResponse>(`/tasks/${id}/attention-owners/${rowId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload)
  });
}

/**
 * DELETE /tasks/:id/attention-owners/:rowId — remove a single row.
 */
export async function deleteAttentionOwner(
  id: string | number,
  rowId: string,
  reason?: string
): Promise<AttentionOwnerMutationResponse> {
  return api<AttentionOwnerMutationResponse>(`/tasks/${id}/attention-owners/${rowId}`, {
    method: 'DELETE',
    body: JSON.stringify(reason ? { reason } : {})
  });
}

/**
 * POST /tasks/:id/attention-owners/self-resolve — remove the current
 * top slot only (AC5). Returns the post-resolve task mapper payload.
 */
export async function resolveOwnAttentionOwner(
  id: string | number,
  note?: string
): Promise<AttentionOwnerMutationResponse> {
  return api<AttentionOwnerMutationResponse>(`/tasks/${id}/attention-owners/self-resolve`, {
    method: 'POST',
    body: JSON.stringify(note ? { note } : {})
  });
}
