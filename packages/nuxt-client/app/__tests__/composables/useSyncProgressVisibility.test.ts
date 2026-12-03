import { describe, it, expect, afterEach, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import {
  SYNC_PROGRESS_SHOW_DELAY_MS,
  SYNC_PROGRESS_SETTLE_MS,
  SYNC_PROGRESS_DONE_HOLD_MS,
  useSyncProgressVisibility
} from '../../composables/useSyncProgressVisibility'

/**
 * 顶部进度条的显隐状态机（纯时序，不涉及 DOM）。
 *
 * 要压的抖：服务端逐条抓取 → live 复制不停在 syncing / idle 之间翻 → 进度条一下一下地闪。
 * 三段时间把它压平：出现延迟、收尾窗口、「同步完成」停留。
 *
 * 旁路两条：暂停（muted）立即收起且不放完成；熔断（storageError）常驻、不走延迟。
 */

/** 推进假定时器（连同 Vue 的调度） */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

afterEach(() => {
  vi.useRealTimers()
})

/** 在独立作用域里建一份状态机，方便测完整体销毁（定时器随之清掉） */
function setup(options: { active?: boolean, paused?: boolean, storageError?: string | null } = {}) {
  vi.useFakeTimers()
  const active = ref(options.active ?? false)
  const paused = ref(options.paused ?? false)
  const storageError = ref<string | null>(options.storageError ?? null)
  const scope = effectScope()
  const state = scope.run(() => useSyncProgressVisibility({
    active,
    // 暂停与熔断在组件里是「取值函数」（toValue 才认），这里同样传 getter
    muted: () => paused.value,
    storageError: () => storageError.value
  }))!
  return { ...state, active, paused, storageError, scope }
}

describe('useSyncProgressVisibility', () => {
  it('没有任何活动时是隐藏的', () => {
    const { phase, visible } = setup()
    expect(phase.value).toBe('hidden')
    expect(visible.value).toBe(false)
  })

  it('活动要持续到出现延迟才显示', async () => {
    const { active, visible } = setup()
    active.value = true
    await nextTick()
    expect(visible.value).toBe(false)

    await advance(SYNC_PROGRESS_SHOW_DELAY_MS - 1)
    expect(visible.value).toBe(false)
    await advance(1)
    expect(visible.value).toBe(true)
  })

  it('延迟窗口内结束：一次都不显示（这就是「闪一下」的来源）', async () => {
    const { active, visible } = setup()
    active.value = true
    await nextTick()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS - 50)

    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS * 3)
    expect(visible.value).toBe(false)
  })

  it('收尾窗口内又有活动：保持「同步中」，不落到完成态', async () => {
    const { active, phase } = setup({ active: true })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(phase.value).toBe('syncing')

    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS - 1)
    expect(phase.value).toBe('syncing')

    // 窗口未满就来了下一批
    active.value = true
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(phase.value).toBe('syncing')

    // 收尾计时是被重置过的：从这里再空满一个窗口才结束
    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS - 1)
    expect(phase.value).toBe('syncing')
    await advance(1)
    expect(phase.value).toBe('done')
  })

  it('收尾窗口必须比实测的批次空隙(4.2s)更宽', async () => {
    // 真机量到一轮里两次「恢复」之间的空隙是 4.2s：窗口比它短就只是把快闪换成慢闪
    expect(SYNC_PROGRESS_SETTLE_MS).toBeGreaterThan(4200)

    const { active, phase } = setup({ active: true })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    active.value = false
    await nextTick()
    await advance(4200)
    expect(phase.value).toBe('syncing')

    active.value = true
    await nextTick()
    await advance(100)
    expect(phase.value).toBe('syncing')
  })

  it('确认结束后停在「完成」几秒，再隐藏', async () => {
    const { active, phase, visible } = setup({ active: true })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)

    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(phase.value).toBe('done')
    expect(visible.value).toBe(true)

    await advance(SYNC_PROGRESS_DONE_HOLD_MS - 1)
    expect(visible.value).toBe(true)
    await advance(1)
    expect(phase.value).toBe('hidden')
  })

  it('完成后又动了：直接切回同步中，不经过隐藏（顶部不闪）', async () => {
    const { active, phase } = setup({ active: true })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(phase.value).toBe('done')

    active.value = true
    await nextTick()
    expect(phase.value).toBe('syncing')
    // 停留定时器必须被取消：否则它会在几秒后把重新开始的这一轮收掉
    await advance(SYNC_PROGRESS_DONE_HOLD_MS)
    expect(phase.value).toBe('syncing')
  })

  it('用户暂停：立即收起，且不报完成', async () => {
    const { active, paused, phase } = setup({ active: true })
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(phase.value).toBe('syncing')

    paused.value = true
    await nextTick()
    expect(phase.value).toBe('hidden')

    // 暂停期间收尾窗口走完也不许冒「同步完成」
    active.value = false
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS + SYNC_PROGRESS_DONE_HOLD_MS)
    expect(phase.value).toBe('hidden')

    // 恢复后重新按出现延迟亮起
    paused.value = false
    active.value = true
    await nextTick()
    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(phase.value).toBe('syncing')
  })

  it('本地存储故障：立刻显示、常驻，且不参与收尾', async () => {
    const { storageError, phase } = setup()
    storageError.value = '本地缓存写入失败'
    await nextTick()
    // 不走出现延迟：熔断必须立刻被看到
    expect(phase.value).toBe('syncing')

    await advance(SYNC_PROGRESS_SHOW_DELAY_MS + SYNC_PROGRESS_SETTLE_MS + SYNC_PROGRESS_DONE_HOLD_MS)
    expect(phase.value).toBe('syncing')

    storageError.value = null
    await nextTick()
    await advance(SYNC_PROGRESS_SETTLE_MS)
    expect(phase.value).toBe('done')
  })

  it('销毁时清掉所有定时器：卸载后不再改状态', async () => {
    const { active, phase, scope } = setup()
    active.value = true
    await nextTick()
    scope.stop()

    await advance(SYNC_PROGRESS_SHOW_DELAY_MS)
    expect(phase.value).toBe('hidden')
  })
})
