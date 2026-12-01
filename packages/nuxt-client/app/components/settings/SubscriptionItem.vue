<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { FeedSubscriptionItem, FeedStatus } from '~/types/rss'
import { usePouchDb } from '~/composables/usePouchDb'
import { describeErrorHistory, fetchErrorAdvice } from '~/utils/fetchErrorHint'

const props = defineProps<{
  subscription: FeedSubscriptionItem
  /** 这一条正在重试抓取：按钮转圈兼防连点（由列表统一管，见 SubscriptionManager） */
  retrying?: boolean
}>()
const emit = defineEmits<{
  remove: []
  edit: []
  retry: []
}>()

// feed 图标：本地缓存（AVIF 附件 blob）优先，回退订阅文档里的原始 URL
const iconSrc = ref<string | undefined>(props.subscription.image)
onMounted(async () => {
  const url = await usePouchDb().getFeedImageUrl(props.subscription.feedId, props.subscription.image)
  if (url) iconSrc.value = url
})

/**
 * 状态徽标。
 *
 * `size` 用 `sm` 而不是 `xs`：Nuxt UI v4 的 `xs` 字面是 `text-[8px]`，`sm` 是 `text-[10px]`，
 * 汉字在 8px 下基本读不出来（截图里「错误」「活跃」就是这个观感）。10px 仍小于正文，
 * 但配 `py-1 px-1.5` 的内边距足以呼吸。
 */
const statusMeta: Record<FeedStatus, { label: string, color: 'success' | 'neutral' | 'error', icon: string }> = {
  active: { label: '活跃', color: 'success', icon: 'i-lucide-circle-check' },
  paused: { label: '已暂停', color: 'neutral', icon: 'i-lucide-circle-pause' },
  error: { label: '错误', color: 'error', icon: 'i-lucide-circle-alert' }
}

