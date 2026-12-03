import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import SyncProgressBar from '../../components/SyncProgressBar.vue'
import { resetSyncRoundForTest } from '../../composables/useSyncRound'
import {
  SYNC_PROGRESS_SHOW_DELAY_MS,
  SYNC_PROGRESS_SETTLE_MS,
  SYNC_PROGRESS_DONE_HOLD_MS
} from '../../composables/useSyncProgressVisibility'

/**
 * 顶部同步进度条的展示口径。
 *
 * **这一版零文字**：前两版分别是「居中大胶囊」（挡视野）与「右上角小字」（实测盖在导航栏
 * 的动作按钮上，x=428 撞上占 x=354~484 的按钮组 —— 布局冲突，光调样式治不好）。
 * 所以这里断言的重点不是文案，而是：
 *   - 进度用线的**长度**表达（scaleX）；
 *   - 位置用前端**光点**表达；
 *   - 屏幕上**没有任何文字**（除了 sr-only 的播报）。
 */

const H = vi.hoisted(() => ({
  /**
   * 同步状态表（响应式）。由 mock 工厂写进来；用例原地替换内容 ——
   * 容器引用必须保持不变，组件订阅的是这一个对象。
   */
  statuses: null as Record<string, Record<string, unknown>> | null,
  paused: null as { value: boolean } | null,
  storageBroken: null as { value: string | null } | null
}))

vi.mock('~/composables/usePouchDb', async () => {
  const { reactive: r, ref: rf } = await import('vue')
  return {
    usePouchDb: () => ({
      syncStatuses: (H.statuses ??= r({})),
      paused: (H.paused ??= rf(false) as unknown as { value: boolean }),
      storageBroken: (H.storageBroken ??= rf(null) as unknown as { value: string | null })
    })
  }
})

/**
 * 已挂载的组件。
 *
 * 共享的轮次状态是**模块级单例**：上一个用例的组件若还挂着，它的 watcher 会继续往那份状态里
 * 写，下一个用例读到的就是别人的残留（实测「没有同步活动时不渲染」因此假红）。
 * 所以每个用例结束都显式卸载 —— 组件卸载时 onScopeDispose 会顺手清掉定时器。
 */
let mounted: ReturnType<typeof mount>[] = []

function mountBar() {
  const wrapper = mount(SyncProgressBar)
  mounted.push(wrapper)
  return wrapper
}

type Wrapper = ReturnType<typeof mountBar>

/**
 * 进度条此刻是否可见。
 *
 * 组件是常驻节点 + 切 class（不用 `<Transition>`：离场依赖动画帧，降频窗口里摘不掉，
 * 见组件注释），所以「可见」等于根节点带着 --visible。
 */
function isVisible(wrapper: Wrapper) {
  return wrapper.find('.sync-progress').classes().includes('sync-progress--visible')
}

/** 线沿的 scaleX（0~1），即「画到几成」 */
function fillRatio(wrapper: Wrapper) {
  const style = wrapper.find('.sync-progress-fill').attributes('style') ?? ''
  const m = style.match(/scaleX\(([\d.]+)\)/)
  return m ? Number(m[1]) : null
}

/** 前端光点定位的百分比 */
function headLeft(wrapper: Wrapper) {
  const style = wrapper.find('.sync-progress-head').attributes('style') ?? ''
  const m = style.match(/left:\s*([\d.]+)%/)
  return m ? Number(m[1]) : null
}

/**
 * 屏幕上肉眼可见的文字。
 *
 * 只取**叶子节点**：父元素的 `text()` 会把 sr-only 子元素的文本一并拼进来，
 * 那正是读屏播报区（不占位、不显示），不该算进「看得见」。
 */
function visibleText(wrapper: Wrapper) {
  return wrapper
    .findAll('span,div')
    .filter(el => !el.classes().includes('sr-only') && el.element.children.length === 0)
    .map(el => el.text())
    .join('')
    .trim()
}

/**
 * 组件的配色档（根节点上的 --sync-tone 变量）。
 *
 * 用 CSS 变量而不是 Tailwind 的 `text-primary` 类：后者不会生成
 * `color: var(--ui-primary)`（主题色在 Nuxt UI 里是 --ui-* 变量），写上去会静默落成
 * 当前文字色 —— 实测浅色主题下整条线是灰的。
 */
