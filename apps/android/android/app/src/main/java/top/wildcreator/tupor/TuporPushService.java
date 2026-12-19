package top.wildcreator.tupor;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import org.json.JSONObject;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.PushService;
import org.unifiedpush.android.connector.data.PushEndpoint;
import org.unifiedpush.android.connector.data.PushMessage;

import java.nio.charset.StandardCharsets;

/**
 * UnifiedPush 的接收端（2026-11-08，FluffyChat 同款）。
 *
 * distributor（ntfy App）把消息 POST 到注册时拿到的 endpoint；这里把 JSON 拆成标题/正文/深链，
 * 直接发一条系统通知。App 没在前台也能收到 —— 这正是用户要的"后台推送"。
 *
 * endpoint 存在 SharedPreferences（`tupor_up`）：`TuporPushPlugin.endpoint()` 读给 JS，
 * JS 再按当前登录用户 POST 给服务器；服务器只按 user_id 投递，不共享频道。
 */
public class TuporPushService extends PushService {
    private static final String PREFS = "tupor_up";
    private static final String KEY_ENDPOINT = "endpoint";
    private static final String CHANNEL = "tupor_reminders";
    private static final String TAG = "TuporPush";

    private SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @Override
    public void onNewEndpoint(PushEndpoint endpoint, String instance) {
        prefs(this).edit().putString(KEY_ENDPOINT, endpoint.getUrl()).apply();
        Log.i(TAG, "UnifiedPush endpoint updated");
    }

    @Override
    public void onMessage(PushMessage message, String instance) {
        String raw = new String(message.getContent(), StandardCharsets.UTF_8);
        String title = "Tupor 提醒";
        String body = raw;
        String deep = "tupor://today";
        try {
            JSONObject o = new JSONObject(raw);
            title = o.optString("title", title);
            body = o.optString("body", raw);
            String url = o.optString("url", "");
            if (url.startsWith("/task/")) deep = "tupor://task/" + url.substring(6);
        } catch (Exception ignored) { /* 非 JSON 也照常显示正文 */ }
        show(title, body, deep);
    }

    private void show(String title, String body, String deep) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Tupor 提醒", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("到期提醒（UnifiedPush）");
            nm.createNotificationChannel(ch);
        }
        Intent intent = new Intent(this, MainActivity.class);
        intent.setData(Uri.parse(deep));
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            this, (int) (System.currentTimeMillis() & 0x7fffffff), intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_tupor)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setPriority(NotificationCompat.PRIORITY_HIGH);
        nm.notify((int) (System.currentTimeMillis() & 0x7fffffff), b.build());
    }

    @Override
    public void onRegistrationFailed(FailedReason reason, String instance) {
        Log.w(TAG, "UnifiedPush registration failed: " + reason);
    }

    @Override
    public void onUnregistered(String instance) {
        prefs(this).edit().remove(KEY_ENDPOINT).apply();
    }
}
