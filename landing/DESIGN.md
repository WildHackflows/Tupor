# Tupor 落地页 · 设计规范

> 这份文件是**给 Lovable / Bolt / Cursor 的实现说明书**，不是参考散文。
> 每一节都可以直接照着写代码；数字都是可落地的值，不是形容词。
>
> 配套产物：`index.html`（零依赖，双击即开）、`Landing.jsx` + `landing.css`（React 版）。

---

## 0. 与 wildcreator.top 的对齐口径（2026-12-16 定）

同门的主页 `wildcreator.top` 与这份落地页**是两套视觉语言**，实测数据摆在这里：

| | wildcreator.top（实测它的 CSS） | 本落地页 |
| --- | --- | --- |
| 底色 | 深色壁纸（Unsplash 照片） | 暖纸 `#f5f2ec` |
| 文字 | 纯白 + 三级透明度 | 暖黑 `#26221d` |
| 质感 | **毛玻璃**：`backdrop-filter` 20 处、`box-shadow` 45 处、`gradient` 19 处 | **无阴影、无渐变**（各 0 处） |
| 圆角 | 8 / 10 / 12 / 18 / 999 | 0 / 8 / 999（三档） |
| 字体 | `HarmonyOS Sans SC` + **Baskerville 衬线** | **同一套**（见 §3） |

**决定：对齐品牌识别，不复制视觉。** 理由是两边职能不同 ——
wildcreator 是个人主页（营造氛围），Tupor 是产品落地页（读文案、要转化），
而"无阴影、无渐变"是这次明确的要求，与毛玻璃不可能同时成立。

**所以照搬的是这四样**（它们构成"这是同一家人的东西"）：

1. **字体栈** —— sans 首选项 `HarmonyOS Sans SC` / `PingFang SC`；标题衬线 `Baskerville` 打头；
   数据/编号用 `Cascadia Mono`。
2. **衬线字标** —— 品牌名与 H1 用衬线（wildcreator 的标题也是衬线）。
3. **主圆角 8px** —— 与 wildcreator 的 `--radius: 8px` 同值。
4. **命名与归属** —— `Tupor · WildCommunity`；页脚引用它的站训
   「不求有功于社稷，但求无过与本心。」（从它的 JS 包里取到的原话）。

**不照搬的是**：深色壁纸、毛玻璃、阴影、渐变、`backdrop-filter`、18px 大圆角。
其中**阴影与渐变是硬禁止**，不是"暂时不用"——见 §1。

---

## 1. 设计立场（先读这一节，它决定后面所有取舍）

**极简扁平**，三条硬约束：

| 约束 | 含义 | 反例 |
| --- | --- | --- |
| **无阴影** | `box-shadow: none` 全局。层级只靠**留白 + 边框 + 字号**建立 | `box-shadow: 0 4px 24px rgba(0,0,0,.08)` |
| **无渐变** | `linear-gradient` / `radial-gradient` / `conic-gradient` 一个都不许出现 | 顶部光晕、按钮渐变、文字渐变 |
| **无圆角滥用** | 卡片 `0`（直角）；按钮 / 输入 / 标签块 `8px`；小标签 `999px`。三种，不再多 | 所有元素都 `border-radius: 16px` |

**为什么这条线值得守**：阴影和渐变是"用光影制造层级"的手段，它们会在暗色模式、低亮度屏、投影仪上全部失真。
Tupor 的产品界面本来就是**暖纸底 + 细边框**（`#f5f2ec` + `#e7e0d5`），落地页必须与它同源 —— 否则用户点进产品会觉得"这不是同一个东西"。

**动效背景怎么做**（这是最容易破规矩的一处）：**缓慢漂移的点阵**。
不是渐变光斑、不是粒子星云、不是呼吸圆环 —— 那些都要靠透明度渐变。点阵只用「位置 + 固定色 + 极低对比」，纯平。

---

## 2. 颜色（沿用产品品牌色，不另起一套）

```css
--paper:      #f5f2ec;   /* 页面底：暖纸 */
--surface:    #fffdf9;   /* 卡片底：比纸更亮一点点 */
--ink:        #26221d;   /* 正文：不是纯黑，是暖黑 */
--ink-soft:   #5c544a;   /* 次级正文 */
--muted:      #8a8177;   /* 说明文字、标签 */
--line:       #e7e0d5;   /* 所有边框，1px */
--line-soft:  #efe9de;   /* 更弱的分隔线 */
--accent:     #b0512f;   /* 陶土色：主按钮、强调 */
--accent-ink: #93401f;   /* 主按钮 hover */
--accent-bg:  #f7e8df;   /* 强调底色（标签、引用块） */
```