/** 相对时间显示（中文） */
function timeAgo(iso?: string): string {
  if (!iso) return '从未抓取'
  const diff = Date.now() - new Date(iso).getTime()
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

/**
 * 事实 → 「这是什么 + 该怎么办」。
 *
 * 分类与措辞全在本组件这一侧完成（见 utils/fetchErrorHint）：服务端只给原始错误
 * 与几个结构化字段。好处是**任何没被覆盖的错误，原文都还能一字不改地摆出来**。
 */
const advice = computed(() => fetchErrorAdvice(props.subscription))

/**
 * 原始错误文本，用于展开区。
 *
 * 优先用 `errorMessage`（服务端捕获的原始异常）；老记录没有时退回停止原因，
 * 两者都没有才承认「没留下原因」—— 不编造。
 */
const rawError = computed(() => {
  const { errorMessage, errorStoppedReason } = props.subscription
  return errorMessage?.trim() || errorStoppedReason?.trim() || ''
})

/**
 * 未知错误默认展开。
 *
 * 既然是「认不出来」，那原文就是唯一有价值的信息，不该再让用户多点一次。
 * 已经分类的错误默认收起：摘要行已经把结论说清了，细节按需展开。
 */
const expandError = ref(advice.value.kind === 'unknown')

/**
 * 详情里再补两条「服务端的视角」。
 *
 * 用户报障时最先被问到的就是这两个数：失败了几次、最后一次是什么时候。
 * 放在详情里而不是摘要行，是因为它们不该跟「是什么问题」抢注意力。
 */
const errorStats = computed(() => {
  const { errorStreak, lastErrorAt, errorStatus, errorCode, errorName } = props.subscription
  const parts: string[] = []
  if (errorStreak && errorStreak > 1) parts.push(`已连续失败 ${errorStreak} 次`)
  if (lastErrorAt) parts.push(`最后一次失败于 ${new Date(lastErrorAt).toLocaleString('zh-CN')}`)
  // 结构化事实原样列出：报障时它们比一句自然语言有用得多
  if (errorStatus) parts.push(`HTTP ${errorStatus}`)
  if (errorCode) parts.push(`错误码 ${errorCode}`)
  if (errorName && errorName !== 'Error') parts.push(errorName)
  return parts
})

/** 连续失败期间报过的不同错误（旧 → 新，已分类、已本地化） */
const history = computed(() => describeErrorHistory(props.subscription.errorHistory))

/**
 * 历史是否已经包含了「最后一次错误」。
 *
 * 包含了就不必再把原文单独渲染一遍 —— 同一句话在同一个框里出现两次，
 * 只会让人怀疑自己看错了。
 */
const historyCoversLatest = computed(() => {
  const last = props.subscription.errorHistory?.at(-1)
  if (!last) return false
  return (last.errorMessage ?? '').trim() === rawError.value
})

/**
 * 展开按钮的文案。
 *
 * 有历史就说「错误历史」——即使只有一种，那块区域展示的也是带时间与次数的历史条目，
 * 叫它「原始错误」会让用户以为只有一句话。没有历史（老数据）时才叫「原始错误」。
 */
const expandLabel = computed(() => (history.value.length ? '查看错误历史' : '查看原始错误'))

/**
 * 历史条目的时间说明。
 *
 * 三种情况分开写，因为「什么时候」对排查的意义不同：
 *   - 只出现过一次：给出那个时刻；
 *   - 反复出现：区间（第一次 ~ 最近一次）比单个时刻有用得多 ——
 *     用户能看出「它是什么时候开始坏的」；
 *   - 没有时间（理论上不该发生）：不渲染半句废话。
 */
function historyTimeLabel(item: { count: number, at: string, lastAt: string }): string {
  const fmt = (iso: string) => (iso ? new Date(iso).toLocaleString('zh-CN') : '')
  if (!item.at && !item.lastAt) return ''
  if (item.count <= 1 || item.at === item.lastAt) return fmt(item.lastAt || item.at)
  return `${fmt(item.at)} ~ ${fmt(item.lastAt)}`
}

/** 自动停止的源只能靠人点：说清楚这一点，否则用户以为它还会自己重试 */
const isStopped = computed(() => Boolean(props.subscription.errorStoppedReason))
</script>

<template>
  <UCard
    :ui="subscription.status === 'error' ? { root: 'ring-1 ring-error/40' } : {}"
  >
    <div class="flex items-start gap-3">
      <!-- 图标（本地缓存 blob 优先，回退原始 URL/文字） -->
      <UAvatar
        v-if="iconSrc"
        :src="iconSrc"
        :alt="subscription.title"
        size="lg"
      />
      <UAvatar
        v-else
        :text="subscription.title?.[0] ?? 'R'"
        size="lg"
        :color="subscription.status === 'error' ? 'error' : 'primary'"
      />

      <!-- 信息区 -->
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 class="truncate text-base font-semibold">
            {{ subscription.title }}
          </h3>
          <UBadge
            :color="statusMeta[subscription.status].color"
            variant="subtle"
            size="sm"
          >
            <template #leading>
              <UIcon
                :name="statusMeta[subscription.status].icon"
                class="size-3.5"
              />
            </template>
            {{ statusMeta[subscription.status].label }}
          </UBadge>
          <UBadge
            v-if="subscription.category"
            variant="outline"
            size="sm"
            color="neutral"
          >
            {{ subscription.category }}
          </UBadge>
        </div>
        <p class="mt-0.5 truncate text-sm text-muted">
          {{ subscription.siteUrl || '无站点链接' }}
        </p>
        <p class="text-sm text-muted">
          最近抓取：{{ timeAgo(subscription.lastFetchedAt) }}
        </p>
      </div>

      <!-- 用户操作按钮区：编辑 + 取消订阅 -->
      <div class="flex shrink-0 flex-wrap items-center justify-end gap-1">
        <UButton
          icon="i-lucide-pencil"
          size="xs"
          variant="ghost"
          color="neutral"
          aria-label="编辑"
          @click="emit('edit')"
        />
        <UButton
          icon="i-lucide-trash-2"
          size="xs"
          variant="ghost"
          color="error"
          aria-label="取消订阅"
          @click="emit('remove')"
        />
      </div>
    </div>

    <!--
      错误状态：**摘要常显**，细节才折叠。

      旧版整块都藏在「错误详情」按钮后面：列表里一排红框，每个写四个字「错误详情」，
      用户得逐个展开才知道自己那 11 个源分别出了什么事 —— 而这一步才是他打开这一页的原因。
      现在摘要行直接给「是什么问题」+「该怎么办」，展开只用于看原始错误与服务端数字。
    -->
    <div
      v-if="subscription.status === 'error'"
      class="mt-3 rounded-lg border border-error/25 bg-error/5 px-3 py-2.5"
    >
      <div class="flex items-start gap-2">
        <UIcon
          name="i-lucide-triangle-alert"
          class="mt-0.5 size-4 shrink-0 text-error"
        />
        <div class="min-w-0 flex-1">
          <!-- 摘要：问题 + 建议，都不需要展开 -->
          <p class="text-sm font-medium text-error">
            {{ advice.title }}
          </p>
          <p class="mt-1 text-sm text-toned">
            {{ advice.action }}
          </p>

          <!--
            展开：错误历史 + 原始错误 + 服务端计数。
            没有任何可展示内容时（老记录：既没原文也没计数）连按钮都不渲染 ——
            一个点了什么都不出现的按钮，比没有按钮更让人困惑。
          -->
          <button
            v-if="rawError || errorStats.length || history.length"
            type="button"
            class="mt-1.5 inline-flex items-center gap-1 rounded text-xs font-medium text-muted transition-colors hover:text-toned focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :aria-expanded="expandError"
            @click="expandError = !expandError"
          >
            <UIcon
              :name="expandError ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
              class="size-3.5"
            />
            {{ expandError ? '收起错误详情' : expandLabel }}
          </button>

          <Transition name="expand">
            <div
              v-if="expandError"
              class="mt-2 space-y-2"
            >
              <!--
                错误历史：连续失败期间报过的**不同**错误（旧 → 新）。

                为什么值得单独列出来：上面那行摘要说的只是**最后一次**失败。而一个源
                连续失败几十次时，中间可能换过错误（比如先 502 源站挂、后来变成
                ETIMEDOUT 网络也不通了）—— 只看最后一条会把前一个问题完全掩盖掉，
                排查方向就错了。

                同一种错误的重复次数由服务端合并进 `count`，所以这里不会是一长串流水账。
              -->
              <ul
                v-if="history.length"
                class="space-y-1.5"
              >
                <li
                  v-for="(item, i) in history"
                  :key="`${item.at}-${i}`"
                  class="rounded-md border border-default/60 px-2 py-1.5"
                >
                  <div class="flex items-start justify-between gap-2">
                    <span class="min-w-0 text-xs font-medium text-default">
                      {{ item.title }}
                    </span>
                    <!-- 重复次数超过 1 才值得占位置：偶发一次与连续 60 次是两回事 -->
                    <span
                      v-if="item.count > 1"
                      class="shrink-0 text-xs text-muted tabular-nums"
                    >
                      ×{{ item.count }}
                    </span>
                  </div>
                  <p
                    v-if="item.raw !== item.title"
                    class="mt-0.5 font-mono text-xs break-all whitespace-pre-wrap text-muted"
                  >
                    {{ item.raw }}
                  </p>
                  <p class="mt-0.5 text-xs text-dimmed">
                    {{ historyTimeLabel(item) }}
                  </p>
                </li>
              </ul>

              <!--
                原始错误**原样展示**：这是服务端实际收到的答复，也是报障时唯一的证据。
                不断行美化、不改写 —— 用户（或来排查的人）需要看见 `HTTP 403`、
                `getaddrinfo ENOTFOUND …` 这类原文才能判断是不是误报。

                只有历史里没有它时才单独显示（否则上面那条已经包含了，
                同一句话在同一个框里出现两次很蠢）。
              -->
              <pre
                v-if="rawError && !historyCoversLatest"
                class="max-h-40 overflow-auto rounded-md bg-elevated/60 p-2 font-mono text-xs break-all whitespace-pre-wrap text-default"
              >{{ rawError }}</pre>
              <p
                v-if="errorStats.length"
                class="text-xs text-muted"
              >
                {{ errorStats.join(' · ') }}
              </p>
            </div>
          </Transition>
        </div>

        <!--
          出口按钮。不能一律摆同一个「重试」——那会骗用户点一个注定没用的事：
            - 被系统自动停止：**只能**靠人点，重试是它恢复的唯一入口（主按钮）；
            - 结构性问题（403 / 404 / 不是订阅源）：重试大概率没用，真正该做的是改地址，
              所以主按钮是「编辑地址」，重试降级成文字链接（源站可能刚修好，想立刻验证是合理诉求）；
            - 其余（网络抖动 / 5xx / 限流）：重试有意义，是主按钮。
        -->
        <div class="flex shrink-0 flex-col items-stretch gap-1">
          <UButton
            v-if="isStopped"
            icon="i-lucide-rotate-ccw"
            color="error"
            variant="soft"
            size="sm"
            :loading="retrying"
            label="重试抓取"
            @click="emit('retry')"
          />
          <template v-else-if="advice.structural && advice.actionable">
            <UButton
              icon="i-lucide-pencil"
              color="neutral"
              variant="soft"
              size="sm"
              label="编辑地址"
              @click="emit('edit')"
            />
            <UButton
              icon="i-lucide-rotate-ccw"
              color="neutral"
              variant="ghost"
              size="xs"
              :loading="retrying"
              label="仍要重试"
              @click="emit('retry')"
            />
          </template>
          <UButton
            v-else
            icon="i-lucide-rotate-ccw"
            color="error"
            variant="soft"
            size="sm"
            :loading="retrying"
            label="立即重试"
            @click="emit('retry')"
          />
        </div>
      </div>
    </div>
  </UCard>
</template>

<style scoped>
/* 错误详情展开动画 */
.expand-enter-active,
.expand-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.expand-enter-from,
.expand-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
