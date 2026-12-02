<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useClipboard } from '@vueuse/core'
import { LIST_VIEW_OPTIONS, type ListView } from '~/utils/listViews'

/**
 * 弹窗只用这几个字段，所以不绑定完整的 FeedSubscriptionItem：
 * 订阅管理页给它注册表拉来的完整对象，单源页 / bot 产出页则从本地订阅文档拼最小集。
 */
export interface EditableSubscription {
  feedId: string
  title?: string
  category?: string
  /** 该订阅源的默认视图（未设置为 undefined = 跟随分组 / 全局） */
  view?: ListView
  /**
   * 订阅源地址：RSS/Atom 订阅是**可改的抓取地址**；
   * bot 订阅没有 RSS 地址，这里放它的联邦地址 `@用户名@域名`（见 utils/botHandle），只读。
   * 取不到时（离线且本地没有 FeedDoc）不渲染这一行。
   */
  feedUrl?: string
  /** 订阅类型：bot 订阅的地址只读（联邦身份不是可改的抓取目标） */
  kind?: 'feed' | 'bot'
}

const props = defineProps<{ subscription: EditableSubscription | null }>()
const emit = defineEmits<{
  close: []
  saved: [item: EditableSubscription]
}>()

const pouch = usePouchDb()
const api = useApi()
const toast = useToast()

/**
 * 复制按钮嵌在地址输入框内部 —— 单行框装不下长地址，手选又选不中，
 * 复制按钮是唯一的复制入口（Nuxt UI 的 #trailing 用法，
 * 见 https://ui.nuxt.com/docs/components/input#with-copy-button）。
 *
 * 复制成功的反馈做在按钮自己身上：图标换成 √ 并转成 success 色，两秒后收回
 * （useClipboard 的 copied 自带计时），不弹右下角通知 —— 只是顺手复制一下，
 * 弹通知比操作本身还重。
 */
const { copy, copied } = useClipboard({ legacy: true, copiedDuring: 2000 })

async function copyFeedUrl() {
  const url = props.subscription?.feedUrl
  if (url) await copy(url)
}

const open = computed({
  get: () => props.subscription !== null,
  set: (v: boolean) => { if (!v) emit('close') }
})

/**
 * 「跟随上级」用一个哨兵值，不能用空串。
 *
 * reka 的 Select 明确禁止选项值为空串（空串被它当作「清空选择」：
 * `A <SelectItem /> must have a value prop that is not an empty string`），
 * 传了空串整个下拉都打不开。保存时再把哨兵值翻译成 null（删掉文档里的 view 字段）。
 */
const INHERIT_VIEW = '__inherit__'

type ViewChoice = ListView | typeof INHERIT_VIEW

const viewOptions = [
  { label: '跟随分组 / 全局默认', value: INHERIT_VIEW },
  ...LIST_VIEW_OPTIONS
]

const form = ref<{ title: string, category: string, view: ViewChoice, url: string }>({
  title: '',
  category: '',
  view: INHERIT_VIEW,
  url: ''
})
/**
 * 「点保存之后、这次保存彻底结束之前」都是它 —— 包含地址校验那段网络请求。
 *
 * 校验可能要等目标站点回应（`/discover` 真解析一次），那段时间弹窗看起来什么都没发生，
 * 用户会以为没点上、再点一次。所以从点下去就置位：按钮转圈并禁用，
 * 地址框下面同时显示「正在检查」（见 `urlCheck.checking`）。
 */
const submitting = ref(false)
const formError = ref<string | null>(null)

/** bot 订阅的地址是联邦身份，不是可改的抓取目标 */
const urlReadonly = computed(() => props.subscription?.kind === 'bot')

/**
 * 地址改过没有（只有 feed 订阅有意义）。
 *
 * **清空也算改过**：不能把空串当成"没改"直接跳过校验 —— 那会让用户清掉地址后保存成功，
 * 而服务端把它当成「没有抓取地址」的脏订阅（详见 parseSubscription 的 missing-url）。
 * 空值由 `checkUrl` 负责报错。
 */
const urlChanged = computed(() => {
  const sub = props.subscription
  if (!sub || urlReadonly.value) return false
  return form.value.url.trim() !== (sub.feedUrl ?? '').trim()
})

/**
 * 地址校验状态 —— **只在点保存时才有内容**。
 *
 * 校验的唯一时机是「点保存」（见 `save`）：改地址要真的解析一次目标站点
 * （`/discover`，顺带过 SSRF 闸门），那是个网络请求，不该在打字或失焦时偷偷发。
 *
 * 所以这里没有输入即校验、也没有失焦校验：
 *   - `checking`：地址框下面显示「正在检查订阅源」，同时地址框禁用（校验期间改地址
 *     会让这次请求的结果对不上，见下面的 seq）；
 *   - `error`：校验没过，原因显示在输入框下面，弹窗不关、什么都不写。
 * 校验通过就直接保存 —— 失败才留在这里。按钮上的转圈由 `submitting` 负责，
 * 它从点下保存一直亮到这次保存结束（含校验这段网络等待）。
 */
