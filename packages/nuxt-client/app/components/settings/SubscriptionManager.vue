<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { FeedSubscriptionItem, FeedStatus, FetchErrorFacts } from '~/types/rss'
import type { DropdownMenuItem } from '@nuxt/ui'
import SubscriptionItem from '~/components/settings/SubscriptionItem.vue'
import EditSubscriptionModal from '~/components/settings/EditSubscriptionModal.vue'
import OpmlImportModal from '~/components/settings/OpmlImportModal.vue'
import { LIST_VIEWS, LIST_VIEW_META, type ListView } from '~/utils/listViews'
import { parseStatusFilter, type SubscriptionStatusFilter } from '~/utils/subscriptionFilter'
import { botHandle } from '~/utils/botHandle'

const api = useApi()
const toast = useToast()
const pouch = usePouchDb()
// bot 订阅的联邦地址要拼域名（见 botHandle）
const { public: { apiBaseUrl } } = useRuntimeConfig()

const subscriptions = ref<FeedSubscriptionItem[]>([])
const loading = ref(true)
const error = ref<string | null>(null)

// ── 筛选 / 搜索 ──

/**
 * 状态筛选的初值读地址栏 `?status=`。
 *
 * 时间线右栏的「有源抓取失败 → 查看」会把用户送到 `/subscriptions?status=error`：
 * 那份名单最多只列三个源，用户来这里就是要看**完整的那几个**，落在「全部」上等于让他
 * 在几百条里自己找。用户随后点筛选标签时同步改地址（见 watch），刷新 / 分享出去都还能落到同一屏。
 */
const route = useRoute()
const router = useRouter()
const statusFilter = ref<SubscriptionStatusFilter>(parseStatusFilter(route.query.status))

/**
 * 筛选变化写回地址栏，用 replace 而不是 push：
 * 连点几个筛选标签不应该在历史栈里留一串记录，浏览器返回键要回到**进入这一页之前的**地方。
 *
 * 只在「真的变了」时写：SSR 首帧与路由同步会把同一个值再走一遍，无脑写会来回触发导航。
 */
watch(statusFilter, (value) => {
  const next = value === 'all' ? undefined : value
  if (parseStatusFilter(route.query.status) === (next ?? 'all')) return
  void router.replace({
    query: { ...route.query, status: next }
  })
})

// 反向：从别处（如时间线侧栏）带着新状态再进来时，页内筛选跟着走（同页 query 变化不重新挂载）
watch(() => route.query.status, (raw) => {
  const next = parseStatusFilter(raw)
  if (statusFilter.value !== next) statusFilter.value = next
})

const keyword = ref('')

// ── 分组视图 ──
const grouped = ref(true)
const collapsedGroups = ref<Set<string>>(new Set())

/**
 * 各分组的默认列表视图（分组名 -> 视图）。
 *
 * 分组是订阅文档上的自由文本 category，偏好单独存一条用户状态库文档（见 pouch.setGroupView）。
 * 未配置的分组不出现在这里，列表页回退全局默认。
 */
const groupViews = ref<Record<string, ListView>>({})

/** 分组行右侧菜单：全部视图 + （已配置时）跟随全局默认 */
function groupViewItems(name: string): DropdownMenuItem[][] {
  const current = groupViews.value[name]
  const groups: DropdownMenuItem[][] = [
    LIST_VIEWS.map(value => ({
      label: LIST_VIEW_META[value].label,
      icon: LIST_VIEW_META[value].icon,
      type: 'checkbox' as const,
      checked: current === value,
      // 不走 toggle 语义：点任意一项都把该分组的默认视图设为该项
      onUpdateChecked: () => { void saveGroupView(name, value) }
    }))
  ]
  if (current) {
    groups.push([
      {
        label: '跟随全局默认',
        icon: 'i-lucide-undo-2',
        onSelect: () => { void saveGroupView(name, null) }
      }
    ])
  }
  return groups
}

async function saveGroupView(name: string, value: ListView | null) {
  try {
    await pouch.setGroupView(name, value)
    groupViews.value = await pouch.listGroupViews()
  } catch (e) {
    toast.add({ title: '保存失败', description: errorMessage(e), color: 'error' })
  }
}

function toggleGroup(name: string) {
  if (collapsedGroups.value.has(name)) {
    collapsedGroups.value.delete(name)
  } else {
    collapsedGroups.value.add(name)
  }
}

