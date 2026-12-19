package top.wildcreator.tupor;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.util.Log;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * 今日小组件（Task 26c / spec §3 R-P3-1：**原生侧只读**那份快照文件）。
 *
 * 裁决的形状（R-P3-1）：小组件是原生进程，读不到 WebView 的 IndexedDB，于是 JS 在每轮同步末尾
 * 把投影写成 `files/widget-snapshot.json`，这边**只读、只画**，三条"不许"各有名字：
 * 1. **不许重算"今天"**：不碰 `Calendar` / 日界线 / 按 `due_at` 自己筛，也不按设备时区排任何东西。
 *    "今天"的口径只有一份，住在 `packages/core`（日界按**账号时区**算，`widget.ts` 文件头那条纪律）。
 *    本机实测过模拟器的设备时区是 `GMT`（25c 报告 §8.3），在这里现算一次的直接后果：
 *    用户在小组件上看见"昨天逾期那几条凭空不见"，而它下面那个应用界面明明还挂着它们。
 *    这一条由 `npm run smoke:widget` 的时区注入格抓（账号时区调成 `Asia/Shanghai` 再对账条数与 id 集合）。
 * 2. **不许读第二条路径**：只读 `new File(context.getFilesDir(), SNAPSHOT_FILE)`。
 *    `Directory.Data` 的线上值在 Android 实测落 `context.getFilesDir()`
 *    （`LegacyFilesystemImplementation.kt:54`，R-P3-Y-4）—— JS 写的与这里读的是同一个目录。
 *    `getExternalFilesDir` / `Directory.External*` 是另一条路径，模拟器上看着能用，真机权限面不同，
 *    而"小组件进程读不读得到"属于到用户设备上才炸那一类。
 * 3. **不许再写一个条数上限**：渲染多少行由那份文件里的 `today` 决定。`WIDGET_TODAY_LIMIT`
 *    只管写出侧截不截（core 的事）；这里数一遍再截一遍就是第二个数（R-P3-Y-5）。
 *
 * 三种降级都不许崩（Task 26 Step 3）：文件不存在 / JSON 不合法 / `today` 是空数组 ⇒ 显示
 * "打开 Tupor 同步一次"（空数组多说一句"今天没有到期"，但**不许**显示上一份缓存或假装同步过）。
 *
 * 取证日志（`TuporWidget`）是 `smoke:widget` 的读法（R-P3-1 验收格）：断的是**内容**
 * （条数与逐行 id）而不是体积 —— 台账 §十二 那条"只量字节数把自己夸大成跨进程实证"的教训。
 * 三件必打：读到的字节数、`today` 条数、第一行的 id；另外每行点击的 `tupor://task/<id>`
 * URI 也打第一行那一条（逐字符对账用）。
 */
public class TodayWidgetProvider extends AppWidgetProvider {

    static final String TAG = "TuporWidget";

    /**
     * 跨语言契约：与 `packages/core/src/widget.ts` 的 `WIDGET_SNAPSHOT_FILE` 同一枚字面量。
     * 两边任何一处自己再拼一次，改了另一边不会红，而症状是"同步明明好好的，小组件说'打开 Tupor 同步一次'"。
     * 钉子：`apps/web/test/widget-provider-literals.test.ts`（源码级逐字符比对 core 导出的那一枚）。
     */
    static final String SNAPSHOT_FILE = "widget-snapshot.json";

    /** 与 `apps/web/src/lib/native-login.ts` 的 `TASK_PREFIX` 同一枚（解析按 `#` 手工拆，不用 URL 引擎）。 */
    static final String TASK_PREFIX = "tupor://task/";

