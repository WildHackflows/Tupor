package top.wildcreator.tupor;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.Map;

/**
 * 把会话凭据锁进 Android 系统密钥库支撑的存储（spec §4 与 R-P3-2；计划 Task 23）。
 *
 * JS 侧永远拿不到密钥，也永远不该拿到：{@code access_token} / {@code refresh_token} 只经
 * 深链的 fragment 到达这里一次（{@code tupor://auth#…}），落盘即由 Android Keystore 的主密钥
 * （AES-256-GCM，密钥本身不可导出）加掉。
 *
 * 四条不可协商的口径，每条都在下面有对应的代码位置：
 * 1. **只用系统密钥库，不自研加密**。手写 AES-GCM + Keystore 是这个仓库最不该省的那笔钱，
 *    而 {@code security-crypto} 已被官方标 deprecated —— 已知这笔债记在 spec §11，
 *    换库之前"磁盘上读不出明文"那条断言一直守着它。
 * 2. **打不开就报错，绝不降级明文**。密钥库要求设备已解锁（冷启动后首次解锁前拿不到密钥）：
 *    那时候正确的行为是让登录态"暂时不可用"，而不是悄悄换一份能读的存储 ——
 *    后者会让这道门变成装饰，而界面上什么都看不出来。
 * 3. **键名也加密**。{@code PrefKeyEncryptionScheme} 用 AES256_SIV，所以
 *    {@code shared_prefs/*.xml} 里连"存了什么键"都读不出来，不只有值。
 * 4. **set 只写不删**。value 缺失/为 null 一律 reject，删除只能走 {@code remove}：
 *    否则"深链那一段没解析出 token"会变成一次成功的静默清除，把登录态擦掉还报 OK。
 *
 * 线程：Capacitor 的插件方法默认跑在主线程（{@code BridgeActivity} 的 WebView 那一根），
 * 而首次 {@code store()} 要现场向密钥库取/建主密钥再解密整份 XML —— 冷启动正卡在登录链上，
 * 所以每个方法都丢进 {@code execute()}（Capacitor 的 "CapacitorPlugins" HandlerThread）。
 * 好处顺带一条：同一根线程串行，{@code prefs} 那份缓存不需要防并发。
 *
 * 语言选择：Capacitor 8 的 app 模板是 Java-only（{@code app/build.gradle} 只 apply 了
 * {@code com.android.application}），本插件跟着写 Java —— 引 Kotlin 插件是另一笔配置债，
 * 记在 apps/android/README.md 里，不在这顺手加。
 */
@CapacitorPlugin(name = "TuporSecureStore")
public class TuporSecureStorePlugin extends Plugin {

    private static final String FILE = "tupor_secure";

    /** 密钥库要设备解锁才给密钥；这一句把那个原因用人话交给 JS。 */
    private static final String UNLOCK_HINT = "系统密钥库当前不可用，登录态没有读到（设备可能需要先解锁一次）";

    /** 单例：每次调用都 create 一遍会每回都走一遍密钥库派生，慢且没有意义。 */
    private SharedPreferences prefs;

    private SharedPreferences store() throws GeneralSecurityException, IOException {
        if (prefs == null) {
            Context ctx = getContext();
            MasterKey key = new MasterKey.Builder(ctx)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build();
            prefs = EncryptedSharedPreferences.create(
                ctx,
                FILE,
                key,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            );
        }
        return prefs;
    }

    /** 口径 2 的落点：任何密钥库层面的失败都以中文交给 JS，并且**不**回退到普通 SharedPreferences。 */
    private void fail(PluginCall call, Exception e) {
        call.reject(UNLOCK_HINT + "：" + e.getClass().getSimpleName());
    }

    private interface Body {
        void run() throws Exception;
    }

    /**
     * 校验参数留在调用线程，真正的磁盘/密钥库动作丢进后台线程；
     * Body 抛出来的一切异常都走 {@link #fail}，因为对这个存储来说"失败"只有一种说法。
     */
    private void run(PluginCall call, Body body) {
        execute(() -> {
            try {
                body.run();
            } catch (Exception e) {
                fail(call, e);
            }
        });
    }

    @PluginMethod
    public void get(PluginCall call) {
        String k = call.getString("key");
        if (k == null || k.isEmpty()) {
            call.reject("key 不能为空");
            return;
        }
        run(call, () -> {
            JSObject ret = new JSObject();
            // null 时 org.json 的 put 会把这个名整个去掉 → JS 侧拿到 undefined，TS 那层按"没有"处理。
            ret.put("value", store().getString(k, null));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void set(PluginCall call) {
        String k = call.getString("key");
        String v = call.getString("value");
        if (k == null || k.isEmpty()) {
            call.reject("key 不能为空");
            return;
        }
        if (v == null) {
            // 口径 4：删除是 remove 的活，不是"传了个空值"的副作用。
            call.reject("value 不能为空，要删除请用 remove");
            return;
        }
        run(call, () -> {
            SharedPreferences.Editor ed = store().edit();
            ed.putString(k, v);
            // commit() 而不是 apply()：apply 是异步落盘，"强制停止应用再冷启还在"那一格
            // 要的正是**已经落盘**这件事，异步窗口里被杀掉就等于没写。
            if (!ed.commit()) {
                call.reject("写入系统密钥库存储失败（磁盘或密钥库拒绝了这一次提交）");
                return;
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String k = call.getString("key");
        if (k == null || k.isEmpty()) {
            call.reject("key 不能为空");
            return;
        }
        run(call, () -> {
            store().edit().remove(k).commit();
            call.resolve();
        });
    }

    /** 登出即清空这一台设备上的凭据（spec §5 的"登出清空该端本地库"里，凭据是这一半）。 */
    @PluginMethod
    public void clear(PluginCall call) {
        run(call, () -> {
            store().edit().clear().commit();
            call.resolve();
        });
    }

    @PluginMethod
    public void has(PluginCall call) {
        String k = call.getString("key");
        if (k == null || k.isEmpty()) {
            call.reject("key 不能为空");
            return;
        }
        run(call, () -> {
            JSObject ret = new JSObject();
            ret.put("value", store().contains(k));
            call.resolve(ret);
        });
    }

    /**
     * 列出这个存储里都有哪些键。EncryptedSharedPreferences 对本进程是透明的，所以这里拿到的
     * 是明文键名 —— 值不在这条口子上（口径 3 说的是**磁盘上**读不出明文，见验收那一格）。
     */
    @PluginMethod
    public void keys(PluginCall call) {
        run(call, () -> {
            Map<String, ?> all = store().getAll();
            JSArray names = new JSArray();
            if (all != null) {
                for (String name : all.keySet()) {
                    names.put(name);
                }
            }
            JSObject ret = new JSObject();
            ret.put("keys", names);
            call.resolve(ret);
        });
    }
}
