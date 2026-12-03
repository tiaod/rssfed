<script setup lang="ts">
/**
 * 全局同步进度条：贴在视口最顶上的一条 2px 线，同步中随进度生长。
 *
 * **零文字**。这一版是四次迭代的结果，前几版的毛病都记在这儿：
 *   1. 「居中大胶囊」——漂在屏幕正中央，压着导航栏标题与动作区之间，挡视野；
 *   2. 「右上角小字」——看着轻了，实则**盖在导航栏的动作按钮上**（实测文字 x=428，
 *      而「全部标记已读」「更多」两个按钮占 x=354~484），既是布局冲突也谈不上优雅；
 *   3. 「左下角圆环」——满圈旋转与静止像素一致，「还在动」根本看不出来。
 *
 * 所以文字全部撤掉：进度用线的**长度**表达，位置用前端的**光点**表达。精确百分比、
 * 云端体积、剩余时间这些「想细看时」的信息全在左下角指示器的弹层里。
 *
 * **它同时是本会话里同步轮次状态的唯一写入方**（见 useSyncRound）：组件挂在 app.vue 根部、
 * 每个会话恰好一个，正适合驱动那份共享状态。左下角指示器读同一份，两处因此不可能再打架。
 */
import { computed } from 'vue'
import { usePouchDb } from '~/composables/usePouchDb'
import { useSyncRound, useSyncRoundSource } from '~/composables/useSyncRound'
import { summarizeSyncStatuses } from '~/utils/syncStatusSummary'

const pouch = usePouchDb()

/** 本地存储故障说明（非空即熔断） */
const storageError = computed(() => pouch.storageBroken.value)

/**
 * 汇总同步状态：与左下角指示器共用同一个纯函数，
 * 避免顶部与指示器对「进度是多少」给出两套说法。
 */
const summary = computed(() => summarizeSyncStatuses(pouch.syncStatuses, {
  paused: pouch.paused.value,
  storageError: pouch.storageBroken.value
}))

/**
 * 驱动共享轮次状态（全应用唯一写入方）。
 *
 * 传进去的都是「瞬时值」，压平抖动、记进度、对齐状态名全在 useSyncRound 里做 ——
 * 这样左下角指示器不必各写一份，也就不会出现「顶部还在同步、底部已报成功」。
 */
useSyncRoundSource({
  active: () => summary.value.remaining > 0,
  paused: () => pouch.paused.value,
  storageError: () => pouch.storageBroken.value,
  state: () => summary.value.state,
  progress: () => summary.value.progress,
  detailProgress: () => summary.value.syncingDetails[0]?.progress,
  failed: () => summary.value.errorCount > 0
})

const { phase, progress, justFinished, roundFailed } = useSyncRound()

/** 线此刻该不该出现（同步中与完成态都算） */
const visible = computed(() => phase.value !== 'idle')

const isDone = computed(() => justFinished.value)

/**
 * 线长（0-100）。完成态给满格。
 *
 * **进度未知时不能给 0**：同步刚启动那一刻（服务端还没回 `pending`）`progress` 是
 * undefined，画成 0 就是屏幕上只有一根淡轨道 —— 用户看到的是「没有显示进度」。
 * 这一段按一个很短的起手长度画（8%），配合扫光，读起来是「开始了，正在拉」。
 */
const UNKNOWN_PROGRESS_MIN = 8

const fill = computed(() => {
  if (storageError.value) return 100
  if (isDone.value) return 100
  const p = progress.value
  if (typeof p !== 'number') return UNKNOWN_PROGRESS_MIN
  // 已知进度但还很小（刚起步）：也不让它细到看不见
  return Math.max(UNKNOWN_PROGRESS_MIN, p)
})

/**
 * 满格但未收尾：最后一批 + checkpoint 还在路上。
 * 这一段线是静止的，不叠东西就与「卡死」一模一样。
 */
const atFullButWorking = computed(() =>
  !isDone.value && !storageError.value && fill.value >= 100
)

/**
 * 进度未知（服务端还没给余量）。
 *
 * 这一段线长是固定的一小截，而且它是**猜的**，所以不能让前端光点跟着它走 ——
 * 光点停在一个不动的位置，看起来反而像卡住。改用扫光表达「在动」。
 */
const progressUnknown = computed(() =>
  !isDone.value && !storageError.value && typeof progress.value !== 'number'
)

/**
 * 线的配色：**跟着站点主题色走**。
 *
 * 先前这里用的是固定的 `--ui-success` 绿，理由是「主题色在深色背景上看不见」。
 * 那个判断只对了一半：本站在 dark 下 `--ui-primary` 派生成一档灰蓝
 * （实测 sRGB 约 `(73, 78, 97)`），对页面底色的对比度 **2.16** —— 确实偏弱，
 * 但远没到看不见。拿语义绿顶上去的后果是全站主色是蓝、唯独进度条是绿，与主题割裂。
 *
 * 所以现在是「**认主题色，但把它提亮到这条 2px 细线看得清的程度**」：
 *   - 上游取 `--ui-primary`（管理员可配，与全站一致）；
 *   - 与白色混一点点，把 2.16 的对比度抬上去；
 *   - 用 `color-mix` 而不是写死色值 —— 管理员换主题色时这条线自动跟着变。
 *   - 失败 / 熔断仍用语义色：那两种状态的含义不该被主题色覆盖。
 *
 * 为什么不用 Tailwind 的 `text-primary` 类：那套工具类不生成
 * `color: var(--ui-primary)`，写上去会静默落到当前文字色上（实测整条线变灰）。
 */
const toneVar = computed(() => {
  if (storageError.value) return 'var(--ui-error)'
  if (isDone.value && roundFailed.value) return 'var(--ui-warning)'
  return 'color-mix(in oklab, var(--ui-primary) 72%, white)'
})