// ── 取消订阅确认 ──
const pendingRemove = ref<FeedSubscriptionItem | null>(null)
const confirming = ref(false)
const confirmError = ref<string | null>(null)

// ── OPML 导入 ──
const importOpen = ref(false)

// ── 编辑弹窗 ──
const editingItem = ref<FeedSubscriptionItem | null>(null)

/**
 * 打开编辑弹窗：地址列在服务端订阅列表里（feedUrl / bot 的联邦地址），随列表一起读走了；
 * 离线取不到时回退本地 FeedDoc（bot 订阅没有 FeedDoc，保持「不显示地址」）。
 */
async function openEdit(sub: FeedSubscriptionItem) {
  editingItem.value = {
    ...sub,
    // 弹窗据此判断地址能不能改：bot 的联邦地址只读，feed 的抓取地址可改
    kind: sub.kind === 'bot' ? 'bot' : 'feed',
    feedUrl: sub.feedUrl ?? (await pouch.getFeedUrl(sub.feedId)) ?? undefined
  }
}

const confirmOpen = computed({
  get: () => pendingRemove.value !== null,
  set: (v: boolean) => { if (!v) pendingRemove.value = null }
})

const statusFilters = computed(() => {
  const counts = { all: subscriptions.value.length, active: 0, paused: 0, error: 0 }
  for (const s of subscriptions.value) counts[s.status]++
  return [
    { label: '全部', value: 'all', badge: counts.all },
    { label: '活跃', value: 'active', badge: counts.active },
    { label: '已暂停', value: 'paused', badge: counts.paused },
    { label: '错误', value: 'error', badge: counts.error }
  ]
})

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return subscriptions.value.filter((s) => {
    if (statusFilter.value !== 'all' && s.status !== statusFilter.value) return false
    if (!kw) return true
    return s.title.toLowerCase().includes(kw) || (s.siteUrl ?? '').toLowerCase().includes(kw)
  })
})

/** 按分类分组，未分类单独一组排在最后 */
const groupedFiltered = computed(() => {
  const map = new Map<string, FeedSubscriptionItem[]>()
  for (const sub of filtered.value) {
    const cat = sub.category?.trim() || '未分类'
    if (!map.has(cat)) map.set(cat, [])
    map.get(cat)!.push(sub)
  }
  // 未分类排最后
  const groups = [...map.entries()].sort((a, b) => {
    if (a[0] === '未分类') return 1
    if (b[0] === '未分类') return -1
    return a[0].localeCompare(b[0], 'zh-CN')
  })
  return groups.map(([name, items]) => ({ name, items }))
})

function errorMessage(e: unknown): string {
  const err = e as { data?: { error?: string }, message?: string }
  return err.data?.error ?? err.message ?? '未知错误'
}

