import { computed, onScopeDispose, ref, toValue, watch } from 'vue'
import type { MaybeRefOrGetter } from 'vue'

/**
 * 顶部全局同步进度条的显隐状态机。
 *
 * 为什么不直接「有同步活动就显示、没活动就隐藏」：客户端是 live 复制，服务端逐条抓、逐条
 * 写进用户库，复制于是不停在 `syncing` / `idle` 之间跳 —— 直接绑定就是顶部一下一下地闪。
 * 三段时间把这种抖动压平：
 *
 *   - `showDelayMs`：活动持续到这个时长才让进度条出现，几百毫秒就结束的同步一次都不闪；
 *   - `settleMs`：活动消失后先等这么久，批次之间那点空隙不算「这一轮结束」；
 *   - `doneHoldMs`：确认结束后停在「同步完成」这么久再消失 —— 用户得看得见它做完。
 *
 * **settleMs 是按实测定的**：服务端按源分批抓取，写完一批就 paused，下一批落库前一直空着。
 * 真机量到一轮里两次恢复之间的空隙是 **4.2s**，所以窗口取它的一倍以上，否则只是把几十毫秒的
 * 快闪换成几秒一次的慢闪。
 *
 * **muted（用户暂停同步）**：暂停是用户主动让同步停下，不是「做完」，所以直接隐藏、
 * 也不放「同步完成」——否则暂停按钮按下去会先夸一句完成。
 */
export type SyncProgressPhase = 'hidden' | 'syncing' | 'done'

/** 活动持续多久才让进度条出现（压掉「点一下几百毫秒就完」的那种闪） */
export const SYNC_PROGRESS_SHOW_DELAY_MS = 300

/**
 * 活动消失后等多久才认定这一轮结束。
 *
 * 见头注释：真机量到的批次空隙是 4.2s，窗口必须比它宽。5s 留出服务端偶发慢一轮的余量，
 * 又不会让「真的结束了」等太久（这一段里进度条停在满格 + 「即将完成」文案上）。
 */
export const SYNC_PROGRESS_SETTLE_MS = 5000

/** 确认结束后的「同步完成」停留时长：既要让人看见，又不能一直挂在顶上 */
export const SYNC_PROGRESS_DONE_HOLD_MS = 2500

export interface SyncProgressVisibilityOptions {
  /** 是否有同步活动（排队 + 进行中的库数 > 0） */
  active: MaybeRefOrGetter<boolean>
  /** 用户已暂停同步：立即隐藏，且不放「同步完成」（暂停不是这一轮做完了） */
  muted?: MaybeRefOrGetter<boolean | undefined>
  /**
   * 本地存储故障说明（非空即熔断）。它不走延迟与收尾：故障必须立刻可见、并且常驻，
   * 此时唯一有效的动作是重置本地缓存（见 utils/syncStatusSummary 的状态优先级）。
   */
  storageError?: MaybeRefOrGetter<string | null | undefined>
  /** 覆盖默认时长，测试用 */
  showDelayMs?: number
  settleMs?: number
  doneHoldMs?: number
}

export function useSyncProgressVisibility(options: SyncProgressVisibilityOptions) {
  const showDelayMs = options.showDelayMs ?? SYNC_PROGRESS_SHOW_DELAY_MS
  const settleMs = options.settleMs ?? SYNC_PROGRESS_SETTLE_MS
  const doneHoldMs = options.doneHoldMs ?? SYNC_PROGRESS_DONE_HOLD_MS

  const phase = ref<SyncProgressPhase>('hidden')

  /** 存储故障：常驻，不参与延迟/收尾 */
  const sticky = computed(() => !!toValue(options.storageError))
  /** 用户暂停：一切收起 */
  const muted = computed(() => !!toValue(options.muted))
  const busy = computed(() => toValue(options.active))

  let showTimer: ReturnType<typeof setTimeout> | null = null
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null

  function clear(timer: ReturnType<typeof setTimeout> | null) {
    if (timer) clearTimeout(timer)
    return null
  }

  function clearAll() {
    showTimer = clear(showTimer)
    settleTimer = clear(settleTimer)
    holdTimer = clear(holdTimer)
  }

  /** 有活动：取消一切收尾，回到（或保持在）「正在同步」 */
  function startRound() {
    settleTimer = clear(settleTimer)
    holdTimer = clear(holdTimer)
    if (phase.value === 'syncing') return
    if (phase.value === 'done') {
      // 停在完成态时下一批又到了（服务端还在抓）：直接切回同步中，
      // 这样不经过一次「隐藏 → 再出现」，顶部不会闪。
      phase.value = 'syncing'
      return
    }
    // 熔断是常驻状态，不值得用出现延迟换「少闪一下」
    if (sticky.value) {
      phase.value = 'syncing'
      return
    }
    // 已经在出现延迟窗口里了：不重复排期
    if (showTimer) return
    showTimer = setTimeout(() => {
      showTimer = null
      phase.value = 'syncing'
    }, showDelayMs)
  }

  /** 活动没了：还在延迟窗口里就直接作废（一次都不闪），否则进入收尾等待 */
  function endRound() {
    if (showTimer) {
      showTimer = clear(showTimer)
      return
    }
    if (phase.value !== 'syncing') return
    settleTimer = clear(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      // 窗口内又有批次进来（定时器与 watch 的先后顺序不影响判断：看真值）
      if (busy.value || sticky.value) return
      phase.value = 'done'
      holdTimer = setTimeout(() => {
        holdTimer = null
        phase.value = 'hidden'
      }, doneHoldMs)
    }, settleMs)
  }

  watch([busy, sticky, muted], ([on, broken, quiet]) => {
    if (quiet) {
      clearAll()
      phase.value = 'hidden'
      return
    }
    if (on || broken) startRound()
    else endRound()
  }, { immediate: true })

  // onScopeDispose 而不是 onBeforeUnmount：组件的生命周期本身就是一个 scope，
  // 两者在组件里等价，但前者在组件外的 effectScope 里也能生效（单测即如此）
  onScopeDispose(clearAll)

  return {
    phase,
    /** 进度条此刻该不该在屏幕上（同步中与完成态都算） */
    visible: computed(() => phase.value !== 'hidden')
  }
}