/**
 * 给读屏的播报：只有收尾这种「一口气说完」的状态才进 live region。
 * 百分比每批都在变，逐条播报只会刷屏。
 */
const announcement = computed(() => {
  if (storageError.value) return '本地缓存写入失败，同步已暂停'
  if (!isDone.value) return ''
  return roundFailed.value ? '同步未完成' : '同步完成'
})
</script>

<template>
  <div
    class="sync-progress fixed inset-x-0 top-0 z-[100] pointer-events-none"
    :class="{ 'sync-progress--visible': visible }"
    :style="{ '--sync-tone': toneVar }"
    :aria-hidden="visible ? 'false' : 'true'"
  >
    <!--
      轨道与线沿必须**同级**，不能把线沿套在轨道里面。
      轨道的淡是靠 opacity 做的，而 opacity 会作用到整棵子树 —— 线沿一旦成为它的子元素，
      就会被一起压到 15%，整条线看上去几乎不存在（这正是「看不到进度」的成因）。
    -->
    <div class="relative h-[2px] w-full">
      <!-- 轨道：给这条线一个「能长满」的暗示，够淡才不会变成一根灰条 -->
      <div class="sync-progress-track absolute inset-0" />
      <!--
        线沿：用 scaleX 而不是 width 做动画 —— transform 走合成器线程，
        改 width 每批都要重算布局。
      -->
      <div
        class="sync-progress-fill absolute inset-0 origin-left"
        :style="{ transform: `scaleX(${fill / 100})` }"
      />
    </div>

    <!--
      前端光点：示意「推进到这儿」。它不是必须的（线长已经说明了进度），
      但一颗跟随的柔光能把这根 2px 的线从「进度条」变成「在流动」。

      宽度 40px，用 translateX(-100%) 向左展开、垫在已走过的线上：
      若用 `left: 100%` + 居中，它的一半会探出视口右侧（实测 overflow 到 520px / 视口 500px）。
    -->
    <div
      v-if="!isDone && !storageError && !atFullButWorking && !progressUnknown"
      class="sync-progress-head absolute top-0 h-[2px]"
      :style="{ left: `${fill}%` }"
      aria-hidden="true"
    />

    <!-- 满格但未收尾：扫一道光，说明它还在动。收尾后扫光消失（静止的满格才叫做完了） -->
    <div
      v-if="atFullButWorking || progressUnknown"
      class="sync-progress-sheen absolute inset-x-0 top-0 h-[2px] overflow-hidden"
      aria-hidden="true"
    >
      <div class="sync-progress-sheen__beam h-full w-1/3" />
    </div>

    <!-- 读屏播报单独一路：这条线是纯视觉的装饰，百分比每批都变，不该被逐条念出来 -->
    <span
      class="sr-only"
      role="status"
      aria-live="polite"
    >{{ announcement }}</span>
  </div>
</template>

<style scoped>
/*
 * 显隐全靠透明度：贴在最顶上的这一条不能直接增删节点（硬切就是「闪一下」），
 * 也不能用 <Transition> —— 它的离场靠过渡结束事件（内核是 requestAnimationFrame），
 * 窗口失焦 / 后台标签页 / 降频时 rAF 不派发，元素会卡在 leave 态既不消失也摘不掉（实测过）。
 */
.sync-progress {
  opacity: 0;
  transition: opacity 220ms ease;
}

.sync-progress--visible {
  opacity: 1;
}

/*
 * 配色由根节点上的 --sync-tone 决定（见脚本里的 toneVar），一条线一个色。
 * 轨道靠透明度压淡，而不是另取一个 --ui-text-dimmed —— 那样淡色主题下会偏色。
 *
 * **轨道与线沿是同级元素**（见模板注释）：这里用 opacity 压淡，一旦线沿是它的子元素，
 * 整条线会被一起压到 15%，看上去等于没有。
 */
.sync-progress-track {
  background-color: var(--sync-tone);
  opacity: 0.18;
}

.sync-progress-fill {
  background-color: var(--sync-tone);
  /* 批次之间会跳几个百分点，给一点过渡就不至于一顿一顿 */
  transition: transform 320ms cubic-bezier(0.4, 0, 0.2, 1);
}

/*
 * 光点：一段柔光跟着线沿走，宽度 40px 但**向左**展开（translateX(-100%)），
 * 于是它垫在已走过的这一段线后面，永远不会探出右边界。
 * 用渐变而不是加一个圆点：2px 细线上，一个实心圆会像毛刺，一段渐隐的光更像「流动」。
 */
.sync-progress-head {
  width: 40px;
  transform: translateX(-100%);
  background: linear-gradient(90deg, transparent, var(--sync-tone));
  filter: blur(0.5px);
  opacity: 0.85;
}

/*
 * 满格扫光：一道光带从左扫到右，循环。
 * 用 transform 而不是动 left：合成器线程就能跑，不触发布局。
 * 光带用「页面底色」而不是白色：扫光要在深色 / 浅色两种主题下都成立。
 */
.sync-progress-sheen__beam {
  background: linear-gradient(90deg, transparent, var(--ui-bg) 50%, transparent);
  animation: sync-progress-sheen 1.4s ease-in-out infinite;
}

@keyframes sync-progress-sheen {
  from {
    transform: translateX(-100%);
  }

  to {
    transform: translateX(400%);
  }
}

/* 尊重系统的「减少动态效果」：去掉扫光与光点，只留线本身 */
@media (prefers-reduced-motion: reduce) {
  .sync-progress-fill {
    transition: none;
  }

  .sync-progress-head {
    display: none;
  }

  .sync-progress-sheen__beam {
    animation: none;
  }
}
</style>
