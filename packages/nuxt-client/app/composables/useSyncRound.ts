import { computed, reactive, ref, watch } from 'vue'
import { useSyncProgressVisibility } from '~/composables/useSyncProgressVisibility'
import type { SyncState } from '~/utils/syncStatusSummary'

/**
 * 同步轮次的**唯一状态源**：顶部进度线与左下角指示器都只读这一份。
 *
 * 为什么必须共享（而不是各自从 `syncStatuses` 推一遍）：
 * 状态表是**瞬时值**，服务端按源分批抓取时它每批都会翻一次
 * （`syncing` → `idle` → `syncing` …）。两处若各自加自己的延迟/收尾逻辑，就会出现
 * 实测到的矛盾：某一刻顶部还亮着线（它按 5s 收尾窗口仍在「本轮进行中」），
 * 左下角已经报「同步成功」（它读的是瞬时值）。同一个事实，两个说法。
 *
 * 所以把「一轮」这件事收敛到这里：
 *   - `phase`：`idle` / `syncing` / `done`，由延迟 + 收尾窗口压平抖动
 *     （时长与理由见 `useSyncProgressVisibility`）；
 *   - `progress`：本轮进度。批次间隙里沿用上一批的值，不跳 100% 也不跳 0；
 *   - `state`：**与 phase 对齐过的**状态名。phase 还在 syncing 时它绝不会是 success；
 *   - `roundFailed`：这一轮是否带着失败收尾。
 *
 * 生命周期：模块级单例。这不是「全局可变状态的坏味道」—— 它表达的是「当前这个浏览器
 * 会话里正在进行的同步轮次」，天然是唯一的；而 `usePouchDb` 的共享状态本身也是按会话一份。
 * 用模块级而不是 `useState`：两处消费方都只在客户端，模块单例不需要 Nuxt 上下文，
 * 也就让单测可以直接 import 它、而不必构造 nuxtApp。
 */
export interface SyncRoundState {
  /** 压平抖动后的阶段 */
  phase: 'idle' | 'syncing' | 'done'
  /** 本轮进度（0-100）；undefined = 服务端还没给出可用的余量 */
  progress: number | undefined
  /** 与 phase 对齐过的状态名（顶部与底部都读它做文案/配色） */
  state: SyncState
  /** 是否有同步活动（瞬时值，供内部驱动状态机） */
  active: boolean
  /** 用户已暂停 */
  paused: boolean
  /** 本地存储故障说明（非空即熔断） */
  storageError: string | null
  /** 这一轮是否带着失败收尾 */
  roundFailed: boolean
}

/**
 * 共享容器。
 *
 * 用 `reactive` 而不是若干独立 ref：消费方解构时仍能保持响应式
 * （独立 ref 解构出去后再从别处赋新值，读的那一方会盯着旧 ref）。
 */
export const syncRound = reactive<SyncRoundState>({
  phase: 'idle',
  progress: undefined,
  state: 'idle',
  active: false,
  paused: false,
  storageError: null,
  roundFailed: false
})

/**
 * 仅测试用：把容器复位到初始值。
 *
 * 单例跨用例共享状态，不重置会让上一个用例的 phase 泄漏到下一个。
 */
export function resetSyncRoundForTest(): void {
  syncRound.phase = 'idle'
  syncRound.progress = undefined
  syncRound.state = 'idle'
  syncRound.active = false
  syncRound.paused = false
  syncRound.storageError = null
  syncRound.roundFailed = false
}

/**
 * 把「瞬时状态」翻译成「本轮状态」的规则（纯函数，便于单测）。
 *
 * 关键一条：**phase 还在 syncing 时，state 不许是 success**。
 * 那正是两处打架的根源 —— 状态表已经 idle（这批写完了），而这一轮并没有结束
 * （下一批马上就到，只是收尾窗口还没走完）。
 *
 * @param phase 压平后的阶段
 * @param current 状态表算出的瞬时状态
 */
