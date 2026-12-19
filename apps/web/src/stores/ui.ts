import { ref } from 'vue'

/**
 * 界面自身的状态（与数据无关的那几格）：目前是「抽屉里在编辑哪一行」。
 *
 * 为什么是 **id** 而不是 `Task` 快照（R38-4，与 R37-4 同源）：装配层的写入是
 * 「校验 → 落库 → 就地合并」（R33-9），`patchTask` 之后 `state.tasks` 里那一格是**新对象**。
 * 存快照的抽屉会一直拿着保存之前那一份，而 core 的 LWW 与别的设备的写入随时在换那一格 ——
 * 抽屉里显示的就是过期内容。存 id、每次从 store 里取，抽屉看到的才是库里那一行现在的样子。
 *
 * 也不走正文那条 `RouterView v-slot` + 逐层 `emit('open')` 往上传的路（R38-4）：
 * 视图与 `TaskList` 的 `emit('open', task)` 契约不动（Task 26/27 的用例守着它），只是消费方
 * 从「一路传到 App」换成「落到这个 store」。
 */
export const editingId = ref<string | null>(null)

/**
 * 键位表浮层开没开（Task 36 之后 P4 的快捷键那一格）。
 *
 * 放在 `ui.ts` 而不是 `AppShell` 的局部 ref：开它的入口是挂在 `document` 上的那条全局按键监听，
 * 读它的是外壳与设置页两处 —— 局部状态要么得逐层传，要么就得再来一个事件总线。
 */
export const showHelp = ref(false)

/** 关掉键位表：`false` 归位必须真发生，否则下次进外壳就顶着一屏没人要的浮层。 */
export function closeHelp(): void {
  showHelp.value = false
}

/**
 * 「下一次有快速添加输入口出现时，把焦点交给它」这一格请求。
 *
 * 为什么用请求而不是"跳完再找元素聚焦"：今日视图上的输入口不是路由一跳就有的 —— 视图自己要先
 * `ensureInboxList()`（落点清单还没建好时它显示的是那句「正在准备收集箱…」），
 * 所以 `push` 之后立刻 `querySelector` 有相当概率什么都找不到，现场就是"按 n 没反应"。
 * 轮询等待等于把这一键的成败交给渲染时序；登记一笔请求则由输入口**挂载的那一刻**自己兑现，
 * 视图花多久都追得上。
 */
export const pendingFocusAdd = ref(false)

/** 按 `n` 时登记这一笔。 */
export function requestFocusAdd(): void {
  pendingFocusAdd.value = true
}

/** 输入口挂载时取走：只有登记过的那一次会聚焦，取完就归位（第二次挂载不该莫名抢焦点）。 */
export function takeFocusAdd(): boolean {
  if (!pendingFocusAdd.value) return false
  pendingFocusAdd.value = false
  return true
}

/** 打开抽屉：只交回 id，内容归 store。 */
export function openEditor(id: string): void {
  editingId.value = id
}

/** 关抽屉：`editingId` 必须真的归 null，否则下次进外壳就开着一行历史任务。 */
export function closeEditor(): void {
  editingId.value = null
}

/**
 * 「刚从桌面小组件上点进来的那一行任务」的标记位（Task 26c / `tupor://task/<id>` 的落地形状）。
 *
 * 与 `editingId` 同一个理由住在这里而不是各视图：**行只有一颗**（`TaskRow.vue`），
 * 今日/收集箱/清单/搜索/回收站共用它 —— 逐视图各画一份高亮就是五份真相。
 * 存 id 不存快照（R38-4 同条）：行内容随时会被别的设备的写入换掉，标记钉的是身份不是样子。
 */
export const highlightedTaskId = ref<string | null>(null)

/** 标出/取消标出那一行：传 `null` 是归位（用例与装配层的失败路径都要能把它关掉）。 */
export function highlightTask(id: string | null): void {
  highlightedTaskId.value = id
}

/**
 * 桌面快速添加小窗递进来的一行文字（P2 Task 12）。
 *
 * 与 `pendingFocusAdd` 同一族纪律：**登记一笔请求，由能兑现它的那一层取走**。小窗提交时主窗口可能
 * 还没切到今日屏、甚至输入口还没挂载（收集箱载体在 `ensureInboxList()` 里建），当场 `querySelector`
 * 有相当概率什么都没找到。这里只存文本，`QuickAdd.vue` 挂载/切换时取走并提交。
 */
export const pendingQuickAddText = ref<string | null>(null)

/** 主进程那一侧递来一行文字时登记（装配层调用；空串不登记）。 */
export function queueQuickAdd(text: string): void {
  const one = text.trim()
  if (one === '') return
  pendingQuickAddText.value = one
}

/** 输入口取走这一笔：取完归位，第二次挂载不会重复提交同一句。 */
export function takeQuickAdd(): string | null {
  const one = pendingQuickAddText.value
  pendingQuickAddText.value = null
  return one
}
