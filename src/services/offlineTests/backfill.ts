/**
 * The plan for scripts/offline-tests-backfill.ts. Pure.
 *
 * Tests saved before `resultsDeclaredAt` existed have marks but no date for
 * when they were declared, so the admins' "Declared this week" would miss
 * them. The best record of that moment is when the test was last saved
 * (`updatedAt`), else when it was created. Nothing else is changed, and
 * nobody is notified.
 */

export interface LegacyTest {
  _id: unknown;
  orgId?: unknown;
  testName?: string;
  studentResults?: unknown[];
  resultsDeclaredAt?: Date | null;
  updatedAt?: Date | null;
  createdAt?: Date | null;
}

export interface DeclaredAtChange {
  _id: unknown;
  orgId?: unknown;
  testName: string;
  resultsDeclaredAt: Date;
}

export function planDeclaredAtBackfill(tests: LegacyTest[]): {
  changes: DeclaredAtChange[];
  alreadySet: number;
  noMarks: number;
  undated: number;
} {
  const changes: DeclaredAtChange[] = [];
  let alreadySet = 0;
  let noMarks = 0;
  let undated = 0;
  for (const test of tests) {
    if (
      !Array.isArray(test.studentResults) ||
      test.studentResults.length === 0
    ) {
      noMarks++;
      continue;
    }
    if (test.resultsDeclaredAt) {
      alreadySet++;
      continue;
    }
    const when = test.updatedAt ?? test.createdAt ?? null;
    const date = when ? new Date(when) : null;
    if (!date || Number.isNaN(date.getTime())) {
      undated++;
      continue;
    }
    changes.push({
      _id: test._id,
      orgId: test.orgId,
      testName: String(test.testName ?? ''),
      resultsDeclaredAt: date,
    });
  }
  return { changes, alreadySet, noMarks, undated };
}

/** The indexes the new list, counts, checking list and reminder job read. */
export const OFFLINE_TEST_INDEXES: Record<string, 1 | -1>[] = [
  { orgId: 1, testDate: -1, createdAt: -1 },
  { orgId: 1, resultsDeclaredAt: -1 },
  { orgId: 1, 'checking.teacherId': 1, 'checking.deadline': 1 },
  { orgId: 1, 'checking.status': 1, 'checking.deadline': 1 },
];