const urlCheck = ref<{ checking: boolean, error: string | null }>({ checking: false, error: null })

/** 每次校验递增，用来丢弃过期响应（连点保存、或保存期间又改了地址） */
let checkSeq = 0

function resetUrlCheck() {
  checkSeq += 1
  urlCheck.value = { checking: false, error: null }
}

/**
 * 校验当前地址，返回「能不能用它去保存」。
 *
 * 地址没改过 → 直接放行（不需要网络）。改过 → 必须验一次。
 * 离线时这个请求会失败，于是地址改不了 —— 这是有意的：换地址必须由服务端确认，
 * 连不上的时候没法确认。
 */
async function checkUrl(): Promise<{ ok: true, url: string } | { ok: false }> {
  const url = form.value.url.trim()

  if (!url) {
    urlCheck.value = { checking: false, error: '地址不能为空' }
    return { ok: false }
  }

  checkSeq += 1
  const seq = checkSeq
  urlCheck.value = { checking: true, error: null }

  try {
    const discovered = await api.feeds.discover(url)
    if (seq !== checkSeq) return { ok: false }
    urlCheck.value = { checking: false, error: null }
    // 用服务端规范化后的地址去保存，与它实际抓取的是同一个串
    return { ok: true, url: discovered.url ?? url }
  } catch (e) {
    if (seq !== checkSeq) return { ok: false }
    const err = e as { data?: { error?: string }, message?: string }
    urlCheck.value = {
      checking: false,
      // 离线也会走到这里：把「连不上」和「地址被拒」都如实说出来
      error: err.data?.error ?? err.message ?? '地址校验失败'
    }
    return { ok: false }
  }
}

// 弹窗打开时初始化表单
watch(() => props.subscription, (sub) => {
  if (sub) {
    form.value = {
      title: sub.title ?? '',
      category: sub.category ?? '',
      view: sub.view ?? INHERIT_VIEW,
      url: sub.feedUrl ?? ''
    }
    formError.value = null
    resetUrlCheck()
  }
}, { immediate: true })

// 用户一改地址，就把上一次的校验结论清掉（那个结论对应的是旧地址，留着会误导）
watch(() => form.value.url, () => {
  if (urlCheck.value.error || urlCheck.value.checking) resetUrlCheck()
})

onBeforeUnmount(() => {
  checkSeq += 1
})

