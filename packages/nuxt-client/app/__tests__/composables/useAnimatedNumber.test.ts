import { describe, it, expect, afterEach, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useAnimatedNumber } from '../../composables/useAnimatedNumber'

/**
 * 数字过渡（useAnimatedNumber）。
 *
 * 钉住三条口径：
 *   1. 从 0 起步不数 —— 提示条刚露面时报的是这一批的总数，先盯着「0 条」数上去没信息量；
 *   2. 往回走不数 —— 点「查看」后归零，数着退回去像是撤销了什么；
 *   3. 中途换目标从**当前显示值**接着走 —— 同步一批接一批，回跳就露馅了。
 *
 * 帧是自己逐帧推的；系统「减少动态效果」在这套断言里默认不生效（happy-dom 的
 * matchMedia 恒为 false），需要它生效时按用例单独 stub。
 */

/**
 * 接管 requestAnimationFrame 与时钟：每推一帧把假时钟往前 16ms。
 *
 * **Date 必须一起假**：`useTransition` 用 `Date.now()` 算进度（不是 rAF 传进来的时间戳），
 * 只假 performance 的话时钟不动，进度永远是 0、数字一步都不走。
 */
function controlFrames() {
  const pending = new Map<number, FrameRequestCallback>()
  let next = 1
  vi.useFakeTimers({ toFake: ['performance', 'Date'] })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    pending.set(next, cb)
    return next++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    pending.delete(id)
  })
  return {
    /** 推一帧；本帧的回调会在内部再排一帧，调用方自己决定推多少帧 */
    step() {
      const entry = pending.entries().next()
      if (entry.done) return
      const [id, cb] = entry.value
      pending.delete(id)
      vi.advanceTimersByTime(16)
      cb(Date.now())
    },
    steps(count: number) {
      for (let i = 0; i < count; i++) this.step()
    },
    get pendingCount() {
      return pending.size
    }
  }
}

let scope: ReturnType<typeof effectScope> | undefined

afterEach(() => {
  scope?.stop()
  scope = undefined
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** 在 effect scope 里跑（composable 用 onScopeDispose 收尾），返回到期的停止方法 */
function run(source: () => number, options: Parameters<typeof useAnimatedNumber>[1] = {}) {
  scope = effectScope()
  const result = scope.run(() => useAnimatedNumber(source, options))!
  return result
}

describe('useAnimatedNumber', () => {
  it('初始值就是目标值：挂载那一刻不先数一遍', () => {
    const shown = run(() => 42)

    expect(shown.value).toBe(42)
  })

  it('从 0 起步直接落到目标值，不数中间过程', async () => {
    const frames = controlFrames()
    const count = ref(0)
    const shown = run(() => count.value)

    count.value = 20
    await nextTick()

    expect(shown.value).toBe(20)
    expect(frames.pendingCount).toBe(0)
  })

  it('条数变多时按帧数上去：中途确实是中间值，收尾精确落到目标', async () => {
    const frames = controlFrames()
    const count = ref(10)
    const shown = run(() => count.value, { duration: 480 })

    count.value = 30
    await nextTick()

    // 第一帧缓动刚开始，还远没到 30
    frames.step()
    expect(shown.value).toBeGreaterThan(10)
    expect(shown.value).toBeLessThan(30)

    // 走到半程：应落在中段，而不是一步到位
    frames.steps(14)
    expect(shown.value).toBeGreaterThan(10)
    expect(shown.value).toBeLessThan(30)

    // 推满时长（480ms ≈ 30 帧）后收尾落到精确值
    frames.steps(40)
    expect(shown.value).toBe(30)
    expect(frames.pendingCount).toBe(0)
  })

  it('中途换目标从当前显示值接着走，不回跳也不重来', async () => {
    const frames = controlFrames()
    const count = ref(10)
    const shown = run(() => count.value, { duration: 480 })

    count.value = 30
    await nextTick()
    frames.steps(5)
    const midway = shown.value
    expect(midway).toBeGreaterThan(10)
    expect(midway).toBeLessThan(30)

    // 第二批到：目标改成 60。新一轮必须从 midway 起（新起会掉回 30 之前，回跳就露馅了）
    count.value = 60
    await nextTick()

    expect(shown.value).toBeGreaterThanOrEqual(midway)
    frames.step()
    expect(shown.value).toBeGreaterThanOrEqual(midway)
    expect(shown.value).toBeLessThan(60)

    frames.steps(40)
    expect(shown.value).toBe(60)
  })

  it('往回走直接落位：不数着退回去', async () => {
    const frames = controlFrames()
    const count = ref(30)
    const shown = run(() => count.value)

    count.value = 0
    await nextTick()

    expect(shown.value).toBe(0)
    expect(frames.pendingCount).toBe(0)
  })

  it('系统要求减少动态效果时直接落位', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false
    }))
    const frames = controlFrames()
    const count = ref(10)
    const shown = run(() => count.value)

    count.value = 30
    await nextTick()

    expect(shown.value).toBe(30)
    expect(frames.pendingCount).toBe(0)
  })

  it('disabled 时直接落位（加载态下不需要数字在动）', async () => {
    const frames = controlFrames()
    const count = ref(10)
    const disabled = ref(true)
    const shown = run(() => count.value, { disabled: () => disabled.value })

    count.value = 30
    await nextTick()

    expect(shown.value).toBe(30)
    expect(frames.pendingCount).toBe(0)
  })

  /**
   * scope 销毁（组件卸载）后过渡必须停下。
   *
   * 口径是「不再往前走」，而不是「待执行的那一帧被取消」：VueUse 收尾时把内部 id 一加，
   * 已经排好的那一帧**仍会跑一次**，跑进来看到 abort 为真就直接 resolve、不再排新帧。
   * 所以最后一步是「最多多跑一帧，然后停在原地」。
   */
  it('scope 销毁后过渡停下：不再排新帧，显示值不再往前走', async () => {
    const frames = controlFrames()
    const count = ref(10)
    const shown = run(() => count.value, { duration: 480 })

    count.value = 30
    await nextTick()
    frames.step()
    const midway = shown.value
    expect(midway).toBeGreaterThan(10)

    scope!.stop()

    // 已排好的那一帧最多再跑一次就收尾，之后没有新帧
    frames.steps(2)
    expect(frames.pendingCount).toBe(0)
    const settled = shown.value

    // 时钟再往后推也纹丝不动：没有帧在推它了
    frames.steps(40)
    expect(shown.value).toBe(settled)
  })
})