    /**
     * 自有刷新动作。**为什么存在**（26c 本机实测，报告"任务书订正"有原文）：`am broadcast` 那条
     * `APPWIDGET_UPDATE` 是系统受保护广播，API 34 无头模拟器上 shell（uid 2000）发不出去
     * （`SecurityException: not allowed to send broadcast … from unknown caller`），而 `cmd appwidget`
     * 在这台机器上回"没有 shell 命令实现" —— 计划 Step 4 那条命令在这台设备上根本触发不了 provider。
     * 验收判据（小组件进程真读到那份文件、日志条数==文件条数）一字没松：这条动作走的是
     * **同一个 `onUpdate` 实现**（同一颗 `getFilesDir` 读、同一颗解析、同一份日志）。
     * 安全性：它只做"重画我自己那份快照"——无输入、无越权，外部应用本就经小组件宿主能触发同一件事。
     */
    static final String REFRESH_ACTION = "top.wildcreator.tupor.action.REFRESH_WIDGET";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent != null && REFRESH_ACTION.equals(intent.getAction())) {
            // 与系统投递 APPWIDGET_UPDATE 时走的是同一颗 onUpdate（没有第二份渲染/日志实现）。
            onUpdate(context, AppWidgetManager.getInstance(context), new int[0]);
            return;
        }
        super.onReceive(context, intent);
    }

    private static final String FALLBACK_TEXT = "打开 Tupor 同步一次";
    private static final String EMPTY_TEXT = "今天没有到期 · 打开 Tupor 同步一次";
    private static final String HEADER_TEXT = "Tupor · 今日";
    private static final String TRUNCATED_TEXT = "……今天还有没列出的，打开 Tupor 查看";

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        RemoteViews views;
        try {
            views = render(context);
        } catch (Exception e) {
            // 降级不许崩：这里兜住任何没点名到的坏形状（含 RemoteViews 内部异常）。
            // 进程活着由 `smoke:widget` 的格④用 `dumpsys activity` + crash buffer 判，不靠"没看到异常"。
            views = freshRoot(context);
            views.setTextViewText(R.id.widget_status, FALLBACK_TEXT);
            Log.i(TAG, "fallback=error today=0");
        }
        if (widgetIds == null || widgetIds.length == 0) {
            // 常设工具的广播（显式组件、没有已绑定实例）也走到这里：按组件更新，没实例就是空操作，
            // 取证日志已经打了 —— 这一格读的是日志，不是桌面像素。
            manager.updateAppWidget(new ComponentName(context, TodayWidgetProvider.class), views);
        } else {
            for (int widgetId : widgetIds) {
                manager.updateAppWidget(widgetId, views);
            }
        }
    }

    private RemoteViews freshRoot(Context context) {
        return new RemoteViews(context.getPackageName(), R.layout.widget_today);
    }

    private RemoteViews render(Context context) {
        RemoteViews root = freshRoot(context);
        File file = new File(context.getFilesDir(), SNAPSHOT_FILE);
        byte[] raw = readOrNull(file);
        if (raw == null) {
            Log.i(TAG, "fallback=missing bytes=0 today=0");
            root.setTextViewText(R.id.widget_status, FALLBACK_TEXT);
            return root;
        }
        JSONObject snapshot;
        try {
            snapshot = new JSONObject(new String(raw, StandardCharsets.UTF_8));
        } catch (JSONException e) {
            Log.i(TAG, "fallback=bad_json bytes=" + String.valueOf(raw.length) + " today=0");
            root.setTextViewText(R.id.widget_status, FALLBACK_TEXT);
            return root;
        }
        JSONArray today = snapshot.optJSONArray("today");
        if (today == null) {
            // `today` 缺位 = 契约外的文件，与坏 JSON 同一句降级（不许拿"半个快照"当"今天没有"画）。
            Log.i(TAG, "fallback=bad_json bytes=" + String.valueOf(raw.length) + " today=0");
            root.setTextViewText(R.id.widget_status, FALLBACK_TEXT);
            return root;
        }

        StringBuilder ids = new StringBuilder();
        String firstId = "";
        String firstUri = "";
        for (int i = 0; i < today.length(); i += 1) {
            JSONObject item = today.optJSONObject(i);
            // id 缺失的行照样画（条数由文件决定，纪律 3），只是那行没有点击目标。
            String id = item == null ? "" : item.optString("id", "");
            String title = item == null ? "" : item.optString("title", "");
            if (i == 0) {
                firstId = id;
                firstUri = TASK_PREFIX + id;
            }
            if (ids.length() > 0) ids.append(',');
            ids.append(id);

            RemoteViews row = new RemoteViews(context.getPackageName(), R.layout.widget_today_row);
            row.setTextViewText(R.id.widget_row_text, title);
            if (!id.isEmpty()) {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(TASK_PREFIX + id));
                // 钉到自己包：同一条 scheme 全机可达，不带 setPackage 就是把"谁能派发这条深链"交给系统 resolver。
                intent.setPackage(context.getPackageName());
                PendingIntent pending = PendingIntent.getActivity(
                        context, i, intent, PendingIntent.FLAG_IMMUTABLE);
                row.setOnClickPendingIntent(R.id.widget_row_text, pending);
            }
            root.addView(R.id.widget_rows, row);
        }

        if (today.length() == 0) {
            Log.i(TAG, "snapshot bytes=" + String.valueOf(raw.length)
                    + " today=0 ids= uri=none");
            root.setTextViewText(R.id.widget_status, EMPTY_TEXT);
        } else {
            Log.i(TAG, "snapshot bytes=" + String.valueOf(raw.length)
                    + " today=" + String.valueOf(today.length())
                    + " ids=" + ids.toString()
                    + " uri=" + firstUri);
            root.setTextViewText(R.id.widget_status, HEADER_TEXT);
        }
        if (snapshot.optBoolean("truncated", false)) {
            root.setTextViewText(R.id.widget_note, TRUNCATED_TEXT);
            root.setViewVisibility(R.id.widget_note, View.VISIBLE);
        }
        return root;
    }

    /** 读不出内容（不存在 / 是目录 / IOException）一律回 null，交给降级那一句；不抛。 */
    private static byte[] readOrNull(File file) {
        if (!file.isFile()) {
            return null;
        }
        InputStream in = null;
        try {
            in = new FileInputStream(file);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } catch (IOException e) {
            return null;
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {
                    // 读都读完了，关不掉没有后续形状可破坏。
                }
            }
        }
    }
}
