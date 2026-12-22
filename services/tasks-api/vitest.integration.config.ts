import { defineConfig } from 'vitest/config';

const defaultDevDatabaseUrl = 'postgresql://postgres:postgres@localhost:6432/sindustries_dev?schema=tasks_api';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'test/board-read-ordering.integration.test.ts',
      'test/db-integration.test.ts',
      'test/delivery-evidence-db.integration.test.ts',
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
    env: {
      DATABASE_URL: process.env.DATABASE_URL || defaultDevDatabaseUrl
    },
    execArgv: ['--expose-gc'],
    // Load the same setup.ts as the unit-test config so the
    // TASKS_API_APPROVAL_SERVICE_CREDENTIALS seeded for authedRequest()
    // (task 0719a8e3) is available to integration tests too.
    // setup.ts uses `??` for DATABASE_URL so the dev DB set above wins.
    setupFiles: ['./test/setup.ts']
  }
});
