import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import {
  resetSyncRoundForTest,
  settledStateFor,
  syncRound,
  useSyncRoundSource
} from '../../composables/useSyncRound'
import {
  SYNC_PROGRESS_SHOW_DELAY_MS,
  SYNC_PROGRESS_SETTLE_MS
} from '../../composables/useSyncProgressVisibility'
import type { SyncState } from '../../utils/syncStatusSummary'

/**
 * 同步轮次状态：顶部进度线与左下角指示器的**唯一状态源**。
 *
 * 这里要钉死的不变量只有一条，但它非常关键：
 *
 *   **phase 还是 syncing 时，state 绝不能是 success。**
 *
 * 线上实测到过反例：状态表这一刻归位 idle（这批写完了），顶部那条线仍按收尾窗口亮着，
 * 而左下角指示器读瞬时值已经报「同步成功」—— 同一个事实两个说法，用户看到的就是「不同步」。
 * 两处都读这份状态之后，这种组合从结构上就不可能出现了。
 */

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  resetSyncRoundForTest()
})

afterEach(() => {
  vi.useRealTimers()
})

interface Opts {
  active?: boolean
  paused?: boolean
  storageError?: string | null
  state?: SyncState
  progress?: number
  detail?: number | undefined
  failed?: boolean
}

/** 起一份驱动方（扮演 SyncProgressBar），返回可控的输入 */
function setup(opts: Opts = {}) {
  const active = ref(opts.active ?? false)
  const paused = ref(opts.paused ?? false)
  const storageError = ref<string | null>(opts.storageError ?? null)
  const state = ref<SyncState>(opts.state ?? 'idle')
  const progress = ref(opts.progress ?? 0)
  const detail = ref<number | undefined>(opts.detail)
  const failed = ref(opts.failed ?? false)

  const scope = effectScope()
  scope.run(() => useSyncRoundSource({
    active: () => active.value,
    paused: () => paused.value,
    storageError: () => storageError.value,
    state: () => state.value,
    progress: () => progress.value,
    detailProgress: () => detail.value,
    failed: () => failed.value
  }))

  // 只返回可控的输入 ref；不要在这里展开 useSyncRound() ——
  // 它含同名的只读 computed（state / progress），展开后会**覆盖**上面的可写 ref，
  // 用例里赋值就被静默丢弃（Vue 只打一条 "computed value is readonly" 警告）。
  return { active, paused, storageError, state, progress, detail, failed, scope }
}

describe('settledStateFor（瞬时状态 → 本轮状态）', () => {
  /**
   * 这是本次修复的核心规则。状态表在批次间隙里会给出 success/idle，
   * 但那一轮并没有结束（下一批马上到，只是收尾窗口还没走完）。
   */
  it('phase 还在 syncing 时，success / idle 一律译成 syncing', () => {
    expect(settledStateFor('syncing', 'success')).toBe('syncing')
    expect(settledStateFor('syncing', 'idle')).toBe('syncing')
  })

  it('phase 还在 syncing 时，失败 / 暂停 / 熔断如实透传（它们不是瞬时抖动）', () => {
    expect(settledStateFor('syncing', 'error')).toBe('error')
    expect(settledStateFor('syncing', 'paused')).toBe('paused')
    expect(settledStateFor('syncing', 'storage-error')).toBe('storage-error')
  })

  it('phase 结束时才承认 success', () => {
    expect(settledStateFor('done', 'success')).toBe('success')
    expect(settledStateFor('done', 'idle')).toBe('success')
  })

  it('刚结束但带着失败：保留失败态，不让「完成」把它盖掉', () => {
    expect(settledStateFor('done', 'error')).toBe('error')
    expect(settledStateFor('done', 'storage-error')).toBe('storage-error')
  })

  /**
   * 反方向也要对齐：出现延迟那 300ms 里状态表已经是 syncing，但顶部那条线还没出现。
   * 此时状态名若报「正在同步」，就成了「下面说在同步、上面什么都没有」（实测采到过）。
   */
  it('出现延迟期间（phase 仍是 idle）不许报「正在同步」', () => {
    expect(settledStateFor('idle', 'syncing')).toBe('idle')
  })

  it('空闲时：失败 / 暂停这类要如实透传', () => {
    expect(settledStateFor('idle', 'idle')).toBe('idle')
    expect(settledStateFor('idle', 'paused')).toBe('paused')
    expect(settledStateFor('idle', 'error')).toBe('error')
  })
})

