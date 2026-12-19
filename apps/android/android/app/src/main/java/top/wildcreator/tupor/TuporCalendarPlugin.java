package top.wildcreator.tupor;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.CalendarContract;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.TimeZone;

/**
 * 系统日历桥（2026-12-16，CalDAV / Nextcloud 那一条链路）。
 *
 * **这一格只做一件事：把 Tupor 的日程读写到 `CalendarContract`。** 它不认 CalDAV、不认 Nextcloud、
 * 不碰网络、不存任何账号密码 —— 那些全是 DAVx⁵ 的活。用户在 DAVx⁵ 里登录 Nextcloud 之后，
 * 系统日历里就有了那个账户的日历；本插件只是「另一个往系统日历里写行的 App」。
 *
 * 为什么这个分工是对的（三条，每条都指向一个真实代价）：
 *
 * 1. **不自己写 CalDAV 客户端**：那意味着 PROPFIND 发现、ETag/If-Match 乐观锁、iCalendar 的
 *    RRULE/EXDATE/VTIMEZONE 解析、OAuth 或 App Password 的保管 —— 每一项都是一个独立的失败面，
 *    而 DAVx⁵ 已经把它们做了十年。Tupor 再写一份，唯一的产出是"两个客户端对同一场会的理解不一致"。
 * 2. **不存 Nextcloud 密码**：`TuporSecureStore` 现在只存 Tupor 自己的会话令牌。把第三方密码塞进去，
 *    等于让 Tupor 的凭据库多承担一个它没有测试覆盖的攻击面。
 * 3. **提醒交给系统**：写 `CalendarContract.Reminders` 之后，到点是**系统日历 App** 在响，
 *    不是 Tupor。这正好补上 `apps/android/README.md` 里记的那条边界 —— 应用被 ROM 杀掉之后，
 *    Tupor 自己的 `AlarmManager` 排的闹钟会跟着没，而系统日历是系统级应用，不会被同一个理由杀掉。
 *
 * 三条"不许"：
 * - **不许写只读日历**：`Calendars.CALENDAR_ACCESS_LEVEL` 低于 `CAL_ACCESS_CONTRIBUTOR` 的一律跳过，
 *   否则 `insert` 抛 `IllegalArgumentException`，而现场读起来像"同步坏了"。
 * - **不许在 `Events` 上直接改 `_SYNC_ID` / `DIRTY`**：那两列是同步适配器的私有列，
 *   改它们等于伪造 DAVx⁵ 的同步状态（症状是"改了不推上去"或"推上去覆盖别人的"）。
 *   本插件只在 `Events` 上写业务列，把 `DIRTY` 置 1 交给系统自己处理。
 * - **不许读 `CalendarContract` 之外的东西**：没有 `READ_CONTACTS`、没有 `READ_EXTERNAL_STORAGE`。
 *
 * 权限：`READ_CALENDAR` + `WRITE_CALENDAR`（运行时权限，Android 6+）。缺任何一枚都中文拒绝并
 * 说清去哪开，绝不静默返回空数组 —— 空数组会被上层读成"用户没有日程"。
 */
@CapacitorPlugin(name = "TuporCalendar", permissions = {
    @com.getcapacitor.annotation.Permission(
        alias = "calendar",
        name = "android.permission.READ_CALENDAR",
        strings = { "读取日历以显示你的日程" }
    )
})
public class TuporCalendarPlugin extends Plugin {

    private static final String TAG = "TuporCalendar";

    /** 只读这两列就够判断"能不能写"：`CALENDAR_ACCESS_LEVEL` 与展示名。 */
    private static final String[] CAL_PROJECTION = {
        CalendarContract.Calendars._ID,
        CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
        CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
        CalendarContract.Calendars.ACCOUNT_NAME,
    };

    private ContentResolver resolver() {
        return getContext().getContentResolver();
    }

    private static String fail(Context ctx, String what) {
        return "没有日历权限，无法" + what + "：请在系统设置 → 应用 → Tupor → 权限里打开「日历」，然后回来重试。";
    }

