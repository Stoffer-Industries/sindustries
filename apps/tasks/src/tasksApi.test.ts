import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  fetchTasks,
  clearTaskListValidators,
  createTask,
  updateTask,
  fetchTask,
  archiveTask,
  createTaskComment,
  createTaskApproval,
  deleteTaskApproval,
  fetchAuthSession
} from './tasksApi.ts';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Helper to create mock response
const mockResponse = (data, ok = true) => ({
  ok,
  json: vi.fn().mockResolvedValue({ data })
});

// Helper to create a mock response that carries an entity tag
const mockEtagResponse = (data: unknown, etag: string) => ({
  ok: true,
  status: 200,
  headers: {
    get: (name: string) => (String(name).toLowerCase() === 'etag' ? etag : null)
  },
  json: vi.fn().mockResolvedValue({ data })
});

describe('tasksApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The list validators live in module scope: a test must not inherit the
    // validator a previous test stored.
    clearTaskListValidators();
  });

  describe('fetchTasks', () => {
    it('fetches tasks with no filters', async () => {
      const tasks = [{ id: 1, title: 'Task 1' }];
      mockFetch.mockResolvedValueOnce(mockResponse(tasks));

      const result = await fetchTasks({});

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks?sort=priority&limit=10000',
        expect.any(Object)
      );
      expect(result.tasks).toEqual(tasks);
      expect(result.notModified).toBe(false);
      expect(result.etag).toBeNull();
    });

    it('adds query parameters for filters', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse([]));

      await fetchTasks({ q: 'test', status: 'open', priority: 'high' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('q=test'),
        expect.any(Object)
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('status=open'),
        expect.any(Object)
      );
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('priority=high'),
        expect.any(Object)
      );
    });

    it('includes archived flag when set', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse([]));

      await fetchTasks({ includeArchived: true });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('includeArchived=true'),
        expect.any(Object)
      );
    });

    it('adds task type filter when set', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse([]));

      await fetchTasks({ taskType: 'feature' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('taskType=feature'),
        expect.any(Object)
      );
    });

    it('adds workflowGateOwner filter when set', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse([]));

      await fetchTasks({ workflowGateOwner: 'Quinn' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('workflowGateOwner=Quinn'),
        expect.any(Object)
      );
    });

    it('adds attentionOwner filter when set', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse([]));

      await fetchTasks({ attentionOwner: 'Tom' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('attentionOwner=Tom'),
        expect.any(Object)
      );
    });

    it('omits ownership filters when unset', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse([]));

      await fetchTasks({ status: 'open' });

      const url = mockFetch.mock.calls[0][0] as string;
      expect(url).not.toContain('workflowGateOwner=');
      expect(url).not.toContain('attentionOwner=');
    });

    it('stores the entity tag and sends it back on the next read', async () => {
      mockFetch.mockResolvedValueOnce(mockEtagResponse([{ id: 1, title: 'Task 1' }], 'W/"tasks-summary-v1-7-abc"'));
      mockFetch.mockResolvedValueOnce(mockEtagResponse([{ id: 1, title: 'Task 1' }], 'W/"tasks-summary-v1-7-abc"'));

      const first = await fetchTasks({ status: 'open' });
      expect(first.etag).toBe('W/"tasks-summary-v1-7-abc"');
      expect(first.notModified).toBe(false);

      await fetchTasks({ status: 'open' });

      const [, options] = mockFetch.mock.calls[1];
      expect(options.headers['if-none-match']).toBe('W/"tasks-summary-v1-7-abc"');
    });

    it('reports a 304 as not modified and ships no rows', async () => {
      mockFetch.mockResolvedValueOnce(mockEtagResponse([{ id: 1, title: 'Task 1' }], 'W/"tasks-summary-v1-7-abc"'));
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 304,
        headers: { get: () => null },
        json: vi.fn().mockRejectedValue(new Error('no body on 304'))
      });

      await fetchTasks({ status: 'ready' });
      const result = await fetchTasks({ status: 'ready' });

      expect(result.notModified).toBe(true);
      expect(result.tasks).toEqual([]);
      expect(result.etag).toBe('W/"tasks-summary-v1-7-abc"');
    });

    it('does not send a validator for a different filter set', async () => {
      mockFetch.mockResolvedValueOnce(mockEtagResponse([], 'W/"tasks-summary-v1-7-def"'));
      mockFetch.mockResolvedValueOnce(mockEtagResponse([], 'W/"tasks-summary-v1-7-def"'));

      await fetchTasks({ status: 'open' });
      await fetchTasks({ status: 'doing' });

      const [, options] = mockFetch.mock.calls[1];
      expect(options.headers['if-none-match']).toBeUndefined();
    });

    it('throws error on failed request', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        json: vi.fn().mockResolvedValue({ error: { message: 'Not found' } })
      });

      await expect(fetchTasks({})).rejects.toThrow('Not found');
    });
  });

  describe('createTask', () => {
    it('creates task with payload', async () => {
      const task = { id: 1, title: 'New Task' };
      mockFetch.mockResolvedValueOnce(mockResponse(task));

      const result = await createTask({ title: 'New Task' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }),
          body: JSON.stringify({ title: 'New Task' })
        })
      );
      expect(result).toEqual(task);
    });

    it('sends full payload', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}));

      await createTask({
        title: 'Task',
        description: 'Description',
        priority: 'high',
        dueAt: '2024-01-15',
        assignee: 'John',
        tags: ['tag1'],
        blocked: true
      });

      const [, options] = mockFetch.mock.calls[0];
      expect(JSON.parse(options.body)).toMatchObject({
        title: 'Task',
        description: 'Description',
        priority: 'high',
        dueAt: '2024-01-15',
        assignee: 'John',
        tags: ['tag1'],
        blocked: true
      });
    });
  });

  describe('updateTask', () => {
    it('updates task with patch', async () => {
      const task = { id: 1, title: 'Updated' };
      mockFetch.mockResolvedValueOnce(mockResponse(task));

      const result = await updateTask(1, { title: 'Updated', status: 'done', dependsOnIds: ['dep-1'] });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/1',
        expect.objectContaining({
          method: 'PATCH',
          headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }),
          body: JSON.stringify({ title: 'Updated', status: 'done', dependsOnIds: ['dep-1'] })
        })
      );
      expect(result).toEqual(task);
    });

    it('sends the current Clerk bearer on mutations', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ id: 1 }));

      await updateTask(1, { status: 'done' });

      const [, options] = mockFetch.mock.calls[0];
      expect(options.headers.authorization).toBe('Bearer test-clerk-token');
    });
  });

  describe('fetchTask', () => {
    it('fetches single task by id', async () => {
      const task = { id: 1, title: 'Task' };
      mockFetch.mockResolvedValueOnce(mockResponse(task));

      const result = await fetchTask(1);

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/1',
        expect.any(Object)
      );
      expect(result).toEqual(task);
    });

    it('handles string id', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}));

      await fetchTask('abc-123');

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/abc-123',
        expect.any(Object)
      );
    });
  });

  describe('archiveTask', () => {
    it('sends DELETE request', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(null));

      const result = await archiveTask(1);

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/1',
        expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }) })
      );
      expect(result).toBeNull();
    });
  });

  describe('Clerk authentication', () => {
    it('loads the current actor with a fresh bearer', async () => {
      const actor = { actor: 'Tom', displayName: 'Tom' };
      mockFetch.mockResolvedValueOnce(mockResponse(actor));
      await expect(fetchAuthSession()).resolves.toEqual(actor);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/auth/session',
        expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }) })
      );
    });
  });

  describe('task approvals', () => {
    it('posts a structured type with a Clerk bearer and no owner', async () => {
      const approval = { id: 'approval-1', type: 'spec', owner: 'Tom', state: 'approved' };
      mockFetch.mockResolvedValueOnce(mockResponse(approval));

      const result = await createTaskApproval('task-1', { type: 'spec' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/task-1/approvals',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }),
          body: JSON.stringify({ type: 'spec' })
        })
      );
      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).not.toHaveProperty('owner');
      expect(result).toEqual(approval);
    });

    it('deletes a structured approval with a Clerk bearer', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(null));

      await expect(deleteTaskApproval('task-1', 'qa')).resolves.toBeNull();

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/task-1/approvals/qa',
        expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }) })
      );
    });
  });

  describe('createTaskComment', () => {
    it('posts comment to task', async () => {
      const comment = { id: 1, author: 'John', text: 'Comment' };
      mockFetch.mockResolvedValueOnce(mockResponse(comment));

      const result = await createTaskComment(1, { author: 'John', text: 'Comment' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4001/api/v1/tasks/1/comments',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ authorization: 'Bearer test-clerk-token' }),
          body: JSON.stringify({ author: 'John', text: 'Comment' })
        })
      );
      expect(result).toEqual(comment);
    });
  });
});
