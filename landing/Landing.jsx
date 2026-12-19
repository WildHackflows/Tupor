/**
 * Tupor 落地页 · React 版（可直接粘进 Lovable / Bolt / Cursor）
 *
 * 与同目录 `index.html` 是同一份设计的两个形态，样式共用 `landing.css`。
 *
 * 为什么不用 Tailwind：那套工具类自带 `shadow-*` 与 `bg-gradient-*`，
 * 而这个设计的**第一条硬约束就是无阴影、无渐变**。要接 Tailwind，得先把
 * `theme.extend.boxShadow` 与 `backgroundImage` 的渐变项删干净，否则迟早有人手滑加一个
 * `shadow-md`，而它在这个扁平面上会显得非常突兀。
 *
 * 组件拆分刻意扁平（不搞 `<Hero />` `<FeatureGrid />` 那一层）：落地页只有一屏半的信息，
 * 过度抽象会让"改一句文案"变成跳三个文件。数据抽成数组，视图保持线性。
 */

import { useEffect, useRef } from 'react'
import './landing.css'

const NAV = [
  { href: '#features', label: '功能' },
  { href: '#how', label: '怎么用' },
  { href: '#privacy', label: '隐私' },
  { href: '#download', label: '下载' },
]

const FEATURES = [
  { n: '01', title: '本地优先', body: '每次改动先落本机，界面立刻响应；同步在后台自己跑，不需要你等。' },
  { n: '02', title: '断网照写', body: '飞机上改十条，落地联网自动对齐。冲突按最后写入收敛，不问你选哪个。' },
  { n: '03', title: '三端同一份', body: 'Web、Windows、Android 读同一套数据与同一套校验规则，不存在「这里能存、那里存不进」。' },
  { n: '04', title: '日历与统计', body: '月历上看一个月的截止日，拖一条到另一格就是改期；统计屏告诉你最近 30 天完成了多少。' },
  { n: '05', title: '日程与提醒', tag: 'Android', body: '安卓上能接系统日历（Nextcloud / CalDAV 经 DAVx⁵ 同步），到点由系统日历提醒 —— Tupor 被杀掉也照响。' },
  { n: '06', title: '番茄钟', body: '25 / 5 / 15 的专注计时，只记完成的轮次，不自动接下一轮。切走半小时回来，读数仍是对的。' },
  { n: '07', title: '按账号隔离', body: '数据只属于你。没有共享、没有指派、没有「别人能看见」这件事。' },
  { n: '08', title: '数据随时带走', body: '一键导出 JSON / Markdown / CSV，导回来的还是同一份 —— 不锁死在任何一家。' },
  { n: '09', title: '桌面托盘与快捷键', tag: 'Windows', body: 'Windows 上关窗不退出，住在托盘里；一个全局快捷键弹出快速添加小窗，记完就关。开机自启是可选项，默认关。' },
  { n: '10', title: '系统分享进来', tag: 'Web · Android', body: '在浏览器或安卓里看到一段文字，用系统「分享」发给 Tupor，确认一次就建成一条任务 —— 不用先打开应用再复制粘贴。' },
  { n: '11', title: '安卓桌面小组件', tag: 'Android', body: '桌面上直接看今天的待办，点一行就跳到那条任务。小组件只读，不在上面勾选 —— 改动仍然只在应用里发生。' },
]

const STEPS = [
  { n: '01', title: '用 WildAccount 登录', body: '和 WildCommunity 共用同一个账号。登录只做两件事：确认你是谁、让你的设备之间对上同一份数据。' },
  { n: '02', title: '照常写你的待办', body: '清单、子任务、截止日、重复规则、标签、提醒。写的时候不用想同步 —— 它发生在你停手的两秒之后。' },
  { n: '03', title: '换设备，接着做', body: '在手机上看今天，在电脑上改清单。两边看到的是同一份，而且都先落本机 —— 网断了也不耽误。' },
]

const APP_URL = 'https://tupor.wildcreator.top'

/**
 * 下载地址：四个都在 2026-12-19 逐个 HEAD 过（200，字节数与 docs/DEPLOYED.md 一致）。
 * 改地址前先再探一次 —— 落地页上放一个死链，比没有下载区更糟。
 */