    /**
     * 列出系统里**可写**的日历。JS 侧用它让用户选"日程写到哪个日历"。
     *
     * 返回的每一项都带 `writable`，**只读日历也返回**（用户需要看见"我有这个日历，但它是订阅的"），
     * 由界面决定要不要把它列进下拉。全不返回会让"我的 Nextcloud 日历去哪了"变成一个无从排查的问题。
     */
    @PluginMethod
    public void listCalendars(PluginCall call) {
        if (!hasRequiredPermissions()) {
            call.reject(fail(getContext(), "列出日历"));
            return;
        }
        JSArray out = new JSArray();
        try (Cursor c = resolver().query(
            CalendarContract.Calendars.CONTENT_URI, CAL_PROJECTION, null, null,
            CalendarContract.Calendars.CALENDAR_DISPLAY_NAME + " ASC")) {
            while (c != null && c.moveToNext()) {
                int level = c.getInt(2);
                JSObject o = new JSObject();
                o.put("id", String.valueOf(c.getLong(0)));
                o.put("name", c.getString(1) == null ? "" : c.getString(1));
                o.put("account", c.getString(3) == null ? "" : c.getString(3));
                // CAL_ACCESS_CONTRIBUTOR = 500 是"能改事件"的最低档；OWNER/FULL 更高。
                o.put("writable", level >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR);
                out.put(o);
            }
        } catch (SecurityException e) {
            call.reject(fail(getContext(), "列出日历"));
            return;
        }
        JSObject ret = new JSObject();
        ret.put("calendars", out);
        call.resolve(ret);
    }

    /**
     * 把一条日程写进系统日历，并挂上提醒。
     *
     * `remindMinutes` 为 null 就不写 `Reminders` 那一行（= 不提醒）。非 null 时写
     * `METHOD_ALERT` + 负值语义：`CalendarContract.Reminders.MINUTES` 是**提前量**，
     * 0 = 开始时提醒，正数 = 提前 N 分钟 —— 与 Tupor 的 `remind_minutes` 同义，
     * 不需要像 `VALARM` 的 `TRIGGER:-PT15M` 那样翻一次符号。
     *
     * 返回落库后的 `eventId`，JS 侧要拿它做后续更新与删除。**更新走 `updateEvent` 而不是再 insert**：
     * 再 insert 一次就是同一场会在用户日历里出现两遍。
     */
    @PluginMethod
    public void insertEvent(PluginCall call) {
        if (!hasRequiredPermissions()) {
            call.reject(fail(getContext(), "写入日程"));
            return;
        }
        String calendarId = call.getString("calendarId");
        String title = call.getString("title", "");
        Long start = call.getLong("startAt");
        Long end = call.getLong("endAt");
        Boolean allDay = call.getBoolean("allDay", Boolean.FALSE);
        String location = call.getString("location", "");
        String description = call.getString("note", "");
        Integer remind = call.getInt("remindMinutes");
        String timezone = call.getString("timezone", TimeZone.getDefault().getID());

        if (calendarId == null || calendarId.isEmpty()) {
            call.reject("没有指定日历：先在设置里选一个可写的日历");
            return;
        }
        if (title == null || title.isEmpty()) {
            call.reject("日程标题不能为空");
            return;
        }
        if (start == null || start <= 0) {
            call.reject("日程必须有开始时间");
            return;
        }
        // 结束时间缺省 = 开始后 1 小时；全天日程的终点由 JS 侧算成"次日 00:00"再传进来
        // （iCalendar 的半开区间口径，与 `packages/core/src/events.ts` 的 `dayKeysOfEvent` 同源）。
        long endAt = end == null || end <= start ? start + 3600_000L : end;

        ContentValues v = new ContentValues();
        v.put(CalendarContract.Events.CALENDAR_ID, Long.parseLong(calendarId));
        v.put(CalendarContract.Events.TITLE, title);
        v.put(CalendarContract.Events.DESCRIPTION, description == null ? "" : description);
        v.put(CalendarContract.Events.EVENT_LOCATION, location == null ? "" : location);
        v.put(CalendarContract.Events.DTSTART, start);
        v.put(CalendarContract.Events.DTEND, endAt);
        v.put(CalendarContract.Events.ALL_DAY, Boolean.TRUE.equals(allDay) ? 1 : 0);
        v.put(CalendarContract.Events.EVENT_TIMEZONE, timezone);
        // 明确"这不是从 CalDAV 同步下来的行"：`_SYNC_ID` 留空，DAVx⁵ 会把它当成新事件推上去。
        // 这里**不写** `DIRTY` —— 那是同步适配器的私有列，写它等于伪造同步状态（见文件头第三条）。
        try {
            Uri uri = resolver().insert(CalendarContract.Events.CONTENT_URI, v);
            if (uri == null) {
                call.reject("系统日历拒绝了这次写入（可能是这个日历只读）");
                return;
            }
            long eventId = ContentUris.parseId(uri);
            if (remind != null) {
                writeReminder(eventId, remind);
            }
            JSObject ret = new JSObject();
            ret.put("eventId", String.valueOf(eventId));
            call.resolve(ret);
        } catch (SecurityException e) {
            call.reject(fail(getContext(), "写入日程"));
        } catch (IllegalArgumentException e) {
            // 只读日历 / 参数越界都走这一支。原始英文留在 logcat，中文给用户。
            Log.w(TAG, "insertEvent 被系统拒绝", e);
            call.reject("这个日历不接受写入（可能是订阅的只读日历），换一个日历试试");
        }
    }

