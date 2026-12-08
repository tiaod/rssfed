import { computed, onScopeDispose, ref, toValue, watch } from 'vue'
import type { ComputedRef, MaybeRefOrGetter } from 'vue'
import { usePreferredReducedMotion } from '@vueuse/core'

/**
 * 把「跳变的数字」变成「数着走的数字」。
 *
 * 同步是按批落库的：这一批 10 条、下一批 20 条，「已同步 N 条」就一直 10 → 20 地硬切，
 * 看不出中间还有一段过程。这里按帧把显示值推向目标值，中途来新目标就从**当前显示值**接着走
 * （不回跳、不重来），所以连续几批接踵而来时是一条连续的曲线。
 *
 * **右值都靠 watch 推，不在渲染时算**：显示值是一个 ref，模板读它即可 —— 别在模板里写
 * 插值表达式那套「算到哪儿了」的写法，那会把动画状态塞进渲染函数，每次重渲染都从头开始。
 *
 * 三种情况直接落位、一个像素都不动：
 *   - 系统要求减少动态效果（`prefers-reduced-motion: reduce`）；
 *   - 从 0 起步：提示条刚露面时报的是这一批的总数，让用户先盯着一个「0 条」数上去毫无信息量；
 *   - 往回走：目前只发生在点「查看」后归零，数着退回去反倒让人以为在撤销什么。
 *
 * 缓动用 easeOutCubic（先快后慢）：末尾那几十条是给人看清「到了多少」的，线性收尾会让最后
 * 一下显得很生硬。
 */

/** 缓出：t=0 → 0，t=1 → 1，前段快、后段慢 */
function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3
}

/** 一段过渡的默认时长（毫秒）：长到能看出在数，短到不会让用户等它数完才看清结果 */
const DEFAULT_DURATION = 520

export interface UseAnimatedNumberOptions {
  /** 一段过渡的时长（毫秒），默认 520；想更克制就调小 */
  duration?: MaybeRefOrGetter<number>
  /** 额外禁用动画（系统的「减少动态效果」已经自动算在内） */
  disabled?: MaybeRefOrGetter<boolean>
}

/**
 * `source` 是目标值，返回的是「此刻该显示的值」。
 *
 * 返回值是整数（四舍五入到整条），调用方可以直接插进文案里，不必自己再取整。
 */
export function useAnimatedNumber(
  source: MaybeRefOrGetter<number>,
  options: UseAnimatedNumberOptions = {}
): ComputedRef<number> {
  const target = () => Math.max(0, Math.round(toValue(source)))
  const shown = ref(target())
  let frame = 0

  function stop() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
  }

  const reduced = usePreferredReducedMotion()
  const disabled = computed(() => toValue(options.disabled) === true || reduced.value === 'reduce')

  watch([target, disabled], ([to, off]) => {
    // 先停下上一段：它正在往一个已经作废的目标走，接着跑会和新目标抢每一帧的显示值
    stop()
    const from = shown.value
    if (to === from) return

    const duration = toValue(options.duration) ?? DEFAULT_DURATION
    const canAnimate = typeof requestAnimationFrame === 'function'
    if (off || from === 0 || to < from || duration <= 0 || !canAnimate) {
      shown.value = to
      return
    }

    const startedAt = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - startedAt) / duration)
      if (t >= 1) {
        frame = 0
        // 收尾必须落到精确的目标值：最后一帧的缓动值可能差零点几，不补这一下会停在 19/20
        shown.value = to
        return
      }
      shown.value = Math.round(from + (to - from) * easeOutCubic(t))
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  })

  // 组件卸载 / scope 销毁时把最后一帧作废，别让回调在已经拆掉的组件上继续改 ref
  onScopeDispose(stop)

  return computed(() => shown.value)
}
