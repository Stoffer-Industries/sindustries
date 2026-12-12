/**
 * Unit coverage for the weekly-analytics query's schema qualification
 * (task `bd3fafe0`).
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `GET /api/v1/feature-task-analytics/weekly` returned HTTP 500 in production
 * from 2026-12-12T04:12:25Z: Postgres `42P01 relation "FeatureTaskAnalyticsEvent"
 * does not exist`. The raw query named the relation UNQUALIFIED, so Postgres
 * resolved it through the SESSION `search_path` ("$user", public) instead of
 * the schema Prisma uses.
 *
 * The route-level proof is a real-database integration test
 * (`feature-task-analytics.integration.test.ts`), because only a production-shaped
 * session can see this defect. This file pins the parts that are pure: the
 * resolver's authority (never a hard-coded schema) and the SQL the query
 * actually emits.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fetchWeeklyAnalyticsCounts } from '../src/lib/featureTaskAnalyticsQuery.ts';
import { qualifiedRelation, tasksSchemaName } from '../src/lib/schemaPreflight.ts';

const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;

afterEach(() => {
  if (ORIGINAL_DATABASE_URL === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
  }
});

describe('tasksSchemaName', () => {
  it('uses the schema the datasource URL names', () => {
    process.env.DATABASE_URL = 'postgresql://user:pw@host:5432/db?schema=tasks_api';
    expect(tasksSchemaName()).toBe('tasks_api');
  });

  it('falls back to public when the URL carries no schema parameter', () => {
    process.env.DATABASE_URL = 'postgresql://user:pw@host:5432/db';
    expect(tasksSchemaName()).toBe('public');
  });

  it('falls back to public when the URL is absent or unparseable', () => {
    delete process.env.DATABASE_URL;
    expect(tasksSchemaName()).toBe('public');

    process.env.DATABASE_URL = 'not a url';
    expect(tasksSchemaName()).toBe('public');
  });

  it('refuses a schema name that is not a plain SQL identifier', () => {
    process.env.DATABASE_URL = 'postgresql://user:pw@host:5432/db?schema=public%22%3B%20DROP%20TABLE%20t%3B--';
    expect(() => tasksSchemaName()).toThrow(/unsafe schema name/);
  });
});

describe('qualifiedRelation', () => {
  it('qualifies the relation with the resolved schema', () => {
    process.env.DATABASE_URL = 'postgresql://user:pw@host:5432/db?schema=tasks_api';
    expect(qualifiedRelation('FeatureTaskAnalyticsEvent').text).toBe(
      '"tasks_api"."FeatureTaskAnalyticsEvent"'
    );
  });

  it('refuses a relation name that is not a plain SQL identifier', () => {
    expect(() => qualifiedRelation('FeatureTaskAnalyticsEvent"; DROP TABLE t; --')).toThrow(
      /unsafe relation name/
    );
  });
});

describe('fetchWeeklyAnalyticsCounts', () => {
  it('emits the schema-qualified relation, never the unqualified one', async () => {
    process.env.DATABASE_URL = 'postgresql://user:pw@host:5432/db?schema=tasks_api';

    const captured: Array<{ text: string }> = [];
    const fakeClient = {
      $queryRaw: (sql: { text: string }) => {
        captured.push(sql);
        return Promise.resolve([]);
      }
    };

    await fetchWeeklyAnalyticsCounts(fakeClient as never, [
      { start: new Date('2026-01-05T00:00:00.000Z'), end: new Date('2026-01-12T00:00:00.000Z') }
    ]);

    expect(captured).toHaveLength(1);
    const text = captured[0].text;
    expect(text).toContain('"tasks_api"."FeatureTaskAnalyticsEvent"');
    // The defect's exact shape: an unqualified quoted relation.
    expect(text).not.toMatch(/JOIN\s+"FeatureTaskAnalyticsEvent"/);
  });
});
