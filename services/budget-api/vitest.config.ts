import { defineConfig } from 'vitest/config';

// Vitest config for budget-api.
//
// We pin the test runner to Node (the service runs on Node 22) and register
// test/setup.ts as a global setupFiles entry. The setup file removes ambient
// Clerk credentials from process.env before any test file imports
// src/middleware/requireSession.ts, which builds a real Clerk client at
// module-load time whenever CLERK_SECRET_KEY is present.
//
// Without this, the unit suite's behaviour depended on whether the developer's
// shell happened to export a real Clerk secret: CI never sets the key, so CI
// and local runs exercised different code paths in requireSession.
//
// Task: 7e70591b-fef0-4694-a3f5-f4e62d74f8d1 (AC2 Clerk session path).
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.ts']
  }
});