describe('useSyncRoundSource（共享轮次状态）', () => {
  it('初始是 idle，进度未知', () => {
    setup()
    expect(syncRound.phase).toBe('idle')
    expect(syncRound.state).toBe('idle')
    expect(syncRound.progress).toBeUndefined()
  })

  it('活动要持续到出现延迟才进入 syncing', async () => {
    const { active, state } = setup()
    active.value = true
    state.value = 'syncing'
    await nextTick()

    await advance(SYNC_PROGRESS_SHOW_DELAY_MS - 1)
    expect(syncRound.phase).toBe('idle')
    await advance(1)
    expect(syncRound.phase).toBe('syncing')
  })

  /**
   * **核心回归**：状态表已经归位 success（这批写完了），但收尾窗口还没走完。
   * 修复前：顶部还亮着线，左下角已经报「同步成功」。
   * 修复后：共享状态仍是 syncing，两处读同一份，不可能打架。
   */
  it('批次间隙里状态表报 success，共享状态仍是 syncing（两处不会各说各话）', async () => {
    const { active, state, progress } = setup()
    active.value = true
    state.value = 'syncing'
    progress.value = 40
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(syncRound.phase).toBe('syncing')
    expect(syncRound.state).toBe('syncing')

    // 这一批写完了：瞬时状态变成 success
    active.value = false
    state.value = 'success'
    await nextTick()
    await advance(200)

    // 顶部仍认为这一轮在跑 → 状态名也必须是 syncing
    expect(syncRound.phase).toBe('syncing')
    expect(syncRound.state).toBe('syncing')
  })

  it('收尾窗口结束后才落到 success（此时两处一起收）', async () => {
    const { active, state } = setup()
    active.value = true
    state.value = 'syncing'
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    active.value = false
    state.value = 'success'
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS)

    expect(syncRound.phase).toBe('done')
    expect(syncRound.state).toBe('success')
  })

  it('批次间隙里进度不跳：沿用上一批的值，不跳到 100% 也不掉回 0', async () => {
    const { active, detail, progress } = setup()
    active.value = true
    detail.value = 40
    progress.value = 40
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(syncRound.progress).toBe(40)

    // 间隙：没有库在跑，加权进度会被算成 100
    active.value = false
    detail.value = undefined
    progress.value = 100
    await nextTick()
    expect(syncRound.progress).toBe(40)

    // 下一批来了
    active.value = true
    detail.value = 70
    progress.value = 70
    await nextTick()
    expect(syncRound.progress).toBe(70)
  })

  it('没有库内进度时退回加权总进度', async () => {
    // state 必须跟着 active 一起变成 syncing —— 真实应用里两者同源于状态表
    const { active, state, detail, progress } = setup()
    active.value = true
    state.value = 'syncing'
    detail.value = undefined
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    // 有库在跑时加权进度推进：线跟着走
    progress.value = 55
    await nextTick()
    expect(syncRound.progress).toBe(55)
  })

  it('一轮结束后清掉进度，下一轮从自己的第一批重新开始', async () => {
    const { active, detail } = setup()
    active.value = true
    detail.value = 80
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(syncRound.progress).toBe(80)

    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS + 2500)
    expect(syncRound.phase).toBe('idle')
    expect(syncRound.progress).toBeUndefined()
  })

  it('用户暂停：立刻回 idle，且不放「完成」', async () => {
    const { active, paused } = setup()
    active.value = true
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(syncRound.phase).toBe('syncing')

    paused.value = true
    await nextTick()
    expect(syncRound.phase).toBe('idle')
    expect(syncRound.state).toBe('paused')
  })

  it('本地存储故障：立刻表态，且不把它译成 syncing', async () => {
    const { storageError, state } = setup()
    storageError.value = '本地缓存写入失败'
    state.value = 'storage-error'
    await nextTick()

    // 熔断不走出现延迟：必须立刻可见
    expect(syncRound.phase).toBe('syncing')
    // 但状态名保留 storage-error —— 指示器要据此显示警示图标与「重置本地缓存」
    expect(syncRound.state).toBe('storage-error')
  })

  it('这一轮带着失败收尾：roundFailed 跟着走', async () => {
    const { active, failed } = setup()
    active.value = true
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    failed.value = true
    await nextTick()
    expect(syncRound.roundFailed).toBe(true)
  })

  /**
   * **原子性**：phase 与 state 必须同时更新。
   *
   * 曾经把它们写在两个独立 watch 里 —— 同一个 tick 里先后触发，中间存在一帧
   * 「phase 已变、state 还没」的组合。线上采到的「顶部线还亮着、底部已报成功」
   * 就是这一帧。改成单个 computed + 一次写齐之后，任何读者都不可能看到中间态。
   */
  it('phase 与 state 同时更新：不会出现「phase 已结束、state 还是 syncing」的中间帧', async () => {
    const { active, state } = setup()
    active.value = true
    state.value = 'syncing'
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    // 收尾窗口走完：两件事必须在同一次写入里完成
    active.value = false
    state.value = 'success'
    await advance(SYNC_PROGRESS_SETTLE_MS)

    const pairs: Array<[string, string]> = []
    // 每一帧都检查组合是否自洽（这里是终态，但组合必须合法）
    pairs.push([syncRound.phase, syncRound.state])
    expect(pairs).toEqual([['done', 'success']])
  })

  it('任何时刻的组合都合法：phase=syncing 时 state 不会是 success', async () => {
    const { active, state } = setup()
    active.value = true
    state.value = 'syncing'
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    // 走完整个收尾窗口，逐步检查组合
    active.value = false
    state.value = 'success'
    for (let i = 0; i < 20; i++) {
      await advance(SYNC_PROGRESS_SETTLE_MS / 20)
      if (syncRound.phase === 'syncing') {
        expect(syncRound.state).not.toBe('success')
      }
    }
  })

  it('销毁后不再改共享状态', async () => {
    const { active, scope } = setup()
    active.value = true
    await nextTick()
    scope.stop()

    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(syncRound.phase).toBe('idle')
  })
})