**对比度**（WCAG AA 已核）：

| 组合 | 比值 | 结论 |
| --- | --- | --- |
| `--ink` on `--paper` | 13.8:1 | AAA |
| `--ink-soft` on `--paper` | 7.4:1 | AAA |
| `--muted` on `--paper` | 3.9:1 | **只可用于 ≥18px 或非正文**（见 §7） |
| 白字 on `--accent` | 5.1:1 | AA |

`--muted` 是这套色里唯一需要小心的一档：它在 14px 正文上**不达标**，只用在标签、脚注、元信息这些非关键文字上。

---

## 3. 字体

```css
--font-sans:  "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
--font-serif: Baskerville, "Iowan Old Style", Georgia, "Noto Serif SC", "Songti SC", serif;
--font-mono:  "Cascadia Mono", "Roboto Mono", Consolas, monospace;
```

**三族的分工，不许混用**：

- **`--font-serif` 只给 H1 与品牌字标**。这既是产品的既有选择（`theme.css` 里品牌字标就是 Georgia），
  也与 wildcreator 的标题族（`Baskerville`）同源 —— 衬线在巨大字号上给"这是一份可以长期用的东西"的感觉。
- **`--font-sans` 给其余一切**：H2 及以下、正文、按钮、标签。
- **`--font-mono` 只给编号**（`01` / `02` / `03`）。数字等宽让"十一张卡片的编号"在视觉上对齐成一条线，
  而 wildcreator 用 `Cascadia Mono` 显示数据也是同一个理由。

> 不引 Google Fonts 的远程 `@import`：落地页的第一屏不该等一个跨洋请求。
> 三个族都以**本机已装**的字体打头（HarmonyOS / PingFang 在国产设备上几乎必有），
> 装不到才落到 `system-ui` / `Georgia`，视觉差异很小。

---

## 4. 字号阶梯（H1–H4 + 正文，六级，不再多）

| 角色 | 字号 | 行高 | 字重 | 字距 | 字体 |
| --- | --- | --- | --- | --- | --- |
| **H1** | `clamp(38px, 6vw, 64px)` | `1.06` | 400 | `-0.03em` | serif |
| **H2** | `clamp(26px, 3.4vw, 36px)` | `1.18` | 400 | `-0.02em` | sans |
| **H3** | `20px` | `1.4` | 600 | `-0.01em` | sans |
| **H4** | `13px` | `1.5` | 600 | `0.12em` | sans，**全大写**（中文没有大小写，所以这条只对英文 H4 生效；`index.html` 里的 H4 全是中文，实际呈现就是加字距的小标签） |
| 正文 | `17px` | `1.65` | 400 | `0` | sans |
| 小字 | `14px` | `1.55` | 400 | `0` | sans |

三条纪律：

1. **H1 用 400 字重不是 700**。大字号 + 粗体 = 喊；大字号 + 常规 = 陈述。这个产品的语气是后者。
2. **H4 是全大写的小标签**（`letter-spacing: 0.10em`），它替代了"分割线 + 小标题"那种笨重的做法 ——
   这就是扁平静默建立层级的方式。
3. **相邻两级的字号比不小于 1.5**。H3(20) → 正文(17) 只差 1.18，所以 H3 **必须靠字重 600 与上方的
   `64px` 留白**与正文分开，否则读者分不出哪句是标题。

---

## 5. 间距

**8 的倍数**，一套令牌，不许出现 `13px` 这种数：

```css
--s1: 4px;   --s2: 8px;   --s3: 12px;  --s4: 16px;
--s5: 24px;  --s6: 32px;  --s7: 48px;  --s8: 64px;
--s9: 96px;  --s10: 128px;
```

**区块垂直节奏**（`section` 的上下内边距）：

| 断点 | 区块内边距 | 说明 |
| --- | --- | --- |
| `≥ 1024px` | `128px 0` | 大留白是这套设计的本体，不是浪费 |
| `768–1023px` | `96px 0` | |
| `< 768px` | `64px 0` | 手机上 128px 会变成"两屏之间一条空白" |

**内容最大宽度**：`1120px`，左右内边距 `clamp(20px, 5vw, 48px)`。
正文段落单独限宽 **`68ch`**（约 640px）—— 一行超过 75 个字符，眼睛回行会丢行。

---

## 6. 组件

