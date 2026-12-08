import { computed, toValue, watch } from 'vue'
import type { ComputedRef, MaybeRefOrGetter } from 'vue'
import { TransitionPresets, usePreferredReducedMotion, useTransition } from '@vueuse/core'

/**
 * 把「跳变的数字」变成「数着走的数字」。
 *
 * 逐帧推值这件事用 VueUse 的 `useTransition`，不自己写 rAF 循环：它同时也管好了
 * 「中途换目标时从**当前输出**接着走」（同步一批接一批，回跳就露馅）和随 scope 收尾。
 *
 * 这里只补三件它不管的事：
 *   1. 取整 —— 默认 lerp 会给出 12.7，插进文案就是「已同步 12.7 条」；
 *   2. 缓动 —— 默认线性，改用项目通用的 easeOutCubic（末尾那几十条是给人看清结果的）；
 *   3. 什么时候不该数 —— 见下面的时长计算，全部压成 `duration: 0`。
 *
 * **不用 `useTransition` 的 `disabled` 选项**：它为真时直接返回 source，但关回去时内部
 * 的输出 ref 还停在禁用那一刻的值（只有「变成禁用」会同步一次），数字会先闪回旧值。
 * 时长给 0 走的是同一条过渡路径，输出当场对齐到目标，没有这个状态残留。
 */

/** 一段过渡的默认时长（毫秒）：长到能看出在数，短到不用等它数完才看清结果 */
const DEFAULT_DURATION = 520

export interface UseAnimatedNumberOptions {
  /** 一段过渡的时长（毫秒），默认 520；想更克制就调小 */
  duration?: MaybeRefOrGetter<number>
  /** 额外禁用动画（系统的「减少动态效果」已自动算在内） */
  disabled?: MaybeRefOrGetter<boolean>
}

/**
 * `source` 是目标值，返回「此刻该显示的值」（整数，可直接插进文案）。
 */
export function useAnimatedNumber(
  source: MaybeRefOrGetter<number>,
  options: UseAnimatedNumberOptions = {}
): ComputedRef<number> {
  const target = computed(() => Math.max(0, Math.round(toValue(source))))

  /**
   * 上一个目标值：认出「从 0 起跳」与「往回走」用。
   *
   * 不能靠 `source` 的旧值（`watch` 拿得到，但这里是交给 `useTransition` 自己 watch 的），
   * 也不能读 `useTransition` 的当前输出——那会让时长每帧都重算。所以自己记一份：下面的
   * watch 必须注册在 `useTransition` **之后**，才会在它那一轮跑完之后更新。
   */
  let previous = target.value

  const reduced = usePreferredReducedMotion()

  const duration = computed(() => {
    const to = target.value
    // 服务端没有 rAF：`useTransition` 会停在过渡中途不落地，直接给 0 让它当场对齐
    if (typeof window === 'undefined') return 0
    if (toValue(options.disabled) === true || reduced.value === 'reduce') return 0
    // 从 0 起跳（提示条刚露面报的就是这一批的总数）、往回走（点「查看」后归零）都不数：
    // 前者让用户先盯着一个 0 数上去毫无信息量，后者数着退回去像在撤销什么
    if (previous === 0 || to < previous) return 0
    return toValue(options.duration) ?? DEFAULT_DURATION
  })

  const shown = useTransition(target, {
    duration,
    easing: TransitionPresets.easeOutCubic,
    interpolation: (from: number, to: number, t: number) => Math.round(from + (to - from) * t)
  })

  watch(target, (to) => {
    previous = to
  })

  return computed(() => shown.value)
}