async function save() {
  const sub = props.subscription
  // 等待期间再点一次没有任何意义，反而会多发一次 /discover（后一次还会把前一次的 seq 顶掉）
  if (!sub || submitting.value) return
  formError.value = null
  submitting.value = true
  try {
    let nextUrl = sub.feedUrl

    if (urlChanged.value) {
      // 点保存才开始校验：改地址意味着真的去解析目标站点，只有这一步能确认地址可用。
      // 校验没过就停在这里 —— 弹窗不关、什么都不写，原因显示在地址框下面。
      const checked = await checkUrl()
      if (!checked.ok) return
      // 用服务端规范化后的地址去保存（与它实际抓的是同一个串）。服务端换完会立刻抓一次，
      // 好让「抓不到」当场暴露。
      const result = await api.feeds.updateSubscription(sub.feedId, { url: checked.url })
      nextUrl = result.url ?? checked.url
    }

    // 名字 / 分类 / 默认视图是本地的（离线也能改），与服务端那次 PATCH 分开写
    await pouch.updateSubscription(sub.feedId, {
      title: form.value.title.trim() || undefined,
      category: form.value.category.trim() || undefined,
      // null 是「清除该订阅源的默认视图」：页面回退到分组 / 全局默认
      view: form.value.view === INHERIT_VIEW ? null : form.value.view
    })

    toast.add({
      title: '已保存',
      description: urlChanged.value ? `${sub.title}：地址已更新，正在重新抓取` : sub.title,
      color: 'success'
    })
    emit('saved', { ...sub, title: form.value.title, category: form.value.category, feedUrl: nextUrl })
  } catch (e) {
    // 保存失败（离线 / 服务端拒绝）就落在这里：保留弹窗，让用户改完再存
    const err = e as { data?: { error?: string }, message?: string }
    formError.value = err.data?.error ?? err.message ?? '保存失败'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <!-- 保存（含地址校验那段网络等待）期间不许点遮罩或 Esc 关掉：
       请求还在飞，关掉弹窗结果就无处落地了（同 OpmlImportModal 的导入中处理）。 -->
  <UModal
    v-model:open="open"
    title="编辑订阅"
    :ui="{ footer: 'justify-end' }"
    :dismissible="!submitting"
    :close="submitting ? { disabled: true } : true"
  >
    <template #body>
      <UForm
        class="space-y-4"
        @submit="save"
      >
        <UFormField label="显示名称">
          <UInput
            v-model="form.title"
            placeholder="订阅显示名称"
            class="w-full"
          />
        </UFormField>

        <!--
          订阅源地址：feed 订阅可改（改的是抓取目标，条目与已读状态不受影响 —— feedId 是
          随机标识、与地址无关）；bot 订阅只读（那是联邦身份，不是能换的抓取目标）。
          改了地址会立刻预检（/discover 真解析一次），没验过不让保存。
          复制按钮走 Nuxt UI 官方的 #trailing 用法；trailing 让输入框右侧留出按钮的位置，
          输入框自身再挂 title，长地址被截断时悬停仍能看全。
        -->
        <UFormField
          v-if="subscription?.feedUrl"
          label="订阅源地址"
          :description="urlReadonly ? 'Bot 的联邦地址，不可修改' : '保存时会校验地址，通过后立即重新抓取；已读与收藏保留'"
        >
          <UInput
            :model-value="urlReadonly ? subscription.feedUrl : form.url"
            :disabled="urlReadonly || urlCheck.checking"
            trailing
            class="w-full"
            :title="subscription.feedUrl"
            :ui="{ trailing: 'pe-0.5' }"
            @update:model-value="(v: string) => { if (!urlReadonly) form.url = v }"
          >
            <template #trailing>
              <!--
                校验期间复制按钮也收起来：它换成一个转圈会让人以为「复制中」，
                而这里真正在跑的是地址检查（文字提示在下面）。
              -->
              <UIcon
                v-if="urlCheck.checking"
                name="i-lucide-loader-circle"
                class="size-4 animate-spin text-muted"
              />
              <UTooltip
                v-else
                text="复制订阅源地址"
                :content="{ side: 'right' }"
              >
                <UButton
                  :color="copied ? 'success' : 'neutral'"
                  variant="link"
                  size="sm"
                  :icon="copied ? 'i-lucide-copy-check' : 'i-lucide-copy'"
                  :aria-label="copied ? '已复制订阅源地址' : '复制订阅源地址'"
                  @click="copyFeedUrl"
                />
              </UTooltip>
            </template>
          </UInput>

          <!--
            检查是保存的第一步，可能要等目标站点回应一阵子。不提示的话这段时间看起来
            像「点了没反应」，用户会再点一次保存。
          -->
          <p
            v-if="urlCheck.checking"
            class="mt-1.5 flex items-start gap-1.5 text-xs text-muted"
            role="status"
            aria-live="polite"
          >
            <UIcon
              name="i-lucide-loader-circle"
              class="mt-0.5 size-3.5 shrink-0 animate-spin"
            />
            <span class="min-w-0">正在检查订阅源…</span>
          </p>

          <!--
            校验只在点保存时发生，所以这里没有「输入中/失焦」的提示：
            平时什么都不显示，只有保存时校验没过才冒出一条原因。
          -->
          <p
            v-if="urlCheck.error"
            class="mt-1.5 flex items-start gap-1.5 text-xs text-red-500"
          >
            <UIcon
              name="i-lucide-circle-alert"
              class="mt-0.5 size-3.5 shrink-0"
            />
            <span class="min-w-0 break-all">{{ urlCheck.error }}</span>
          </p>
        </UFormField>

        <UFormField label="分类">
          <UInput
            v-model="form.category"
            placeholder="如：技术 / 新闻（留空则不分类）"
            class="w-full"
          />
        </UFormField>

        <UFormField
          label="默认视图"
          description="打开这个订阅源时用哪种版式；「跟随」会依次取分组默认、全局默认"
        >
          <USelect
            v-model="form.view"
            :items="viewOptions"
            value-key="value"
            class="w-full"
          />
        </UFormField>

        <UAlert
          v-if="formError"
          color="error"
          variant="soft"
          :title="formError"
          icon="i-lucide-circle-alert"
        />
      </UForm>
    </template>

    <template #footer="{ close }">
      <!-- 保存进行中不让取消/关闭：校验请求还在飞，关掉弹窗会让结果无处落地 -->
      <UButton
        variant="outline"
        color="neutral"
        :disabled="submitting"
        @click="close"
      >
        取消
      </UButton>
      <UButton
        color="primary"
        :loading="submitting"
        :disabled="submitting"
        @click="save"
      >
        {{ urlCheck.checking ? '检查中…' : '保存' }}
      </UButton>
    </template>
  </UModal>
</template>