### 6.1 按钮（两种，只有两种）

```css
/* 主按钮 */
.btn-primary {
  background: var(--accent); color: #fff;
  border: 1px solid var(--accent); border-radius: 8px;
  padding: 13px 26px; font: 600 15px/1 var(--font-sans);
  transition: background-color .18s ease, border-color .18s ease;
}
.btn-primary:hover { background: var(--accent-ink); border-color: var(--accent-ink); }

/* 次按钮 */
.btn-ghost {
  background: transparent; color: var(--ink);
  border: 1px solid var(--line); border-radius: 8px;
  padding: 13px 26px; font: 600 15px/1 var(--font-sans);
  transition: border-color .18s ease, background-color .18s ease;
}
.btn-ghost:hover { border-color: var(--ink); background: var(--surface); }
```

**只过渡 `background-color` 与 `border-color`**：位移与缩放会让扁平设计"抖"，而且在低端安卓上掉帧。

### 6.2 卡片

```css
.card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 0;            /* 直角，这是扁平的关键 */
  padding: var(--s6);          /* 32px */
}
.card:hover { background: var(--paper); }   /* 唯一的 hover 反馈，不加阴影（与 index.html 一致；边框在共边表格里不能单张变色） */
```

**卡片之间用 `1px` 边框分隔并共边**（`gap: -1px` 那种做法，或者直接 `grid` + `border-collapse` 思路），
形成一张"表格"而不是"一堆浮起的方块"。这是本设计与常见 SaaS 落地页最不一样的一处。

### 6.3 动效背景（点阵）

```css
.bg-dots {
  position: fixed; inset: 0; z-index: 0; pointer-events: none;
  /* 20px 网格，1.5px 点，颜色 = --line 同值，对比极低 */
  background-image: radial-gradient(circle, var(--line) 1.5px, transparent 1.5px);
  background-size: 20px 20px;
  animation: drift 48s linear infinite;
  opacity: .55;
}
@keyframes drift {
  from { background-position: 0 0; }
  to   { background-position: 20px 20px; }   /* 恰好一格，循环无跳变 */
}
```

三个必须写对的点：

1. **位移量必须等于格子尺寸**（`20px 20px`）。不等就会出现肉眼可见的"跳一下"。
2. **`radial-gradient` 在这里不是"渐变装饰"**，它是画实心圆点的最省办法（点本身是实色，没有过渡带：
   `1.5px` 实心、下一个 `1.5px` 就透明）。若团队对"无渐变"零容忍，改用内联 SVG `<pattern>` + `<circle>`，
   视觉等价。
3. **`opacity: .55`** 让它在 `--paper` 上几乎是纸纹。全不透明会变成"格子纸"，抢正文。

### 6.4 动效清单（全部，没有更多）

| 元素 | 触发 | 属性 | 时长 / 缓动 |
| --- | --- | --- | --- |
| 点阵背景 | 常驻 | `background-position` | `48s linear infinite` |
| 按钮 | hover / focus | `background-color`, `border-color` | `180ms ease` |
| 卡片 | hover | `border-color` | `180ms ease` |
| 首屏文案 | 载入 | `opacity` 0→1, `translateY(8px)`→0 | `600ms ease-out`，逐行延迟 `80ms` |
| 锚点跳转 | 点击 | `scroll-behavior: smooth` | 浏览器默认 |

**禁止**：`scale`、`rotate`、`filter`、`backdrop-filter`、视差滚动、滚动触发动画（`IntersectionObserver` 那一族）。
理由：它们要么制造阴影感（`filter: drop-shadow`）、要么在扁平面上显得廉价、要么在低端设备上掉帧。

---

## 7. 可访问性（每一条都可验证）

| # | 要求 | 怎么验 |
| --- | --- | --- |
| A1 | 全站对比度 ≥ 4.5:1（大字号 ≥ 3:1） | `--muted` 只用于 ≥18px 或非正文，见 §2 的表 |
| A2 | 键盘可达：所有交互元素可 Tab 到，`:focus-visible` 有 **2px 实线**焦点环 | `outline: 2px solid var(--accent); outline-offset: 2px`，**不许 `outline: none`** |
| A3 | 跳转链接（skip link）在第一个可聚焦位置 | `<a href="#main" class="skip">跳到主要内容</a>`，聚焦时出现在左上角 |
| A4 | 语义结构：`<header>` / `<main>` / `<section aria-labelledby>` / `<footer>`，每页恰好一个 `<main>` 与一个 H1 | `document.querySelectorAll('main').length === 1` |
| A5 | 标题层级不跳级（H1→H2→H3，H4 只作标签） | 检查器看大纲 |
| A6 | 装饰性元素 `aria-hidden="true"` | 点阵层、图标 |
| A7 | 触控目标 ≥ 44×44px（移动端） | `@media (pointer: coarse)` 里给按钮 `min-height: 44px` |
| A8 | 尊重 `prefers-reduced-motion` | 该媒体查询下**关掉点阵动画与首屏入场** |
| A9 | 语言标注 `<html lang="zh-CN">` | — |
| A10 | 图片有 `alt`；纯装饰用 `alt=""` | 本页无位图，图标一律内联 SVG + `aria-hidden` |