    /** 改一条已经写进系统日历的日程。`eventId` 是 `insertEvent` 返回的那一个。 */
    @PluginMethod
    public void updateEvent(PluginCall call) {
        if (!hasRequiredPermissions()) {
            call.reject(fail(getContext(), "修改日程"));
            return;
        }
        String eventId = call.getString("eventId");
        if (eventId == null || eventId.isEmpty()) {
            call.reject("缺少 eventId：这条日程还没写进系统日历");
            return;
        }
        ContentValues v = new ContentValues();
        String title = call.getString("title");
        Long start = call.getLong("startAt");
        Long end = call.getLong("endAt");
        Boolean allDay = call.getBoolean("allDay", Boolean.FALSE);
        String location = call.getString("location");
        String description = call.getString("note");
        Integer remind = call.getInt("remindMinutes");

        if (title != null) v.put(CalendarContract.Events.TITLE, title);
        if (start != null) v.put(CalendarContract.Events.DTSTART, start);
        if (end != null) v.put(CalendarContract.Events.DTEND, end);
        if (allDay != null) v.put(CalendarContract.Events.ALL_DAY, allDay ? 1 : 0);
        if (location != null) v.put(CalendarContract.Events.EVENT_LOCATION, location);
        if (description != null) v.put(CalendarContract.Events.DESCRIPTION, description);
        // 空 `ContentValues` 时 update 返回 0，那不是错；但真没东西可改时直说更好。
        if (v.size() == 0 && remind == null) {
            call.reject("没有要修改的字段");
            return;
        }
        try {
            Uri target = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, Long.parseLong(eventId));
            if (v.size() > 0) resolver().update(target, v, null, null);
            if (remind != null) {
                // 先删旧提醒再写新的：`Reminders` 没有唯一约束，直接 insert 会让同一条日程响两遍。
                resolver().delete(
                    CalendarContract.Reminders.CONTENT_URI,
                    CalendarContract.Reminders.EVENT_ID + " = ?",
                    new String[] { eventId });
                writeReminder(Long.parseLong(eventId), remind);
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (SecurityException e) {
            call.reject(fail(getContext(), "修改日程"));
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "updateEvent 被系统拒绝", e);
            call.reject("这条日程已经不在系统日历里了（可能被别的应用删掉），刷新一下再看");
        }
    }

    /** 删一条日程（连同它的提醒，`Reminders` 靠 `ON DELETE CASCADE` 走，这里显式删一次更稳）。 */
    @PluginMethod
    public void deleteEvent(PluginCall call) {
        if (!hasRequiredPermissions()) {
            call.reject(fail(getContext(), "删除日程"));
            return;
        }
        String eventId = call.getString("eventId");
        if (eventId == null || eventId.isEmpty()) {
            call.reject("缺少 eventId");
            return;
        }
        try {
            long id = Long.parseLong(eventId);
            resolver().delete(
                CalendarContract.Reminders.CONTENT_URI,
                CalendarContract.Reminders.EVENT_ID + " = ?",
                new String[] { eventId });
            resolver().delete(
                ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id), null, null);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (SecurityException e) {
            call.reject(fail(getContext(), "删除日程"));
        }
    }

