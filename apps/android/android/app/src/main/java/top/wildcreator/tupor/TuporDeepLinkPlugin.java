package top.wildcreator.tupor;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 深链的入口（spec §4 / 计划 Task 24：{@code tupor://auth#access_token=…}）。
 *
 * 为什么不用 {@code @capacitor/app}：那个包给的是 {@code getLaunchUrl()} + {@code appOpenUrl}，
 * 形状正好，但引入它要多装一个 npm 包、多一条 workspace/锁的联动（本仓对"加依赖"是有代价的：
 * `validate-docker-artifacts` 与锁一致性那套）。本壳只需要三件事，一共不到一百行：
 * 拿到冷启动那一条 intent、拿到"应用已在运行时又来了新 intent"、把 https 地址交给系统浏览器。
 *
 * 三条口径：
 * 1. **launchUrl 只给一次**。JS 消费成功之后必须调 {@code clearLaunchUrl}：否则"登出 → 冷启动"
 *    会被那条躺在 intent 里的旧深链悄悄登回来（intent 会活过进程重启，这不是假想）。
 * 2. **只在 http/https 上开外部浏览器**。{@code tupor://} 回自己没意义，{@code file://}/{@code content://}
 *    是白送的任意文件读，其它 scheme 一律 reject。
 * 3. **原样交字符串，不在原生侧解析 fragment**。token 的形状、缺不缺、要不要落存储，全是 JS
 *    （{@code apps/web/src/lib/native-login.ts}）的事 —— 原生侧一旦开始"看懂"凭据，就有了第二份真相。
 */
@CapacitorPlugin(name = "TuporDeepLink")
public class TuporDeepLinkPlugin extends Plugin {

    /** null 表示"这一次启动不是被深链带起来的"；消费过之后也回到 null（见口径 1）。 */
    private String launchUrl;

    private static String extract(Intent intent) {
        if (intent == null) return null;
        Uri data = intent.getData();
        return data == null ? null : data.toString();
    }

    @Override
    public void load() {
        // 冷启动：intent 已经在 activity 上了。拿不到就当"不是深链带起来的"，不报错。
        launchUrl = extract(getActivity() == null ? null : getActivity().getIntent());
    }

    /** 应用已在运行时又收到一条（{@code launchMode="singleTask"} 才走这条路，manifest 里已经是）。 */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        String url = extract(intent);
        if (url == null) return;
        launchUrl = url;
        JSObject data = new JSObject();
        data.put("url", url);
        notifyListeners("openUrl", data, true);
    }

    @PluginMethod
    public void getLaunchUrl(PluginCall call) {
        // 只回 `launchUrl` 本身，**不**在这里回读 activity 的 intent：
        // 那条 intent 会活过 `clearLaunchUrl()`，回读就等于"清不掉"—— 实测正是因为这一句，
        // 冒烟那一格红过（清完再读，旧深链原样回来，"登出后冷启被旧链接登回来"从此成了真事）。
        // 冷启动那一条是在 `load()` 里就抓下来的，不依赖这里的回读。
        JSObject ret = new JSObject();
        if (launchUrl != null) ret.put("url", launchUrl);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearLaunchUrl(PluginCall call) {
        launchUrl = null;
        call.resolve();
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url 不能为空");
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(url);
        } catch (Exception e) {
            call.reject("这个地址读不出来：" + e.getClass().getSimpleName());
            return;
        }
        String scheme = uri.getScheme();
        if (scheme == null || !(scheme.equals("http") || scheme.equals("https"))) {
            // 口径 2：只放 http/https 出去。深链回自己、file/content 是任意文件读，都不该由这里发生。
            call.reject("只能用 http 或 https 打开外部浏览器");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            // Capacitor 的 Plugin 基类没有 startActivity（只有 startActivityForResult），
            // 所以走 Context 那一条 —— 上面已经加了 NEW_TASK，从非 Activity 的 Context 起也没问题。
            getContext().startActivity(intent);
        } catch (ActivityNotFoundException e) {
            call.reject("这台设备上没有能打开它的应用");
            return;
        }
        call.resolve();
    }

    /**
     * 应用内 WebView 登录（P3 鉴权整合）：开一扇自己的窗口走 SSO，**窗口内**拦下
     * `tupor://auth#…` 回跳并原样交回 JS。
     *
     * 与 {@link #openExternal} 同一道 scheme 门（只放 http/https）：这里传下去的是要在 WebView 里
     * 加载的地址，放行 `file://` 等于让登录窗口去读本机文件。
     *
     * 返回值就是 JS 侧 `openAuth` 的形状：成功 `{url}`、用户关窗 `{}`（JS 读成 `{url:null}`）。
     * 原生侧**不解析**回跳（口径 3）：编号比对与落 Keystore 只归 JS，多一份真相就是多一处会漂的地方。
     */
    @PluginMethod
    public void openAuth(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url 不能为空");
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(url);
        } catch (Exception e) {
            call.reject("这个地址读不出来：" + e.getClass().getSimpleName());
            return;
        }
        String scheme = uri.getScheme();
        if (scheme == null || !(scheme.equals("http") || scheme.equals("https"))) {
            call.reject("只能用 http 或 https 打开登录页");
            return;
        }
        Intent intent = new Intent(getContext(), AuthWebViewActivity.class);
        intent.putExtra(AuthWebViewActivity.EXTRA_START_URL, url);
        // 回调名必须与下面那个方法同名：Capacitor 在插件 load 时按注解把两者配对。
        startActivityForResult(call, intent, "authResult");
    }

    /**
     * {@link AuthWebViewActivity} 的收尾：**只有 RESULT_OK 且真的带回 URL** 才 resolve `{url}`。
     * 其余（关窗、返回键、系统回收）一律 resolve 空对象 —— JS 侧读成 `{url:null}`，
     * 落到「登录没有完成（登录页已关闭）。」那一句中文，而不是一条没有凭据的"成功"。
     */
    @ActivityCallback
    private void authResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result != null && result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            String url = result.getData().getStringExtra(AuthWebViewActivity.EXTRA_RESULT_URL);
            if (url != null && !url.isEmpty()) {
                JSObject ret = new JSObject();
                ret.put("url", url);
                call.resolve(ret);
                return;
            }
        }
        call.resolve(new JSObject());
    }
}