**A8 的具体写法**（最容易被漏掉的一条）：

```css
@media (prefers-reduced-motion: reduce) {
  .bg-dots { animation: none; }
  .reveal { animation: none; opacity: 1; transform: none; }
  html { scroll-behavior: auto; }
}
```

---

## 8. 响应式

三个断点，只三个：

| 断点 | 变化 |
| --- | --- |
| `< 640px` | 单列；H1 降到 `38px`；按钮变**整行宽**且上下堆叠；卡片内边距 `24px` |
| `640–1023px` | 功能区 **2 列**；H1 `48px` |
| `≥ 1024px` | 功能区 **3 列**；H1 `64px`；区块内边距 `128px` |

**用 `grid-template-columns: repeat(auto-fit, minmax(280px, 1fr))`** 而不是给三档各写一遍媒体查询 ——
但**必须**同时给 `minmax` 一个下限，否则在 320px 屏上会挤成两列 150px 的卡片。

---

## 9. 页面结构（顺序即代码顺序）

```
<header>        导航：品牌字标 + 4 个锚点（功能 / 怎么用 / 隐私 / 下载）+ 一个直达应用的主按钮
<main>
  <section id="hero">         H1 + 副文 + 两个按钮（打开应用 / 下载）+ 一行事实（含当前版本）
  <section id="features">     H2 + 11 张卡片（3 列网格；末行 2 张时最后一张跨满剩余列）
  <section id="how">          H2 + 3 个编号步骤
  <section id="privacy">      H2 + 一段正文（限宽 68ch）+ 一个强调块
  <section id="download">     H2 + 三张下载卡（Web / Windows / Android，共边成一张表）+ 一行说明
<footer>        品牌 + 三个链接 + 版权
```

**Hero 的文案必须具体**，不许"提升你的效率"这种空话。用产品的真事：

- H1：`把待办放回它该在的地方。`
- 副文：`Tupor 是一个按账号隔离的多平台待办：本地优先，断网照写，联网自洽。没有协作、没有共享清单 —— 只有你的任务。`
- 主按钮：`打开 Tupor`（直达应用）　次按钮：`下载 Windows / Android`（锚到下载区）

**十一个功能卡片**（每张：编号 + 可选的平台标签 + H3 + 一句 14px 说明）。每一条都对应仓库里已交付、有用例守着的能力，不是路线图：

1. **本地优先** — 每次改动先落本机，界面立刻响应；同步在后台自己跑。
2. **断网照写** — 飞机上改十条，落地联网自动对齐，冲突按最后写入收敛。
3. **三端同一份** — Web、Windows、Android 读同一套数据与同一套校验规则。
4. **日历与统计** — 月历看截止日、拖拽改期；统计屏给最近 30 天的完成情况。
5. **日程与提醒**（`Android`）— 安卓接系统日历（Nextcloud / CalDAV 经 DAVx⁵），到点由**系统日历**提醒，Tupor 被杀也照响。
   注意措辞：不是"接系统日历"四个字含糊过去 —— 这条链路只在 Android 上成立，Web 与 Windows 没有它。
6. **番茄钟** — 25 / 5 / 15，只记完成的轮次，不自动接下一轮。
7. **按账号隔离** — 数据只属于你。没有共享、没有指派、没有"别人能看见"。
8. **数据随时带走** — 一键导出 JSON / Markdown / CSV，导回来的还是同一份。
9. **桌面托盘与快捷键**（`Windows`，2026-12-19 新增）— 关窗不退出住托盘；全局快捷键弹快速添加小窗；开机自启可选、默认关。
   对应 `apps/desktop/src/main/tray.ts` / `shortcut.ts` / `quick-add.ts`。