async function load() {
  loading.value = true
  error.value = null
  try {
    // 1. 本地订阅与分组偏好先读（离线可用）：列表先上屏，不等抓取状态接口
    const localSubs = await pouch.listSubscriptions()
    groupViews.value = await pouch.listGroupViews()

    /**
     * 从服务端订阅列表带回来的抓取状态。
     *
     * 用 `FetchErrorFacts & {...}` 而不是手抄一份字段表：`applyStatuses` 是手工重建
     * 对象的，漏一个字段不会有类型错误（源对象类型更宽），只会表现为
     * 「界面上看不出是什么问题」—— 曾经就漏过一个字段，卡片全退化成通用的「抓取失败」。
     * 绑到同一个类型上，以后加字段时这里会跟着报错提醒。
     */
    type RemoteStatus = FetchErrorFacts & {
      status: FeedStatus
      lastFetchedAt?: string
      feedUrl?: string
    }
    const applyStatuses = (statusMap: Map<string, RemoteStatus>) => {
      subscriptions.value = localSubs.map((sub) => {
        const st = statusMap.get(sub.id)
        return {
          feedId: sub.id,
          title: sub.title,
          siteUrl: sub.siteUrl,
          image: sub.image,
          description: sub.description,
          category: sub.category,
          createdAt: sub.createdAt,
          status: st?.status ?? 'active',
          // 失败事实整体透传（原文 + 结构化字段），分类与文案由卡片自己决定
          errorMessage: st?.errorMessage,
          errorStatus: st?.errorStatus,
          errorCode: st?.errorCode,
          errorName: st?.errorName,
          errorStoppedReason: st?.errorStoppedReason,
          errorHistory: st?.errorHistory,
          errorStreak: st?.errorStreak,
          lastErrorAt: st?.lastErrorAt,
          lastFetchedAt: st?.lastFetchedAt,
          view: sub.view,
          feedUrl: st?.feedUrl
        } as FeedSubscriptionItem
      })
    }

    // 2. 先用「无状态」的本地版本上屏：抓取状态只是附加信息，弱网下不该拖着整个列表
    applyStatuses(new Map())
    loading.value = false

    // 3. 在线时再把服务端抓取状态（active/paused/error）与订阅源地址合并进来，失败则保持默认值
    const statusMap = new Map<string, RemoteStatus>()
    try {
      const remote = await api.feeds.subscriptions()
      for (const r of remote) {
        statusMap.set(r.feedId, {
          status: r.status,
          errorMessage: r.errorMessage,
          errorStatus: r.errorStatus,
          errorCode: r.errorCode,
          errorName: r.errorName,
          errorStoppedReason: r.errorStoppedReason,
          errorHistory: r.errorHistory,
          errorStreak: r.errorStreak,
          lastErrorAt: r.lastErrorAt,
          lastFetchedAt: r.lastFetchedAt,
          // 订阅源地址：feed 是抓取地址；bot 没有 RSS 地址，显示联邦地址 @用户名@域名
          feedUrl: r.feedUrl ?? (r.preferredUsername ? botHandle(r.preferredUsername, apiBaseUrl) : undefined)
        })
      }
    } catch {
      // 离线时忽略，状态使用默认值
    }
    if (statusMap.size > 0) applyStatuses(statusMap)
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    loading.value = false
  }
}

/** 确认取消订阅 */
async function confirmRemove() {
  if (!pendingRemove.value) return
  confirming.value = true
  confirmError.value = null
  try {
    await pouch.removeSubscription(pendingRemove.value.feedId)
    toast.add({ title: '已取消订阅', description: pendingRemove.value.title, color: 'success' })
    pendingRemove.value = null
    await load()
  } catch (e) {
    confirmError.value = errorMessage(e)
  } finally {
    confirming.value = false
  }
}

function onEdited() {
  editingItem.value = null
  load()
}

// ── 立即重试抓取 ──

/**
 * 正在重试的订阅（按 feedId）：按钮转圈 + 防连点。
 *
 * 用 Set 而不是单个 id：用户可能连着点好几个出错源，一个 loading 变量会互相覆盖，
 * 表现出来就是「点了 A，B 也在转」。
 */
const retrying = ref<Set<string>>(new Set())

/**
 * 手动触发一次重新抓取。
 *
 * 为什么界面上必须有这个按钮：被系统自动停止抓取的源（连续解析失败达到上限）
 * **不会再自己重试**，服务端的错误文案里写着「点重试继续」—— 而旧版界面没有这个入口，
 * 那句话指向的按钮并不存在，用户只能干瞪眼。
 *
 * 服务端的 /refetch 会一并清掉失败计数与自动停止状态（见 hono-server 的 refetchFeed），
 * 所以这一次点击是真正意义上的「再给一次机会」。
 */
async function retryFetch(sub: FeedSubscriptionItem) {
  if (retrying.value.has(sub.feedId)) return
  retrying.value.add(sub.feedId)
  try {
    await api.feeds.refetchSubscription(sub.feedId)
    toast.add({
      title: '已排队重新抓取',
      description: `${sub.title}：抓取在后台进行，结果出来后会更新`,
      color: 'neutral'
    })
    void pollUntilSettled(sub.feedId)
  } catch (e) {
    toast.add({ title: '重试失败', description: errorMessage(e), color: 'error' })
    retrying.value.delete(sub.feedId)
  }
}

/**
 * 重试后小范围轮询，等抓取结果自己浮出来。
 *
 * 为什么不只等一个固定延时：抓取要排在队列里（同一 owner 的源串行），
 * 网络慢的源可能十几秒才出结果；只刷新一次的话，用户看到的还是旧错误，
 * 会以为「点了没反应」——这正是旧版没这个按钮时的那种体验。
 *
 * 为什么不一直轮询：status 变化会推到界面上，但**没有**「抓取完成」的推送事件可订阅
 * （worker 写的是 `_local/schedule`，不参与复制到浏览器）。所以取一个有界次数：
 * 够覆盖绝大多数源的抓取耗时，超时后把「还在跑」如实告诉用户，而不是静默放弃。
 */
