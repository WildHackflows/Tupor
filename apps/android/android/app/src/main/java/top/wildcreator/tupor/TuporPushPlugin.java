package top.wildcreator.tupor;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.unifiedpush.android.connector.UnifiedPush;

import java.util.List;

/**
 * UnifiedPush 的 JS 桥（2026-11-08）。
 *
 * `register()` 自动发现系统里的 distributor：装了 ntfy 就优先选它，否则取列表里的第一个；
 * 选中后 `saveDistributor` + `register`，端点由 `TuporPushService.onNewEndpoint` 落到
 * SharedPreferences，`endpoint()` 读给 JS，JS 再 POST 给服务器（按当前用户）。
 */
@CapacitorPlugin(name = "TuporPush")
public class TuporPushPlugin extends Plugin {
    private static final String PREFS = "tupor_up";
    private static final String KEY_ENDPOINT = "endpoint";
    private static final String INSTANCE = "tupor";

    @PluginMethod
    public void register(PluginCall call) {
        Context ctx = getContext();
        List<String> distributors = UnifiedPush.getDistributors(ctx);
        if (distributors.isEmpty()) {
            call.reject("没有找到 UnifiedPush 分发器：请先安装 ntfy（或其它 UnifiedPush 分发器）");
            return;
        }
        String chosen = distributors.contains("io.heckel.ntfy") ? "io.heckel.ntfy" : distributors.get(0);
        UnifiedPush.saveDistributor(ctx, chosen);
        UnifiedPush.register(ctx, INSTANCE, "Tupor 提醒", null);
        call.resolve();
    }

    @PluginMethod
    public void endpoint(PluginCall call) {
        String ep = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_ENDPOINT, null);
        JSObject out = new JSObject();
        out.put("endpoint", ep);
        call.resolve(out);
    }

    @PluginMethod
    public void unregister(PluginCall call) {
        UnifiedPush.unregister(getContext(), INSTANCE);
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(KEY_ENDPOINT).apply();
        call.resolve();
    }
}
