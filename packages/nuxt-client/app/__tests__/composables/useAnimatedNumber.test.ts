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

/** 接管 requestAnimationFrame：每推一帧把假时钟往前 16ms，缓动按 dt 走才动得起来 */
function controlFrames() {
  const pending = new Map<number, FrameRequestCallback>()
  let next = 1
  vi.useFakeTimers({ toFake: ['performance'] })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    pending.set(next, cb)
    return next++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    pending.delete(id)
  })
  return {
    /** 推一帧；本帧的回调可能在回调里再排一帧，循环推到没有待执行的为止 */
    step() {
      const entry = pending.entries().next()
      if (entry.done) return
      const [id, cb] = entry.value
      pending.delete(id)
      vi.advanceTimersByTime(16)
      cb(performance.now())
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

  it('scope 销毁后不再推帧（回调不能在拆掉的组件上继续改状态）', async () => {
    const frames = controlFrames()
    const count = ref(10)
    const shown = run(() => count.value, { duration: 480 })

    count.value = 30
    await nextTick()
    frames.step()
    const midway = shown.value

    scope!.stop()

    // 停掉时连带作废待执行的那一帧：没有新帧排进来
    expect(frames.pendingCount).toBe(0)
    frames.steps(30)
    expect(shown.value).toBe(midway)
  })
})