export function settledStateFor(phase: SyncRoundState['phase'], current: SyncState): SyncState {
  if (phase === 'syncing') {
    // 还在这一轮里：失败/暂停/熔断要如实透传（它们本来就不是瞬时抖动），
    // 但「成功」这类「本轮已结束」的结论必须等 phase 也结束。
    //
    // 注意 success / idle 之外还有一个特例：**熔断**。它在 phase 上表现为 syncing
    // （那条线必须立刻出现、常驻），但语义上绝不是「正在拉取」—— 状态名必须保留
    // storage-error，否则指示器会显示转圈图标 + 「暂停同步」，而真正该做的是重置本地缓存。
    if (current === 'success' || current === 'idle') return 'syncing'
    return current
  }
  if (phase === 'done') {
    // 刚结束：保留失败态（否则用户看到的完成提示会盖掉失败），其余归到 success
    return current === 'error' || current === 'storage-error' ? current : 'success'
  }

  // idle（含**出现延迟**那 300ms）：状态表可能已经是 syncing，但这一轮还没被承认 ——
  // 顶部那条线此刻还不出现。若这里也报「正在同步」，就成了「下面说在同步、上面什么都没有」
  // （实测采到过）。延迟期间一律按空闲处理，等 phase 也进 syncing 才一起亮。
  if (current === 'syncing') return 'idle'
  return current
}

/** 供组件读取的只读视图（避免某处顺手改掉共享状态） */
export function useSyncRound() {
  return {
    phase: computed<SyncRoundState['phase']>(() => syncRound.phase),
    progress: computed<number | undefined>(() => syncRound.progress),
    state: computed<SyncState>(() => syncRound.state),
    roundFailed: computed(() => syncRound.roundFailed),
    /** 这一轮是否在进行中（含收尾窗口内） */
    running: computed(() => syncRound.phase === 'syncing'),
    /** 刚结束（对勾/绿线那一段） */
    justFinished: computed(() => syncRound.phase === 'done')
  }
}

export interface SyncRoundSourceOptions {
  /** 是否有同步活动（排队 + 进行中的库数 > 0） */
  active: () => boolean
  /** 用户已暂停 */
  paused: () => boolean
  /** 本地存储故障说明 */
  storageError: () => string | null
  /** 状态表算出的瞬时状态 */
  state: () => SyncState
  /** 状态表算出的瞬时进度（0-100） */
  progress: () => number
  /** 单个正在同步的库的内部进度（undefined = 服务端还没给余量） */
  detailProgress: () => number | undefined
  /** 这一轮是否带着失败 */
  failed: () => boolean
}

/**
 * 驱动共享轮次状态（**必须全应用只实例化一次**）。
 *
 * 由 `SyncProgressBar` 调用 —— 它挂在 app.vue 根部、每个会话恰好一个，正适合当这个
 * 「唯一的写入方」。别在指示器或页面里再调一次：那会起第二组定时器，两套收尾窗口互相
 * 打架（正是这次要消灭的问题）。
 */
