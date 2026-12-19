package top.wildcreator.tupor;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;

/**
 * 应用内登录窗口（P3 鉴权整合）：把 SSO 走完的那扇窗留在应用里，不再把人扔去外部浏览器。
 *
 * **为什么是应用内 WebView**：旧路径是 `openExternal` 开系统浏览器 + `tupor://` 深链回跳。它有两个
 * 真实代价：① 用户点完登录就"离开"了应用（浏览器盖在最上层，回来还要过一遍系统弹窗），
 * 中途关掉浏览器没有任何可回报的信号；② 回跳要穿过系统 intent 分发，哪个应用抢到那条 scheme
 * 由系统与设备上的其它应用决定 —— 端上只能"等它回来"，等不到就是永远停在登录屏。
 * 应用内这一扇窗把这两件事都收进自己的生命周期：回跳 URL 由本窗口**直接**交回插件，
 * 关窗/返回键就是一次明确的"这一趟没成"。
 *
 * **为什么回跳必须在 `WebViewClient` 这一层拦**：服务器最后一步是 302 到
 * `tupor://auth#access_token=…`。若把这条 URL 交给 WebView 自己处理，它既不会加载成功
 * （未知 scheme），也不会告诉任何人 —— 窗口停在一个错误页上，而 JS 侧永远等不到那一跳。
 * 在 `shouldOverrideUrlLoading` 里认出来、原样 `setResult` 交回去，才是"URL 只走一条路"的形状：
 * 它不进 WebView 的历史、不被任何第三方应用经 intent 抢走、也不落进 logcat。
 * `onPageStarted` 是同一判据的第二道：有些重定向不走 `shouldOverrideUrlLoading`（WebView 版本差异），
 * 只认第一道的话就是"真机上偶尔收不到凭据"。
 *
 * 其余口径都指向同一件事：**这是登录页，不是浏览器**。
 * - 只认 http/https 继续加载；其它 scheme 一律拦下（`file://` / `content://` 是白送的本地文件读）。
 * - 不给页面开任何 JS 桥（不注册 `addJavascriptInterface`）：登录页是外部站点，能调原生方法
 *   就等于把壳的能力借给了它。
 * - 文件/内容访问关掉、混合内容一律不许：登录页只该走 https。
 * - 成功出口只有一处（`succeed`）：多一条路就是多一种"凭据从哪儿来"的答案。
 */
public class AuthWebViewActivity extends Activity {

    /** 进来时带的登录页地址：`<apiBase>/auth/native/start?nonce=…`（由插件拼好，本类不拼）。 */
    public static final String EXTRA_START_URL = "startUrl";
    /** 成功出口那一枚：`tupor://auth#…` 原样回去，JS 侧 `openAuth` 读的就是它（键名跨语言契约）。 */
    public static final String EXTRA_RESULT_URL = "url";

    /** 回跳的 scheme。与 JS 侧 `parseDeeplink` 认的同一串（大小写也一致：两边都不做归一化）。 */
    private static final String AUTH_SCHEME_PREFIX = "tupor://";

    private WebView webView;
    /** 成功只报一次：`onPageStarted` 与 `shouldOverrideUrlLoading` 可能对同一条回跳各报一次。 */
    private boolean delivered;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_auth_webview);

        webView = findViewById(R.id.auth_webview);
        Button close = findViewById(R.id.auth_close);
        // 第二道取消出口：只靠系统返回键的话，登录页一直转圈时用户会以为应用卡死了。
        close.setOnClickListener(v -> cancelAndFinish());

        WebSettings settings = webView.getSettings();
        // 登录页（认证中心的同意页）自己就是 JS 应用，这两项是它能跑起来的最低要求。
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        // 下面三条是"它不是浏览器"的落点：本地文件、content provider、http 子资源一概不给。
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request == null ? null : request.getUrl();
                return handleNavigation(target == null ? null : target.toString());
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (isAuthCallback(url)) {
                    succeed(url);
                } else if (!isHttp(url)) {
                    // 与 shouldOverrideUrlLoading 的"拦下"同一口径：不加载，窗口留在原地。
                    view.stopLoading();
                }
            }
        });

        String startUrl = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_START_URL);
        if (!isHttp(startUrl)) {
            // 插件已经校验过一次 scheme；走到这里说明调用方传错了 —— 不留在窗口里假装"登录中"。
            cancelAndFinish();
            return;
        }
        webView.loadUrl(startUrl);
    }

    /**
     * 一次导航的裁决：`true` = 本窗口自己处理（拦下），`false` = 交给 WebView 继续加载。
     * 只有 http/https 能返回 false —— 别的 scheme 一旦放行，这个窗口就成了任意 intent/本地文件的入口。
     */
    private boolean handleNavigation(String url) {
        if (isAuthCallback(url)) {
            succeed(url);
            return true;
        }
        return !isHttp(url);
    }

    private static boolean isAuthCallback(String url) {
        return url != null && url.startsWith(AUTH_SCHEME_PREFIX);
    }

    private static boolean isHttp(String url) {
        if (url == null) return false;
        String scheme = Uri.parse(url).getScheme();
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
    }

    /** **唯一**成功出口：把回跳 URL 原样交回插件（解析、落 Keystore、去重全在 JS 那一侧）。 */
    private void succeed(String url) {
        if (delivered) return;
        delivered = true;
        Intent result = new Intent();
        result.putExtra(EXTRA_RESULT_URL, url);
        setResult(RESULT_OK, result);
        finish();
    }

    private void cancelAndFinish() {
        if (delivered) return;
        setResult(RESULT_CANCELED);
        finish();
    }

    /**
     * 返回键：窗口里还能后退就先后退（登录页可能有多步，一按就关掉会让人丢掉已填的东西）；
     * 退无可退才是"取消这一趟登录" —— 回 RESULT_CANCELED，JS 侧读成 `{url:null}`。
     */
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        cancelAndFinish();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            // 这扇窗只活这一趟登录：停掉加载、清掉历史（里面躺着登录页地址与那枚编号），再销毁。
            webView.stopLoading();
            webView.clearHistory();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