/** 进度线用的主题色（提亮后的 --ui-primary） */
const THEME_TONE = 'color-mix(in oklab, var(--ui-primary) 72%, white)'

function tone(wrapper: Wrapper) {
  const style = wrapper.find('.sync-progress').attributes('style') ?? ''
  const m = style.match(/--sync-tone:\s*([^;]+)/)
  return m ? m[1]!.trim() : null
}

/**
 * 整份替换同步状态表，并把这次变化刷进 DOM。
 *
 * 容器引用必须保持不变：组件订阅的是这一个响应式对象，换成新对象它就再也收不到更新。
 */
async function setStatuses(next: Record<string, Record<string, unknown>>) {
  const table = H.statuses!
  for (const key of Object.keys(table)) Reflect.deleteProperty(table, key)
  Object.assign(table, next)
  await nextTick()
}

/** 推进假定时器并让 Vue 把状态变化刷进 DOM */
function advance(ms: number) {
  return vi.advanceTimersByTimeAsync(ms)
}

beforeEach(() => {
  vi.useFakeTimers()
  // 共享的轮次状态是模块级单例：不重置会让上一个用例的 phase 泄漏进来
  resetSyncRoundForTest()
  // 每个用例一份新的响应式容器；mock 工厂里的 `??=` 会原样复用它们
  H.statuses = reactive<Record<string, Record<string, unknown>>>({})
  H.paused = ref(false)
  H.storageBroken = ref<string | null>(null)
})

afterEach(() => {
  for (const wrapper of mounted) wrapper.unmount()
  mounted = []
  vi.useRealTimers()
})

