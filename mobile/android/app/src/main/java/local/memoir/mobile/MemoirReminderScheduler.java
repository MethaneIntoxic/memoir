package local.memoir.mobile;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import java.util.Calendar;

/**
 * The evening reminder, kept entirely on the device.
 *
 * One alarm is set for the next time the person picked. When it fires the reminder is shown and the next
 * day's alarm is set. The alarm is inexact (setAndAllowWhileIdle), so no exact-alarm permission is needed
 * and the reminder can arrive a few minutes late. Nothing here uses the network.
 */
final class MemoirReminderScheduler {
    static final String ACTION_OPEN = "local.memoir.mobile.OPEN_FROM_REMINDER";
    static final String EXTRA_TRIGGER_AT = "triggerAt";

    private static final String PREFS = "memoir_reminder";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_HOUR = "hour";
    private static final String KEY_MINUTE = "minute";
    static final String ALARM_ACTION = "local.memoir.mobile.REMINDER_ALARM";
    private static final String CHANNEL_ID = "memoir-reminder";
    private static final int ALARM_REQUEST_CODE = 4101;
    private static final int OPEN_REQUEST_CODE = 4102;
    private static final int NOTIFICATION_ID = 4101;
    /** A reminder that arrives later than this (a phone that was off) is skipped instead of shown. */
    private static final long STALE_AFTER_MILLIS = 2L * 60L * 60L * 1000L;

    private MemoirReminderScheduler() {}

    static boolean isValidTime(int hour, int minute) {
        return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
    }

    static boolean notificationsAllowed(Context context) {
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    /** The first moment after {@code afterMillis} that falls on hour:minute in the device's local time. */
    static long nextTriggerMillis(int hour, int minute, long afterMillis) {
        Calendar next = Calendar.getInstance();
        next.setTimeInMillis(afterMillis);
        next.set(Calendar.HOUR_OF_DAY, hour);
        next.set(Calendar.MINUTE, minute);
        next.set(Calendar.SECOND, 0);
        next.set(Calendar.MILLISECOND, 0);
        if (next.getTimeInMillis() <= afterMillis) {
            next.add(Calendar.DAY_OF_MONTH, 1);
        }
        return next.getTimeInMillis();
    }

    static void enable(Context context, int hour, int minute) {
        prefs(context).edit()
            .putBoolean(KEY_ENABLED, true)
            .putInt(KEY_HOUR, hour)
            .putInt(KEY_MINUTE, minute)
            .apply();
        arm(context, System.currentTimeMillis());
    }

    static void disable(Context context) {
        prefs(context).edit().putBoolean(KEY_ENABLED, false).apply();
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms != null) {
            alarms.cancel(alarmIntent(context, 0L));
        }
        NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID);
    }

    /** Sets the alarm for the next reminder after {@code afterMillis}. Replaces any alarm already set. */
    static void arm(Context context, long afterMillis) {
        SharedPreferences prefs = prefs(context);
        if (!prefs.getBoolean(KEY_ENABLED, false)) {
            return;
        }
        int hour = prefs.getInt(KEY_HOUR, 21);
        int minute = prefs.getInt(KEY_MINUTE, 0);
        if (!isValidTime(hour, minute)) {
            return;
        }
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms == null) {
            return;
        }
        long triggerAt = nextTriggerMillis(hour, minute, afterMillis);
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, alarmIntent(context, triggerAt));
    }

    /** Called when the alarm fires: shows the reminder, then sets the next day's alarm. */
    static void onAlarm(Context context, long scheduledFor) {
        long now = System.currentTimeMillis();
        if (scheduledFor <= 0L || now - scheduledFor <= STALE_AFTER_MILLIS) {
            show(context);
        }
        arm(context, Math.max(now, scheduledFor + 1000L));
    }

    private static void show(Context context) {
        SharedPreferences prefs = prefs(context);
        if (!prefs.getBoolean(KEY_ENABLED, false) || !notificationsAllowed(context)) {
            return;
        }
        ensureChannel(context);

        Intent open = new Intent(context, MainActivity.class);
        open.setAction(ACTION_OPEN);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
            context,
            OPEN_REQUEST_CODE,
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_memoir)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(R.string.reminder_body))
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            // No defaults are set, so before Android 8 (no channels) it makes no sound either.
            .setPriority(NotificationCompat.PRIORITY_DEFAULT);
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, builder.build());
        } catch (SecurityException ignored) {
            // The permission was withdrawn between the check and now. Nothing to show.
        }
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }
        // Default importance so the reminder is also shown on the lock screen (silent notifications are often
        // hidden there), with no sound and no vibration so it stays quiet. A channel's importance cannot be
        // changed by the app after first install.
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.reminder_channel_name),
            NotificationManager.IMPORTANCE_DEFAULT
        );
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private static PendingIntent alarmIntent(Context context, long triggerAt) {
        Intent intent = new Intent(context, MemoirReminderReceiver.class);
        intent.setAction(ALARM_ACTION);
        intent.putExtra(EXTRA_TRIGGER_AT, triggerAt);
        return PendingIntent.getBroadcast(
            context,
            ALARM_REQUEST_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