10. **系统分享进来**（`Web · Android`，2026-12-19 新增）— 系统"分享"发给 Tupor，确认一次建成一条任务。
    对应 PWA `share_target` → `/share-target` 与安卓 `ShareActivity` → outbox → 同一屏（`lib/share-dedup.ts` 两条入口共用去重口径）。
11. **安卓桌面小组件**（`Android`，2026-12-19 新增）— 桌面看今天的待办，点一行跳到那条任务；小组件只读。
    对应 `TodayWidgetProvider.java` + `lib/widget-snapshot.ts` + `tupor://task/<id>` 深链。

**平台标签的纪律**：能力只在某一端成立时**必须**挂 `.card-tag`，写法是平台名而不是"即将支持"。
标签走 `--accent-ink` 字 + `--accent-bg` 底 + `999px` 胶囊，是三档圆角里唯一用 `999` 的地方。

**下载区**（2026-12-19 新增，落地页此前只有"打开 Tupor"没有下载入口）：

| 卡 | 主按钮 | 次按钮 | 元信息 |
| --- | --- | --- | --- |
| Web | 打开 tupor.wildcreator.top | — | 无需安装 |
| Windows 10 / 11 | 下载安装包（`/releases/Tupor Setup 0.1.1.exe`） | 便携 zip（`/download/tupor-portable.zip`） | `0.1.1 · 安装包 121.6 MB · 便携 154.8 MB` |
| Android | 下载 apk（`/download/tupor.apk`） | — | `0.1.1 · 7.1 MB · 允许"安装未知来源应用"` |

四个地址在 2026-12-19 逐个 `HEAD` 过（200，字节数与 `docs/DEPLOYED.md` 一致）。
**改地址前先再探一次**：落地页上放一个死链，比没有下载区更糟。版本号抬了也要同步改这里的元信息。

---

## 10. 给 Lovable / Bolt / Cursor 的落地指令

**Lovable / Bolt**（一句话需求，直接粘）：

> Build a minimal flat landing page for "Tupor", a multi-platform todo app. Strict constraints:
> **no box-shadow, no gradients anywhere**; warm paper background `#f5f2ec`; text `#26221d`;
> borders `1px solid #e7e0d5`; accent `#b0512f`. Serif font only for the H1, sans for everything else.
> Cards are **square-cornered** (border-radius 0) with 1px borders and no shadow. Layout: sticky header,
> hero (H1 + subline + 2 buttons), 11-feature grid (3 cols desktop / 2 tablet / 1 mobile; platform-limited
> features carry a small pill tag naming the platform),
> 3-step how-it-works, a privacy section, a final CTA, footer. Add a **slowly drifting dot-grid background**
> (20px grid, `radial-gradient` dots in `#e7e0d5`, 48s linear infinite, background-position moves exactly
> one cell). Respect `prefers-reduced-motion`. Include a skip link and visible `:focus-visible` rings.
> All copy in Chinese.

**Cursor**（在仓库里改）：

- 单文件版：直接打开 `landing/index.html`，改 §9 的文案即可，样式全在文件顶部的 `:root` 令牌里。
- React 版：`landing/Landing.jsx` + `landing/landing.css`，**不依赖 Tailwind**（那会引入它自己的
  `shadow-*` 与 `bg-gradient-*` 工具类，与本规范冲突）。要接 Tailwind 就先把 `boxShadow` 与
  `backgroundImage` 的渐变项从 `theme` 里删掉。

**验收**（在浏览器控制台粘这一行，全过才算实现对了）：

```js
(() => {
  // 圆角豁免 = 三档里允许用 8px 的那几类：按钮 / 标签 / 胶囊 / 跳转链接 / 品牌方块（后两者是 2026-12-19 补的：
  // 它们一直用 8px 主圆角，而此前这份脚本的豁免名单漏了它们，于是"PASS"这句在上一轮是不成立的）。
  const RADIUS_OK = /btn|tag|pill|skip|brand-mark/
  const bad = []
  for (const el of document.querySelectorAll('*')) {
    const s = getComputedStyle(el)
    if (s.boxShadow !== 'none') bad.push(['shadow', el.className, s.boxShadow])
    if (/gradient/.test(s.backgroundImage) && !el.classList.contains('bg-dots'))
      bad.push(['gradient', el.className, s.backgroundImage])
    if (parseFloat(s.borderRadius) > 0 && !RADIUS_OK.test(el.className))
      bad.push(['radius', el.className, s.borderRadius])
  }
  console.log(bad.length ? bad : 'PASS：无阴影、无渐变、圆角只用在该用的地方')
})()
```
