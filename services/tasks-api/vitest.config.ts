import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: [
      'test/board-read-ordering.integration.test.ts',
      'test/db-integration.test.ts',
      'test/statusTransition.integration.test.ts',
      'test/taskAttentionOwnersPositionMove.test.ts',
      'test/dedupeAttentionOwnersScript.test.ts',
      'test/featureTaskAnalyticsBudget.integration.test.ts',
      'test/feature-task-analytics.integration.test.ts',
      'test/schemaPreflight.integration.test.ts',
      'test/startupPreflight.integration.test.ts',
      'test/task-list-revision.integration.test.ts',
      'test/task-projection-revision.integration.test.ts',
      'test/taskSearch.integration.test.ts',
      'test/qaAgentOverride.integration.test.ts',
      'test/triggerSearchPath.integration.test.ts',
      'test/workflow-projection.integration.test.ts'
    ],
    setupFiles: ['./test/setup.ts']
  }
});
