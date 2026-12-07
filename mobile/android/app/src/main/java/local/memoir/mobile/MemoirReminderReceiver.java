package local.memoir.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Receives the daily alarm and the system events after which the alarm has to be set again (restart,
 * app update, a changed clock or time zone). Not exported: only the system and the app can reach it.
 */
public class MemoirReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) {
            return;
        }
        String action = intent.getAction();
        if (action == null) {
            return;
        }
        switch (action) {
            case MemoirReminderScheduler.ALARM_ACTION:
                MemoirReminderScheduler.onAlarm(context, intent.getLongExtra(MemoirReminderScheduler.EXTRA_TRIGGER_AT, 0L));
                break;
            case Intent.ACTION_BOOT_COMPLETED:
            case Intent.ACTION_MY_PACKAGE_REPLACED:
            case Intent.ACTION_TIME_CHANGED:
            case Intent.ACTION_TIMEZONE_CHANGED:
                MemoirReminderScheduler.arm(context, System.currentTimeMillis());
                break;
            default:
                break;
        }
    }
}
