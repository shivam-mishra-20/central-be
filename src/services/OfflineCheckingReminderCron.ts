import cron from 'node-cron';
import { forEachOrg } from '../core/tenancy';
import { runCheckingReminders } from './offlineTests/reminders';

/**
 * Paper-checking reminders and overdue notices (services/offlineTests/reminders.ts),
 * every minute, once per organization.
 *
 * Every minute so a notice goes out within a minute of its time; a run is one
 * indexed read per organization ({ orgId, checking.status, checking.deadline }).
 * Safe on several instances at once: each notice is claimed atomically.
 */
export class OfflineCheckingReminderCron {
  private static initialized = false;
  private static running = false;
  private static readonly CRON = '* * * * *';

  public static init(): void {
    if (this.initialized) return;

    cron.schedule(
      this.CRON,
      async () => {
        // A slow run is not overlapped by the next one on this instance.
        if (this.running) return;
        this.running = true;
        try {
          await forEachOrg('offline-checking-reminders', async () => {
            const run = await runCheckingReminders();
            if (run.sent.length) {
              console.log(
                `[OfflineCheckingReminderCron] Sent ${run.sent.length} checking notice(s)`,
              );
            }
          });
        } catch (error) {
          console.error(
            '[OfflineCheckingReminderCron] Run failed:',
            (error as Error).message,
          );
        } finally {
          this.running = false;
        }
      },
      { timezone: 'Asia/Kolkata' },
    );

    this.initialized = true;
    console.log(
      '[OfflineCheckingReminderCron] Checking reminders scheduled (every minute)',
    );
  }
}

export default OfflineCheckingReminderCron;
