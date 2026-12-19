package top.wildcreator.tupor;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * 系统分享面板（`SEND` + `text/plain`）落地的原生入口（Task 27 / spec §8.3）。
 *
 * 这一格只许做一件事：把分享的原文**追加写**进那份 outbox 文件，然后把人带进主应用。
 * 三条纪律，每条都点得出受害者：
 * ① **不碰网络**（判据 5，源码级钉子见 `apps/web/test/share-activity-literals.test.ts`）：
 *   产品的唯一写路径是 JS 侧的 `addTask`（校验 → 落库 → 标脏 → 通知引擎）。
 *   原生绕开它直接打服务器 = 第二份同步真相，服务器那边看到的是一笔没有本地行、没有待推队列的凭空写入。
 * ② **不算哈希、不做去重**（任务书 §2 事实 2）：幂等键 `(title, 内容哈希)` 的哈希按码位走
 *   `codePointAt`，而这套活只归 JS（`apps/web/src/lib/share-dedup.ts` 是唯一签名出口）。
 *   Java 里再算一遍（任何一版口径）都会在 emoji 那一条上永远对不上 ——
 *   症状是"同一篇分享每次进来都建一条新的"，而两边各自单测都绿。
 * ③ **只追加、按 tmp+rename 原子替换**（判据 7 的写出侧半边）：读取侧（JS drain）可能在任何一瞬打开
 *   这个文件，直接写终路径会让它读到半份 JSON。条目键名五枚（`id`/`title`/`text`/`url`/`received_at`）
 *   与 `packages/core/src/share.ts` 的 `ShareOutboxEntry` 逐字符同源；`id` 用 `UUID.randomUUID()`，
 *   JS 侧按它做划除与认领（写回前重读、不认识的一律保留）。
 *
 * 目录与 `Directory.Data` 同源：Android 上实测落 `context.getFilesDir()`
 * （`LegacyFilesystemImplementation.kt:54`，R-P3-Y-4 同一条口径）。**不许**换成外部目录 ——
 * JS 读的那一份在私有目录，写歪一格就是"分享了半天，应用永远说没收到"。
 */
public class ShareActivity extends Activity {

    private static final String TAG = "TuporShare";

    /** 跨语言契约：与 `packages/core/src/share.ts` 的 `SHARE_OUTBOX_FILE` 逐字符同一枚（用例钉）。 */
    private static final String OUTBOX_FILE = "share-outbox.json";
    /** 中间名从终名导出：JS 侧的约定是同一个后缀，各拼一份就是漂移点。 */
    private static final String OUTBOX_TMP = OUTBOX_FILE + ".tmp";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent intent = getIntent();
        if (intent != null && Intent.ACTION_SEND.equals(intent.getAction())
                && "text/plain".equals(intent.getType())) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            if (text != null && !text.trim().isEmpty()) {
                try {
                    appendToOutbox(subject == null ? "" : subject, text);
                    Log.i(TAG, "share recorded outbox appended");
                } catch (IOException e) {
                    Log.e(TAG, "分享没能落进盘上那份清单：这一发的内容没保住（原文太长或私有目录写不进）", e);
                }
            }
        }
        // 无论这一发有没有落进去，人都该被带进主应用：确认屏在 JS 那一侧（drain 之后复用 /share-target）。
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(open);
        finish();
    }

    /** 读整份 → 把新条目追加到尾部 → 写 tmp → rename 原子替换。已有条目一字不动。 */
    private void appendToOutbox(String title, String text) throws IOException {
        File outbox = new File(getFilesDir(), OUTBOX_FILE);
        JSONArray entries = readEntries(outbox);
        JSONObject entry = new JSONObject();
        try {
            entry.put("id", UUID.randomUUID().toString());
            entry.put("title", title);
            entry.put("text", text);
            entry.put("url", "");
            entry.put("received_at", System.currentTimeMillis());
        } catch (JSONException e) {
            throw new IOException("构造分享条目失败", e);
        }
        entries.put(entry);
        String json = entries.toString();
        File tmp = new File(getFilesDir(), OUTBOX_TMP);
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(json.getBytes(StandardCharsets.UTF_8));
        }
        if (!tmp.renameTo(outbox)) {
            throw new IOException("分享清单原子替换失败：rename 没把 tmp 搬到终名");
        }
    }

    private JSONArray readEntries(File file) {
        byte[] raw = readOrNull(file);
        if (raw == null) {
            return new JSONArray();
        }
        try {
            return new JSONArray(new String(raw, StandardCharsets.UTF_8));
        } catch (JSONException e) {
            // 坏 JSON 从空清单重建。本类只按 tmp+rename 原子写，正常不该读到这里；
            // 真读到了就是有人手工改过盘 ——  salvage 半截内容才是错的，宁可从零追加。
            Log.w(TAG, "盘上那份分享清单读不成合法 JSON，本次从零重建（旧内容不猜）", e);
            return new JSONArray();
        }
    }

    private byte[] readOrNull(File file) {
        if (!file.exists()) {
            return null;
        }
        try (InputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int n;
            while ((n = in.read(chunk)) != -1) {
                buf.write(chunk, 0, n);
            }
            return buf.toByteArray();
        } catch (IOException e) {
            Log.w(TAG, "分享清单读取失败，按没有这一份处理", e);
            return null;
        }
    }
}