const DOWNLOADS = [
  {
    key: 'web', title: 'Web',
    body: '浏览器直接用，可装成 PWA，离线也能打开外壳。',
    meta: '无需安装',
    links: [{ label: '打开 tupor.wildcreator.top', href: APP_URL, primary: true }],
  },
  {
    key: 'windows', title: 'Windows 10 / 11',
    body: '安装包走自建更新源；怕安装器折腾的，拿便携 zip 解压即用。',
    meta: '0.1.1 · 安装包 121.6 MB · 便携 154.8 MB',
    links: [
      { label: '下载安装包', href: 'https://tupor.wildcreator.top/releases/Tupor%20Setup%200.1.1.exe', primary: true },
      { label: '便携 zip', href: 'https://tupor.wildcreator.top/download/tupor-portable.zip' },
    ],
  },
  {
    key: 'android', title: 'Android',
    body: '侧载 apk。提醒走端上闹钟与自建推送，不接任何厂商推送 Kit。',
    meta: '0.1.1 · 7.1 MB · 允许「安装未知来源应用」',
    links: [{ label: '下载 apk', href: 'https://tupor.wildcreator.top/download/tupor.apk', primary: true }],
  },
]

export default function Landing() {
  /**
   * 首屏的逐行入场：给 `.hero` 的直接子元素依次加 `.reveal`。
   *
   * 为什么用 JS 而不是 CSS 的 `:nth-child` 延迟：内容是可配置的（上面那几个数组），
   * 写死四个 `nth-child` 规则时，谁把副文拆成两段，第五行就永远不出现。
   * 这里按实际子元素数给 `animation-delay`，且**只对首屏**生效 —— 滚动到下面才出现的
   * 区块不做入场（那是滚动触发动画，本设计明确禁止）。
   */
  const heroRef = useRef(null)
  useEffect(() => {
    const hero = heroRef.current
    if (!hero) return
    // `prefers-reduced-motion` 下不排延迟：CSS 那边已经把 animation 关掉了，
    // 这里再排延迟只会让内容晚出现 —— 对"减少动态"的用户是反效果。
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    Array.from(hero.children).forEach((el, i) => {
      el.classList.add('reveal')
      el.style.animationDelay = `${i * 80}ms`
    })
  }, [])

  return (
    <>
      {/* 装饰层：点阵背景。aria-hidden，纯视觉。 */}
      <div className="bg-dots" aria-hidden="true" />
      <a className="skip" href="#main">跳到主要内容</a>

      <div className="shell">
        <header className="nav">
          <div className="wrap nav-inner">
            <a className="brand" href="#main">
              <span className="brand-mark" aria-hidden="true">T</span>
              <span>Tupor</span>
            </a>
            <nav className="nav-links" aria-label="主导航">
              {NAV.map((x) => <a key={x.href} href={x.href}>{x.label}</a>)}
            </nav>
            <a className="btn btn-primary btn-sm" href={APP_URL}>打开 Tupor</a>
          </div>
        </header>

        <main id="main">
          {/* ---------------------------------------------------------- 首屏 */}
          <section className="hero" aria-labelledby="hero-title">
            <div className="wrap" ref={heroRef}>
              <p className="eyebrow">WildCommunity · 多平台待办</p>
              <h1 id="hero-title">把待办放回它该在的地方。</h1>
              <p className="hero-sub">
                Tupor 是一个按账号隔离的多平台待办：本地优先，断网照写，联网自洽。
                没有协作、没有共享清单 —— 只有你的任务。
              </p>
              <div className="hero-actions">
                <a className="btn btn-primary" href={APP_URL}>打开 Tupor</a>
                <a className="btn btn-ghost" href="#download">下载 Windows / Android</a>
              </div>
              <ul className="hero-facts">
                <li>无需信用卡</li>
                <li>数据随时可导出</li>
                <li>Web · Windows · Android</li>
                <li>当前版本 0.1.1</li>
              </ul>
            </div>
          </section>

          {/* ---------------------------------------------------------- 功能 */}
          <section className="section" id="features" aria-labelledby="features-title">
            <div className="wrap">
              <div className="section-head">
                <h4>功能</h4>
                <h2 id="features-title">该有的都有，不该有的一个都没有。</h2>
                <p>十一件事，每一件都写在产品里、有用例守着 —— 不是规划中的路线图。标了平台的，只在那一端成立。</p>
              </div>
              <div className="grid">
                {FEATURES.map((f) => (
                  <article className="card" key={f.n}>
                    <span className="card-num">{f.n}</span>
                    {f.tag && <span className="card-tag">{f.tag}</span>}
                    <h3>{f.title}</h3>
                    <p>{f.body}</p>
                  </article>
                ))}
              </div>
            </div>
          </section>

          {/* ---------------------------------------------------------- 怎么用 */}
          <section className="section" id="how" aria-labelledby="how-title">
            <div className="wrap">
              <div className="section-head">
                <h4>怎么用</h4>
                <h2 id="how-title">三步，没有第四步。</h2>
              </div>
              <div className="steps">
                {STEPS.map((s) => (
                  <div className="step" key={s.n}>
                    <span className="step-num" aria-hidden="true">{s.n}</span>
                    <div>
                      <h3>{s.title}</h3>
                      <p>{s.body}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </section>

          {/* ---------------------------------------------------------- 隐私 */}
          <section className="section" id="privacy" aria-labelledby="privacy-title">
            <div className="wrap">
              <div className="section-head">
                <h4>隐私</h4>
                <h2 id="privacy-title">没有协作，所以没有旁观者。</h2>
              </div>
              <div className="privacy-body">
                <p>
                  Tupor 从第一行代码起就没有「共享清单」这个概念。没有邀请、没有指派、没有成员列表 ——
                  不是藏起来了，是压根没有做。你的任务只在你自己的账号下，别人拿不到、也看不到。
                </p>
                <p>
                  登出会清空这台设备上的本地库；换一个人登录，看到的是他自己的空白。服务器是你数据的唯一真相源，
                  但它只按账号隔离地存 —— 这也是为什么我们从不把「协作」当卖点：它不存在。
                </p>
              </div>
              <div className="callout">
                <h4>关于导出</h4>
                <p>
                  数据随时可以带走。JSON 里是整行原样，Markdown 按清单分组，CSV 含公式注入防线。
                  导回 Tupor 也认得回来 —— 我们不靠「搬不走」来留住你。
                </p>
              </div>
            </div>
          </section>

          {/* ---------------------------------------------------------- 下载 */}
          <section className="cta" id="download" aria-labelledby="download-title">
            <div className="wrap">
              <h2 id="download-title">三个入口，同一份数据。</h2>
              <p>Web 不用安装，打开就是。Windows 与 Android 从这里拿安装包，登录同一个 WildAccount，看到的待办就是同一份。</p>
              <div className="downloads">
                {DOWNLOADS.map((d) => (
                  <article className="dl-card" key={d.key}>
                    <h3>{d.title}</h3>
                    <p>{d.body}</p>
                    <div className="dl-links">
                      {d.links.map((l) => (
                        <a key={l.href} className={`btn ${l.primary ? 'btn-primary' : 'btn-ghost'}`} href={l.href}>{l.label}</a>
                      ))}
                    </div>
                    <span className="dl-meta">{d.meta}</span>
                  </article>
                ))}
              </div>
              <p className="dl-note">安装包与 apk 都是直接下载，不经过任何应用商店。版本号与服务器上的一致，旧版本不会从这里拿到。</p>
            </div>
          </section>
        </main>

        <footer className="foot">
          <div className="wrap foot-inner">
            <span>© 2026 Tupor · WildCommunity</span>
            <span className="foot-motto">不求有功于社稷，但求无过与本心。</span>
            <div className="foot-links">
              <a href="#features">功能</a>
              <a href="#privacy">隐私</a>
              <a href="#download">下载</a>
              <a href={APP_URL}>打开应用</a>
            </div>
          </div>
        </footer>
      </div>
    </>
  )
}