    /**
     * 从系统日历读回某个时间窗内的日程 —— 这是"Nextcloud 上的日程出现在 Tupor 里"的唯一入口。
     *
     * DAVx⁵ 把 Nextcloud 的 CalDAV 同步进 `CalendarContract`，本方法再把它们读出来。
     * 时间窗是**半开区间** `[startAt, endAt)`，且按 `DTSTART` 过滤：
     * 跨天日程只要开始时间落在窗内就会被读到，由 JS 侧的 `dayKeysOfEvent` 展开到每一天。
     *
     * `selection` 里那句 `DELETED = 0` 是必须的：系统日历把删掉的行程标记成 `deleted=1` 而不是物理删除，
     * 少这一句，用户删过的日程会一直出现在 Tupor 里。
     */
    @PluginMethod
    public void listEvents(PluginCall call) {
        if (!hasRequiredPermissions()) {
            call.reject(fail(getContext(), "读取日程"));
            return;
        }
        Long from = call.getLong("from");
        Long to = call.getLong("to");
        if (from == null || to == null || to <= from) {
            call.reject("时间窗不合法：from 必须早于 to");
            return;
        }
        String[] projection = {
            CalendarContract.Events._ID,
            CalendarContract.Events.TITLE,
            CalendarContract.Events.DESCRIPTION,
            CalendarContract.Events.EVENT_LOCATION,
            CalendarContract.Events.DTSTART,
            CalendarContract.Events.DTEND,
            CalendarContract.Events.ALL_DAY,
            CalendarContract.Events.EVENT_TIMEZONE,
            CalendarContract.Events.CALENDAR_ID,
            CalendarContract.Events.CALENDAR_DISPLAY_NAME,
            CalendarContract.Events.UID_2445,
        };
        String selection = CalendarContract.Events.DELETED + " = 0 AND "
            + CalendarContract.Events.DTSTART + " >= ? AND " + CalendarContract.Events.DTSTART + " < ?";
        String[] args = { String.valueOf(from), String.valueOf(to) };
        JSArray out = new JSArray();
        try (Cursor c = resolver().query(
            CalendarContract.Events.CONTENT_URI, projection, selection, args,
            CalendarContract.Events.DTSTART + " ASC")) {
            while (c != null && c.moveToNext()) {
                JSObject o = new JSObject();
                o.put("eventId", String.valueOf(c.getLong(0)));
                o.put("title", c.isNull(1) ? "" : c.getString(1));
                o.put("note", c.isNull(2) ? "" : c.getString(2));
                o.put("location", c.isNull(3) ? "" : c.getString(3));
                o.put("startAt", c.getLong(4));
                o.put("endAt", c.isNull(5) ? null : c.getLong(5));
                o.put("allDay", c.getInt(6) == 1);
                o.put("timezone", c.isNull(7) ? "" : c.getString(7));
                o.put("calendarId", String.valueOf(c.getLong(8)));
                o.put("calendarName", c.isNull(9) ? "" : c.getString(9));
                // `UID_2445` 是 iCalendar 的 UID（Android 4.0+ 的列）。DAVx⁵ 写的就是它。
                // 空值时退回本行 id —— 让上层永远拿得到一个稳定的身份串，而不是 null 分支满天飞。
                String uid = c.isNull(10) ? "" : c.getString(10);
                o.put("uid", uid.isEmpty() ? ("android-" + c.getLong(0)) : uid);
                out.put(o);
            }
        } catch (SecurityException e) {
            call.reject(fail(getContext(), "读取日程"));
            return;
        }
        JSObject ret = new JSObject();
        ret.put("events", out);
        call.resolve(ret);
    }

    /**
     * 写提醒。抽成私有方法只为一件事：`insert` 与 `update` 两条路必须写**同一种**提醒，
     * 两处各写一遍迟早出现"新建的会响、改过的不会响"。
     */
    private void writeReminder(long eventId, int minutes) {
        ContentValues r = new ContentValues();
        r.put(CalendarContract.Reminders.EVENT_ID, eventId);
        r.put(CalendarContract.Reminders.MINUTES, minutes);
        r.put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT);
        resolver().insert(CalendarContract.Reminders.CONTENT_URI, r);
    }
}
