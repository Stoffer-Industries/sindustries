import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: [
      // Integration tests require migrated Postgres and run under
      // vitest.integration.config.ts after CI applies migrations.
      'test/**/*integration.test.ts',
      'test/taskAttentionOwnersPositionMove.test.ts',
      'test/dedupeAttentionOwnersScript.test.ts'
    ],
    setupFiles: ['./test/setup.ts']
  }
});