describe('SyncProgressBar（顶部进度条）', () => {
  it('没有同步活动时不渲染', () => {
    const wrapper = mountBar()
    expect(isVisible(wrapper)).toBe(false)
  })

  /**
   * 这一条是「右上角小字」那一版的根因回归：文字会盖住导航栏的动作按钮。
   * 现在的规则是**屏幕上不出现任何会占位的文字**，进度只由线的长度表达。
   */
  it('屏幕上没有任何可见文字：进度只由线的长度表达', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 50 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    // 可见文本为空（sr-only 的播报区不算：它不占位、也不显示）
    expect(visibleText(wrapper)).toBe('')
  })

  it('进行中的库按库内进度加权：拉到一半时线长一半，光点落在同一个位置', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 50 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    expect(fillRatio(wrapper)).toBeCloseTo(0.5, 2)
    expect(headLeft(wrapper)).toBe(50)
    expect(tone(wrapper)).toBe(THEME_TONE)
  })

  /**
   * 光点宽度是 40px：若用 `left: 100%` + 居中，它的一半会探出视口右侧
   * （实测 overflow 到 520px / 视口 500px）。现在向外层 left + 内层 translateX(-100%)，
   * 光点向左展开、垫在已走过的线上，永远不会出界。
   */
  it('光点始终垫在已走过的线内，不探出右边界', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 50 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    const headStyle = wrapper.find('.sync-progress-head').attributes('style') ?? ''
    // 定位只用 left（不叠 translateX(-50%)），宽度靠 CSS 的 translateX(-100%) 向左展开
    expect(headStyle).toContain('left: 50%')
    expect(headStyle).not.toContain('translateX(-50%)')
  })

  /**
   * **轨道不能把线沿包在里面**。
   *
   * 轨道的淡是靠 `opacity: 0.18` 做的，而 opacity 作用于整棵子树 —— 线沿一旦成为它的子元素，
   * 就会被一起压到 18%，整条线在深色背景上几乎看不见（线上表现就是「没有显示进度」，
   * 以及「加载完也没有一条满的线」）。只断言「有背景色」抓不到这个 bug，必须断言**结构**。
   */
  it('轨道与线沿是同级元素：轨道的 opacity 不会把线沿一起压暗', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 60 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    const track = wrapper.find('.sync-progress-track')
    const fill = wrapper.find('.sync-progress-fill')
    expect(track.exists()).toBe(true)
    expect(fill.exists()).toBe(true)
    // 关键：线沿不是轨道的后代
    expect(track.element.contains(fill.element)).toBe(false)
  })

  /**
   * 同步刚启动那一刻，服务端还没回 `pending` —— progress 是 undefined。
   * 把它画成 0 就是「屏幕上只有一根淡轨道」，用户看到的就是**没有进度**
   * （线上实测：409ms~1602ms 这段线在屏幕上但宽度为 0）。
   */
  it('进度未知时画一小截起手长度，而不是 0', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    const ratio = fillRatio(wrapper)
    expect(ratio).toBeGreaterThan(0)
    expect(ratio).toBeLessThan(1)
    // 这段是猜的，所以靠扫光表达「在动」，而不是让光点停在一个假位置
    expect(wrapper.find('.sync-progress-head').exists()).toBe(false)
    expect(wrapper.find('.sync-progress-sheen').exists()).toBe(true)
  })

  /**
   * 满格之后光点必须收起来：它停在最右端不动，看起来像卡住，
   * 而此时真正该表达「还在动」的是扫光。
   */
  it('满格未收尾时收起光点、只留扫光', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 100 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    expect(wrapper.find('.sync-progress-head').exists()).toBe(false)
    expect(wrapper.find('.sync-progress-sheen').exists()).toBe(true)
  })

  it('出现延迟内就结束的那次一次都不闪', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 20 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS - 1)
    expect(isVisible(wrapper)).toBe(false)

    // 批次之间的空隙：还在延迟窗口里就收回去，线始终没出现过
    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1 } })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS * 4)
    expect(isVisible(wrapper)).toBe(false)
  })

  it('批次之间的短暂空隙不会闪：收尾窗口内又有内容进来就继续长', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 30 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(isVisible(wrapper)).toBe(true)
    expect(fillRatio(wrapper)).toBeCloseTo(0.3, 2)

    // 逐条同步的典型形态：写完一批就 idle，下一批落库前一直空着
    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1 } })
    await advance(SYNC_PROGRESS_SETTLE_MS / 2)
    // 空隙里沿用上一批的进度，不许跳到 100%
    expect(fillRatio(wrapper)).toBeCloseTo(0.3, 2)

    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 1, progress: 60 } })
    await advance(10)
    expect(fillRatio(wrapper)).toBeCloseTo(0.6, 2)
  })

  it('收尾窗口比实测的批次空隙(4.2s)更宽：那一轮不会中途跳成完成态', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 30 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    // 真机量到的空隙：4.2 秒后又来一批
    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1 } })
    await advance(4200)
    expect(tone(wrapper)).toBe(THEME_TONE)

    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 2, progress: 50 } })
    await advance(100)
    expect(fillRatio(wrapper)).toBeCloseTo(0.5, 2)
  })

  it('同步完成后线变绿满格、光点收起，停留几秒再淡出', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 80 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(wrapper.find('.sync-progress-head').exists()).toBe(true)

    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1, lastSyncedAt: '2026-12-02T12:00:00.000Z' } })
    await advance(SYNC_PROGRESS_SETTLE_MS)

    expect(tone(wrapper)).toBe(THEME_TONE)
    expect(fillRatio(wrapper)).toBe(1)
    // 完成态不再需要光点：线已经满格，留着会像还在跑
    expect(wrapper.find('.sync-progress-head').exists()).toBe(false)

    // 停留期结束前一直在，之后才消失
    await advance(SYNC_PROGRESS_DONE_HOLD_MS - 1)
    expect(isVisible(wrapper)).toBe(true)
    await advance(1)
    expect(isVisible(wrapper)).toBe(false)
  })

  it('进度条一旦出现，从出现到消失至少几秒（不会被下一批立刻顶掉）', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 10 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(isVisible(wrapper)).toBe(true)

    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1 } })
    // 收尾窗口 + 完成停留，这段时间里它一直在
    await advance(SYNC_PROGRESS_SETTLE_MS + SYNC_PROGRESS_DONE_HOLD_MS - 1)
    expect(isVisible(wrapper)).toBe(true)
  })

  it('停在完成态时下一批又到了：直接切回同步中，中间不经过一次隐藏', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 40 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1 } })
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(tone(wrapper)).toBe(THEME_TONE)

    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 1, progress: 70 } })
    await advance(10)
    expect(tone(wrapper)).toBe(THEME_TONE)
    expect(fillRatio(wrapper)).toBeCloseTo(0.7, 2)
    // 完成态的停留定时器已被取消，不会在几秒后把进度条收掉
    await advance(SYNC_PROGRESS_DONE_HOLD_MS)
    expect(isVisible(wrapper)).toBe(true)
  })

  it('用户暂停同步：立刻收起，且不谎称「完成」', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 40 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(isVisible(wrapper)).toBe(true)

    H.paused!.value = true
    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1 } })
    await advance(10)
    expect(isVisible(wrapper)).toBe(false)

    // 恢复后下一批进来：重新按出现延迟亮起
    H.paused!.value = false
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 1, progress: 50 } })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(fillRatio(wrapper)).toBeCloseTo(0.5, 2)
  })

  it('没有 progress 的库按 0 计：完成的库满格、进行中的库不虚报', async () => {
    await setStatuses({
      a: { feedId: 'a', status: 'idle', version: 1 },
      b: { feedId: 'b', status: 'syncing', version: 0 }
    })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(fillRatio(wrapper)).toBeCloseTo(0.5, 2)
  })

  /**
   * 满格但未收尾：这一段最容易读错。线铺满整宽后就静止了，与「卡住」没有区别，
   * 所以要有一道扫光把「还在动」说出来 —— 而收尾后的满格必须是静止的。
   */
  it('100% 但未收尾：叠一道扫光，让「还在动」看得见', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 100 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    expect(fillRatio(wrapper)).toBe(1)
    expect(wrapper.find('.sync-progress-sheen').exists()).toBe(true)
  })

  it('收尾之后满格是静止的：扫光消失（否则「做完了」还在动）', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 100 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(wrapper.find('.sync-progress-sheen').exists()).toBe(true)

    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1, lastSyncedAt: new Date().toISOString() } })
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(wrapper.find('.sync-progress-sheen').exists()).toBe(false)
  })

  it('正常进度里没有扫光（那是满格分支专用的）', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 42 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(wrapper.find('.sync-progress-sheen').exists()).toBe(false)
  })

  /**
   * 配色必须跟站点主题色走：全站主色是蓝、唯独进度条是绿，就是与主题割裂。
   * 之前的实现固定用 `--ui-success` 就是这个问题（线上看得很明显）。
   */
  it('同步中 / 成功完成都用主题色（提亮版），不是语义绿', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 50 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(tone(wrapper)).toBe(THEME_TONE)

    await setStatuses({ a: { feedId: 'a', status: 'idle', version: 1, lastSyncedAt: new Date().toISOString() } })
    await advance(SYNC_PROGRESS_SETTLE_MS)
    // 完成态也是主题色：线本来就该是同一个色，只是停住
    expect(tone(wrapper)).toBe(THEME_TONE)
  })

  /**
   * 提亮的意义：原始 --ui-primary 在深色背景上对比度只有约 2.16，2px 细线看不清。
   * 与白色混一点点把对比度抬上去，同时色相不变（仍是主题色的那一支）。
   */
  it('主题色是提亮的：色值里带 color-mix 与白色', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 50 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    const value = tone(wrapper) ?? ''
    expect(value).toContain('color-mix')
    expect(value).toContain('var(--ui-primary)')
    expect(value).toContain('white')
  })

  it('这一轮带着失败收尾：线转警示色，不夸成成功绿', async () => {
    await setStatuses({ a: { feedId: 'a', status: 'syncing', version: 0, progress: 50 } })
    const wrapper = mountBar()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    await setStatuses({ a: { feedId: 'a', status: 'error', version: 0, error: '请求超时' } })
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(tone(wrapper)).toBe('var(--ui-warning)')
  })

  it('本地存储故障：线常驻（不走出现延迟、不会自己消失）并转 error 色', async () => {
    H.storageBroken!.value = '本地缓存写入失败（存储空间不足或数据库已损坏）'
    const wrapper = mountBar()
    // 与延迟无关：挂上就在
    expect(isVisible(wrapper)).toBe(true)
    expect(tone(wrapper)).toBe('var(--ui-error)')

    await advance(SYNC_PROGRESS_SHOW_DELAY_MS + SYNC_PROGRESS_SETTLE_MS + SYNC_PROGRESS_DONE_HOLD_MS)
    expect(isVisible(wrapper)).toBe(true)
  })

  /** 故障原因与「重置本地缓存」在左下角弹层里，这条线只负责表态「有故障」 */
  it('故障态不在顶部写原因（那会重新变成压在导航栏上的一行字）', async () => {
    H.storageBroken!.value = '本地缓存写入失败（存储空间不足或数据库已损坏）'
    const wrapper = mountBar()
    expect(visibleText(wrapper)).toBe('')
    // 但读屏能听到
    expect(wrapper.find('.sr-only').text()).toContain('本地缓存写入失败')
  })
})