async function pollUntilSettled(feedId: string) {
  const POLL_TIMES = 5
  const POLL_GAP_MS = 2000
  try {
    for (let i = 0; i < POLL_TIMES; i++) {
      await new Promise(resolve => setTimeout(resolve, POLL_GAP_MS))
      await load()
      const current = subscriptions.value.find(s => s.feedId === feedId)
      // 不再出错 = 抓通了，轮询到此为止
      if (!current || current.status !== 'error') return
    }
    toast.add({
      title: '抓取还没出结果',
      description: '后台可能仍在排队，稍后下拉刷新或重新进入本页查看',
      color: 'neutral'
    })
  } finally {
    // 轮询结束才放开按钮：中途放开会让用户以为"没反应"而重复点
    retrying.value.delete(feedId)
  }
}

/**
 * OPML 导入由后端直接写入远端 CouchDB，本地 PouchDB 通过实时同步拉取。
 * 提交后轮询刷新，等新增订阅同步到本地后再展示。
 */
async function reloadAfterImport() {
  const before = subscriptions.value.length
  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 800))
    await load()
    if (subscriptions.value.length > before) return
  }
}

onMounted(load)
</script>

<template>
  <div class="space-y-4">
    <!-- 加载失败 -->
    <UAlert
      v-if="error"
      color="error"
      variant="soft"
      title="加载失败"
      icon="i-lucide-circle-alert"
    >
      <template #description>
        {{ error }}
      </template>
      <template #actions>
        <UButton
          size="sm"
          variant="outline"
          color="neutral"
          @click="load"
        >
          重试
        </UButton>
      </template>
    </UAlert>

    <template v-else>
      <!-- 工具栏：状态筛选 + 搜索 + 分组切换 -->
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-center gap-2">
          <!--
            状态筛选用 size="sm"（trigger 是 text-xs + px-2.5 py-1.5），不用 xs：
            xs 的 py-1 让胶囊高度只有 24px 左右，与右侧的搜索框（h-8）和按钮不在一条线上，
            点起来也太窄。数字徽标由 app.config.ts 统一抬到 >=11px。
          -->
          <UTabs
            v-model="statusFilter"
            :items="statusFilters"
            :content="false"
            size="sm"
          />
          <UButton
            :icon="grouped ? 'i-lucide-folder-tree' : 'i-lucide-list'"
            :color="grouped ? 'primary' : 'neutral'"
            :variant="grouped ? 'soft' : 'ghost'"
            size="sm"
            :aria-label="grouped ? '分组视图' : '平铺视图'"
            :title="grouped ? '切换为平铺视图' : '切换为分组视图'"
            @click="grouped = !grouped"
          />
          <UButton
            color="neutral"
            variant="soft"
            size="sm"
            icon="i-lucide-file-up"
            aria-label="导入 OPML"
            @click="importOpen = true"
          >
            导入 OPML
          </UButton>
        </div>
        <UInput
          v-model="keyword"
          icon="i-lucide-search"
          placeholder="搜索订阅名称或站点…"
          class="w-full sm:w-72"
          clearable
        />
      </div>

      <!-- 加载中骨架 -->
      <div
        v-if="loading"
        class="space-y-3"
      >
        <USkeleton
          v-for="i in 3"
          :key="i"
          class="h-24 w-full rounded-xl"
        />
      </div>

      <!-- 空状态 -->
      <div
        v-else-if="!filtered.length"
        class="flex flex-col items-center gap-3 py-12 text-muted"
      >
        <UIcon
          :name="subscriptions.length ? 'i-lucide-search-x' : 'i-lucide-rss'"
          class="size-10"
        />
        <p class="text-sm">
          {{ subscriptions.length ? '没有匹配的订阅' : '还没有订阅任何源，在侧边栏添加吧' }}
        </p>
      </div>

      <!-- 分组视图 -->
      <template v-else-if="grouped">
        <div
          v-for="group in groupedFiltered"
          :key="group.name"
          class="space-y-2"
        >
          <!-- 分组标题：折叠按钮与右侧菜单并列（菜单不能嵌在按钮里，否则是嵌套可交互元素） -->
          <div class="flex items-center gap-1">
            <button
              class="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-elevated transition-colors"
              @click="toggleGroup(group.name)"
            >
              <UIcon
                :name="collapsedGroups.has(group.name) ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'"
                class="size-4 text-muted"
              />
              <UIcon
                :name="group.name === '未分类' ? 'i-lucide-inbox' : 'i-lucide-folder'"
                class="size-4 text-muted"
              />
              <span class="text-sm font-medium">{{ group.name }}</span>
              <UBadge
                :label="String(group.items.length)"
                color="neutral"
                variant="subtle"
                size="sm"
              />
              <!-- 已配置默认视图时给个提示，否则要展开菜单才知道 -->
              <UBadge
                v-if="groupViews[group.name]"
                :label="LIST_VIEW_META[groupViews[group.name]!].label"
                :icon="LIST_VIEW_META[groupViews[group.name]!].icon"
                color="primary"
                variant="subtle"
                size="sm"
              />
            </button>

            <!-- 「未分类」不是可导航的分组（没有对应的聚合页），也就没有默认视图可配 -->
            <UDropdownMenu
              v-if="group.name !== '未分类'"
              :items="groupViewItems(group.name)"
              :content="{ align: 'end' }"
            >
              <UButton
                icon="i-lucide-ellipsis-vertical"
                variant="ghost"
                color="neutral"
                size="xs"
                :aria-label="`${group.name} 的默认视图`"
                :title="`${group.name} 的默认视图`"
              />
            </UDropdownMenu>
          </div>

          <!-- 分组内容 -->
          <TransitionGroup
            v-if="!collapsedGroups.has(group.name)"
            name="sub-list"
            tag="div"
            class="space-y-3 pl-6"
          >
            <SubscriptionItem
              v-for="sub in group.items"
              :key="sub.feedId"
              :subscription="sub"
              :retrying="retrying.has(sub.feedId)"
              @remove="pendingRemove = sub"
              @edit="openEdit(sub)"
              @retry="retryFetch(sub)"
            />
          </TransitionGroup>
        </div>
      </template>

      <!-- 平铺视图 -->
      <TransitionGroup
        v-else
        name="sub-list"
        tag="div"
        class="space-y-3"
      >
        <SubscriptionItem
          v-for="sub in filtered"
          :key="sub.feedId"
          :subscription="sub"
          :retrying="retrying.has(sub.feedId)"
          @remove="pendingRemove = sub"
          @edit="openEdit(sub)"
          @retry="retryFetch(sub)"
        />
      </TransitionGroup>
    </template>

    <!-- 取消订阅确认弹窗 -->
    <UModal
      v-model:open="confirmOpen"
      title="取消订阅"
      :ui="{ footer: 'justify-end' }"
    >
      <template #body>
        <p class="text-sm text-muted">
          取消订阅后「{{ pendingRemove?.title }}」将从你的订阅列表移除，已抓取的条目仍保留。
        </p>
        <UAlert
          v-if="confirmError"
          color="error"
          variant="soft"
          :title="confirmError"
          icon="i-lucide-circle-alert"
          class="mt-3"
        />
      </template>
      <template #footer="{ close }">
        <UButton
          variant="outline"
          color="neutral"
          @click="close"
        >
          取消
        </UButton>
        <UButton
          color="error"
          :loading="confirming"
          @click="confirmRemove"
        >
          取消订阅
        </UButton>
      </template>
    </UModal>

    <!-- 编辑弹窗 -->
    <EditSubscriptionModal
      :subscription="editingItem"
      @close="editingItem = null"
      @saved="onEdited"
    />

    <!-- OPML 导入弹窗 -->
    <OpmlImportModal
      v-model:open="importOpen"
      @imported="reloadAfterImport"
    />
  </div>
</template>

<style scoped>
/* 列表增删/移动过渡动画 */
.sub-list-enter-active,
.sub-list-leave-active,
.sub-list-move {
  transition: all 0.25s ease;
}
.sub-list-enter-from {
  opacity: 0;
  transform: translateY(-8px);
}
.sub-list-leave-to {
  opacity: 0;
  transform: translateX(16px);
}
.sub-list-leave-active {
  position: absolute;
  width: 100%;
}
</style>
