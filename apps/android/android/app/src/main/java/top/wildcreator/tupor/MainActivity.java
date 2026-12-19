package top.wildcreator.tupor;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 必须在 super.onCreate 之前注册：BridgeActivity.onCreate 里会调 load()，
        // 而 load() 用 bridgeBuilder.create() 一次性把插件表定下来，晚了就进不去。
        registerPlugin(TuporSecureStorePlugin.class);
        registerPlugin(TuporDeepLinkPlugin.class);
        // 系统日历桥（2026-12-16）：CalDAV / Nextcloud 那一条链路只走 `CalendarContract`，
        // Nextcloud 的登录与传输归 DAVx⁵ —— 本应用不写 CalDAV、不存第三方密码。
        registerPlugin(TuporCalendarPlugin.class);
        // UnifiedPush 的 JS 桥（2026-12-16 补注册）。
        //
        // **这一行此前是缺的**：`TuporPushPlugin.java`、`TuporPushService.java`、清单里的 `<service>`、
        // `build.gradle` 的 connector 依赖全都写了，唯独插件没注册。后果是
        // `apps/web/src/lib/unified-push.ts` 的 `hasTuporPush()` 永假（它读 `Capacitor.Plugins.TuporPush`），
        // 于是 `bindUnifiedPush()` 静默 `return null`、`UnifiedPush.register()` 一次都没调过、
        // `TuporPushService.onNewEndpoint` 永远拿不到 endpoint —— 整条后台推送链是死的，
        // 而界面上、文档里都写着它在跑。判据是 `npm run smoke:android` 的 `secure-store` 那一格
        // 报的"桥里有几枚插件"（此前 8 枚，补上这一行之后应当是 9 枚）。
        registerPlugin(TuporPushPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