export function useSyncRoundSource(options: SyncRoundSourceOptions) {
  /** 状态机的阶段用的是 hidden/syncing/done；共享状态用 idle/syncing/done，这里做一次映射 */
  const { phase: machinePhase } = useSyncProgressVisibility({
    active: () => options.active(),
    muted: () => options.paused(),
    storageError: () => options.storageError()
  })

  /** 映射成共享状态的阶段（hidden → idle） */
  const phase = computed<SyncRoundState['phase']>(() =>
    machinePhase.value === 'hidden' ? 'idle' : machinePhase.value
  )

  /**
   * 轮次进度：带记忆。
   *
   * 批次间隙里 `syncingDetails` 为空、瞬时进度会算成 100 或回到 0 —— 直接透传就是
   * 「30% → 100% → 30%」的抽动。这里只在「这一轮还在跑」时采纳新值，间隙沿用上一批。
   */
  const roundProgress = ref<number | undefined>(undefined)

  /**
   * 采纳一次进度。
   *
   * 只在这一轮里、且**真的有库在跑**时采纳：间隙里 `active` 为假、加权会算成 100% 或 0，
   * 采纳它线就会「40% → 100%/0%」地抽。间隙一律沿用上一批的值。
   *
   * **进度未知时宁可留 undefined，也不填 0**：同步刚启动那一刻服务端还没回 `pending`，
   * 此时加权进度算出来是 0，但它表示的是「不知道」而不是「已经 0%」。
   * 两者在 UI 上必须区分：0 会画成一根空轨道（看起来没有进度），
   * undefined 则画一小截起手长度 + 扫光（看起来是「开始了、正在拉」）。
   */
  function acceptProgress(detail: number | undefined, weighted: number, active: boolean) {
    if (!active) return
    if (typeof detail === 'number') {
      roundProgress.value = detail
      return
    }
    // 库内进度缺失：加权值为 0 时当作「还不知道」，保留 undefined
    if (weighted > 0) roundProgress.value = weighted
  }

  // 阶段切换时决定「清空 / 保留 / 采纳」
  watch(phase, (current) => {
    if (current === 'idle') {
      roundProgress.value = undefined
      return
    }
    // done：保留最后一批的值（完成时线该是满的，见组件里的 fill）
    if (current === 'syncing') {
      acceptProgress(options.detailProgress(), options.progress(), options.active())
    }
  }, { immediate: true })

  // 进度本身单独跟：它比 phase 变得频繁（每批都可能推进几个点），
  // 混进上面那个 watcher 会让「phase 没变就不重算」，进度就卡住不动
  watch([() => options.detailProgress(), () => options.progress(), () => options.active()], ([detail, weighted, active]) => {
    if (phase.value !== 'syncing') return
    acceptProgress(detail, weighted, active)
  }, { immediate: true })

  /**
   * 状态名。
   *
   * 依赖里必须有 `paused` 与 `storageError`：暂停 / 熔断时**状态输入本身可能不变**
   * （状态表说的还是 syncing 或 idle），只靠 `state` 触发的话，watcher 不会重跑，
   * 指示器就会停在上一帧 —— 表现是「点了暂停，图标还转着」。
   *
   * 而且这两者优先于 phase 的通用映射：它们表达的是「同步现在不会推进」，
   * 拿 syncing 去覆盖会让指示器显示转圈图标 + 「暂停同步」，与事实相反。
   */
  /**
   * 状态名。
   *
   * 用**单个 computed** 一次算出，而不是「两个 watch 各写一半」：
   * 两个 watch 在同一个 tick 里是分别触发的，中间存在一帧错位 —— 实测表现为
   * 「顶部那条线还亮着、底部已经报成功」（或反过来）。合并成一个 computed 之后，
   * phase 与 state 永远同时更新，消费者不可能看到中间态。
   *
   * 优先级：熔断 > 暂停 > phase 与瞬时状态的通用映射（见 settledStateFor）。
   */
  const settledState = computed<SyncState>(() => {
    const storageError = options.storageError()
    if (storageError) return 'storage-error'
    if (options.paused()) return 'paused'
    return settledStateFor(phase.value, options.state())
  })

  watch(
    [phase, settledState, () => options.failed(), roundProgress],
    ([current, state, failed, progress]) => {
      // 一次性写齐：读的人不会看到「新 phase + 旧 state」的组合
      syncRound.phase = current
      syncRound.state = state
      syncRound.roundFailed = failed
      syncRound.progress = progress
    },
    { immediate: true }
  )

  watch([() => options.active(), () => options.paused(), () => options.storageError()], ([active, paused, error]) => {
    syncRound.active = active
    syncRound.paused = paused
    syncRound.storageError = error
  }, { immediate: true })

  return { phase }
}
