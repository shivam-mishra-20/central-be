import cron from 'node-cron';
import AppSetting from '../models/AppSetting';
import { forEachOrg, withoutTenantScope } from '../core/tenancy';
import { dailyAttendanceTick, runIsDue } from './attendance/dailyRun';
import { POLICY_SETTING_KEY, readStore } from './attendance/policy';

/**
 * Runs the daily teacher attendance job (attendance/dailyRun.ts): the 4:00 PM
 * fetch, its retries, and the 4:30 PM notifications.
 *
 * It wakes every minute and asks what is due, rather than at fixed times: the
 * times are settings, a retry follows a failure, and a server that was away at
 * 4:30 still has to catch up. Most minutes end at one small query, because no
 * organization has anything due.
 *
 * The existing attendance syncs (AttendanceCron) are untouched; this fetch is an
 * extra one.
 */
export class TeacherAttendanceCron {
  private static scheduled = false;
  private static running = false;

  public static init(): void {
    if (this.scheduled) return;
    cron.schedule('* * * * *', () => this.run(), { timezone: 'Asia/Kolkata' });
    this.scheduled = true;
    console.log(
      '[TeacherAttendanceCron] Daily fetch and notifications scheduled (times are in the attendance settings)',
    );
  }

  public static async run(now = new Date()): Promise<void> {
    // A fetch can outlast a minute; the next one waits for it.
    if (this.running) return;
    this.running = true;
    try {
      if (!(await this.somethingIsDue(now))) return;
      await forEachOrg('teacher-attendance', () => dailyAttendanceTick());
    } catch (error) {
      console.error(
        '[TeacherAttendanceCron] Failed:',
        error instanceof Error ? error.message : error,
      );
    } finally {
      this.running = false;
    }
  }

  /** Reads only each organization's attendance settings, to decide whether to go on. */
  private static async somethingIsDue(now: Date): Promise<boolean> {
    const rows = await withoutTenantScope(
      'teacher attendance: which organizations have a run due',
      () =>
        AppSetting.find({ key: POLICY_SETTING_KEY })
          .select('orgId value')
          .lean()
          .exec(),
    );
    return (
      rows as unknown as Array<{ orgId?: string | null; value: unknown }>
    ).some((row) => runIsDue(readStore(row.value), row.orgId, now));
  }
}

export default TeacherAttendanceCron;
