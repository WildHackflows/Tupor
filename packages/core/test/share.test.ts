import { describe, expect, it } from 'vitest'
import * as root from '../src/index.js'
import { SHARE_OUTBOX_FILE, isShareOutboxEntry, type ShareOutboxEntry } from '../src/share.js'
import { WIDGET_SNAPSHOT_FILE } from '../src/widget.js'

/**
 * Task 27 第一件跨语言契约：那份 outbox 文件的**名字与条目形状**住进 core（照 `WIDGET_SNAPSHOT_FILE`
 * 的先例，判据 7）。写出侧是 Java（`ShareActivity` 只追加），读取侧是 JS（`lib/share-outbox.ts` drain）——
 * 两边各拼一遍字面量就是下一个漂移点：名字漂一个字符，症状是"分享了半天，应用永远说没收到"，
 * 而两边各自都绿（Java 没有测试跑手，漂移只能靠源码级钉子，见 `apps/web/test/share-activity-literals.test.ts`）。
 */

describe('那份 outbox 的名字是跨语言契约', () => {
  it('文件名就是那一枚，且不与小组件那份撞名', () => {
    expect(SHARE_OUTBOX_FILE).toBe('share-outbox.json')
    expect(SHARE_OUTBOX_FILE, '两份文件撞名：drain 会把小组件快照当分享清单解析（或反之）').not.toBe(WIDGET_SNAPSHOT_FILE)
    // 裸文件名：目录由 `Directory.Data` / `getFilesDir()` 那一侧给（R-P3-Y-4 同一条口径），
    // 名字里带路径等于把那条同源路径拆成两处。
    expect(SHARE_OUTBOX_FILE.includes('/'), '文件名里带了路径 —— 两边会各自拼出两条不同的路').toBe(false)
  })

  it('根入口交出这两枚符号（Java/JS 两边都从 @tupor/core 对账，不许有人引深路径）', () => {
    expect(root.SHARE_OUTBOX_FILE).toBe(SHARE_OUTBOX_FILE)
    expect(typeof root.isShareOutboxEntry).toBe('function')
  })
})

describe('isShareOutboxEntry：坏形状进不了 drain（判据 6 的纯层半边）', () => {
  const good: ShareOutboxEntry = { id: 'a1', title: '分享的标题', text: '正文', url: 'https://e.com', received_at: 1 }

  it('认合法条目', () => {
    expect(isShareOutboxEntry(good), '合法条目被拒 —— drain 会交出一份空清单，用户分享的东西凭空消失').toBe(true)
    expect(isShareOutboxEntry({ ...good, title: '', url: '' }), '只分享正文时 title/url 是空串，合法').toBe(true)
  })

  it('拒掉一切缺件/串了类型的形状（半截条目进屏 = 建出一条缺德任务）', () => {
    const bads: unknown[] = [
      null,
      undefined,
      'share',
      42,
      [],
      { ...good, id: 1 },
      { ...good, id: '' },
      { ...good, title: 3 },
      { ...good, text: null },
      { ...good, url: {} },
      { ...good, received_at: 'now' },
      { ...good, received_at: Number.NaN },
      { title: '少了 id' },
    ]
    for (const bad of bads) {
      expect(isShareOutboxEntry(bad), `这一位该被拒：${String(JSON.stringify(bad))}`).toBe(false)
    }
  })
})
