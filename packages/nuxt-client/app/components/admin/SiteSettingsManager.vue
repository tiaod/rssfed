<script setup lang="ts">
import { PWA_DISPLAY_MODES } from '~/types/site'
// 显式导入：与本目录内其它组件（SiteColorField）的引用写法保持一致，不依赖自动导入名的推断
import SiteColorField from '~/components/admin/SiteColorField.vue'

const api = useApi()
const toast = useToast()
const siteSettings = useSiteSettings()

const loading = ref(true)
const saving = ref(false)
const error = ref<string | null>(null)

/** 表单草稿：logo / PWA 图标 单独即时保存，其余字段点「保存」统一提交 */
const form = ref({
  siteTitle: '',
  description: '',
  primaryColor: '',
  skin: '',
  pwaShortName: '',
  pwaDisplay: '',
  pwaThemeColor: '',
  pwaBackgroundColor: '',
  iframeWhitelist: [] as string[],
  proxyHosts: [] as string[]
})
const logoUrl = ref<string | null>(null)
const logoDarkUrl = ref<string | null>(null)
const iconUrl = ref<string | null>(null)

/** 正文 iframe 白名单的内置默认（后端下发）：用于「恢复默认」与「是否仍是默认」判断 */
const whitelistDefaults = ref<string[]>([])

/** 数据库里是否真的存过代理名单；null 表示「跟随环境变量」 */
const proxyHostsStored = ref<string[] | null>(null)
/** 抓取层当前实际生效的名单（含环境变量回退），只读展示 */
const proxyHostsEffective = ref<string[]>([])

const logoInput = ref<HTMLInputElement | null>(null)
const darkLogoInput = ref<HTMLInputElement | null>(null)
const iconInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const uploadingDarkLogo = ref(false)
const uploadingIcon = ref(false)

/** 图标预览的防缓存计数：上传/删除后递增，强制浏览器重新取图 */
const previewBust = ref(0)

/**
 * 预览直接指向后端实际渲染的图标端点，所见即手机上装出来的样子。
 * t 是上传/删除后的自增计数（改完立刻可见）；v 是配置版本号，保证刷新页面后
 * 不会命中端点 max-age=300 的旧缓存（第一次实现就踩过这个坑）。
 * 注意 v 为空时不能带 `?v=`：空值同样命中 immutable 长缓存分支。
 */
const iconPreviewUrl = computed(() => {
  const version = siteSettings.settings.value.version
  const params = new URLSearchParams({ t: String(previewBust.value) })
  if (version) params.set('v', version)
  return `/api/site-settings/icon/192.png?${params.toString()}`
})

/** 显示模式选项：空值表示跟随后端默认（standalone） */
const displayItems = [
  { label: '跟随默认（独立窗口）', value: '' },
  ...PWA_DISPLAY_MODES.map(mode => ({ label: mode.label, value: mode.value }))
]

/** 当前显示模式的说明文案，帮管理员理解各模式的差别 */
const displayHint = computed(() =>
  PWA_DISPLAY_MODES.find(mode => mode.value === form.value.pwaDisplay)?.description
  ?? '留空时使用「独立窗口」：隐藏浏览器地址栏，最接近原生应用'
)

function errorMessage(e: unknown): string {
  const err = e as { data?: { error?: string }, message?: string }
  return err.data?.error ?? err.message ?? '未知错误'
}

/** 空串视为「恢复默认」，后端以 null 落库 */
function toNullable(v: string) {
  const trimmed = v.trim()
  return trimmed === '' ? null : trimmed
}

/** 两个列表逐项相等（含顺序）：用来判断白名单是否还等于内置默认 */
function listsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** 恢复默认：标签还原成内置列表；保存时会被识别为「仍是默认」，以 null 落库 */
function resetWhitelist() {
  form.value.iframeWhitelist = [...whitelistDefaults.value]
}

async function load() {
  loading.value = true
  error.value = null
  try {
    const s = await api.admin.siteSettings.get()
    form.value = {
      siteTitle: s.siteTitle ?? '',
      description: s.description ?? '',
      primaryColor: s.primaryColor ?? '',
      skin: s.skin ?? '',
      pwaShortName: s.pwaShortName ?? '',
      pwaDisplay: s.pwaDisplay ?? '',
      pwaThemeColor: s.pwaThemeColor ?? '',
      pwaBackgroundColor: s.pwaBackgroundColor ?? '',
      iframeWhitelist: s.iframeWhitelist ?? [],
      // 数据库没配时编辑器先展示「当前生效的环境变量那份」，否则界面是空的、
      // 管理员会以为名单丢了；而点保存前它仍算「跟随环境变量」
      proxyHosts: s.proxyHosts ?? s.proxyHostsEffective ?? []
    }
    whitelistDefaults.value = s.iframeWhitelistDefaults ?? []
    proxyHostsStored.value = s.proxyHosts ?? null
    proxyHostsEffective.value = s.proxyHostsEffective ?? []
    logoUrl.value = s.logoUrl ?? null
    logoDarkUrl.value = s.logoDarkUrl ?? null
    iconUrl.value = s.pwaIconUrl ?? null
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    loading.value = false
  }
}

async function save() {
  saving.value = true
  try {
    await api.admin.siteSettings.update({
      siteTitle: toNullable(form.value.siteTitle),
      description: toNullable(form.value.description),
      primaryColor: toNullable(form.value.primaryColor)?.toLowerCase() ?? null,
      skin: toNullable(form.value.skin),
      pwaShortName: toNullable(form.value.pwaShortName),
      pwaDisplay: toNullable(form.value.pwaDisplay),
      pwaThemeColor: toNullable(form.value.pwaThemeColor)?.toLowerCase() ?? null,
      pwaBackgroundColor: toNullable(form.value.pwaBackgroundColor)?.toLowerCase() ?? null,
      // 与内置默认完全一致时存 null，保持「跟随默认」：以后默认列表增补条目能自动生效
      iframeWhitelist: listsEqual(form.value.iframeWhitelist, whitelistDefaults.value)
        ? null
        : [...form.value.iframeWhitelist],
      // 数据库从未配过**且**管理员也没改过编辑器内容时，继续回传 null（跟随环境变量）。
      // 不能只看 proxyHostsStored：那样管理员第一次添加域名也会被当成「没动过」存成 null，
      // 界面上标签还在、实际却没生效（第一次实现踩过）。
      proxyHosts: proxyHostsStored.value === null
        && listsEqual(form.value.proxyHosts, proxyHostsEffective.value)
        ? null
        : [...form.value.proxyHosts]
    })
    toast.add({ title: '站点设置已保存', color: 'success' })
    void siteSettings.refresh()
    // 同一份图标来源可能只是换了底色，缓存键里含底色，这里主动刷预览
    previewBust.value++
  } catch (e) {
    toast.add({ title: '保存失败', description: errorMessage(e), color: 'error' })
  } finally {
    saving.value = false
  }
}

/** 选择文件后立即上传（S3 + attachments），无需等「保存」 */
async function handleLogoChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  uploading.value = true
  try {
    const r = await api.admin.siteSettings.uploadLogo(file)
    logoUrl.value = r.logoUrl
    toast.add({ title: 'Logo 已更新', color: 'success' })
    void siteSettings.refresh()
    previewBust.value++
  } catch (err) {
    toast.add({ title: '上传失败', description: errorMessage(err), color: 'error' })
  } finally {
    uploading.value = false
    input.value = ''
  }
}

async function removeLogo() {
  try {
    await api.admin.siteSettings.deleteLogo()
    logoUrl.value = null
    toast.add({ title: '已恢复默认 Logo', color: 'success' })
    void siteSettings.refresh()
    previewBust.value++
  } catch (err) {
    toast.add({ title: '删除失败', description: errorMessage(err), color: 'error' })
  }
}

/** 深色模式 Logo 同样选择后立即上传，无需等「保存」 */
async function handleDarkLogoChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  uploadingDarkLogo.value = true
  try {
    const r = await api.admin.siteSettings.uploadLogoDark(file)
    logoDarkUrl.value = r.logoDarkUrl
    toast.add({ title: '深色模式 Logo 已更新', color: 'success' })
    void siteSettings.refresh()
  } catch (err) {
    toast.add({ title: '上传失败', description: errorMessage(err), color: 'error' })
  } finally {
    uploadingDarkLogo.value = false
    input.value = ''
  }
}

async function removeDarkLogo() {
  try {
    await api.admin.siteSettings.deleteLogoDark()
    logoDarkUrl.value = null
    toast.add({ title: '深色模式将沿用浅色 Logo', color: 'success' })
    void siteSettings.refresh()
  } catch (err) {
    toast.add({ title: '删除失败', description: errorMessage(err), color: 'error' })
  }
}

async function handleIconChange(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  uploadingIcon.value = true
  try {
    const r = await api.admin.siteSettings.uploadIcon(file)
    iconUrl.value = r.pwaIconUrl
    toast.add({ title: 'PWA 图标已更新', color: 'success' })
    void siteSettings.refresh()
    previewBust.value++
  } catch (err) {
    toast.add({ title: '上传失败', description: errorMessage(err), color: 'error' })
  } finally {
    uploadingIcon.value = false
    input.value = ''
  }
}

async function removeIcon() {
  try {
    await api.admin.siteSettings.deleteIcon()
    iconUrl.value = null
    toast.add({ title: '已移除 PWA 图标，将改用站点 Logo', color: 'success' })
    void siteSettings.refresh()
    previewBust.value++
  } catch (err) {
    toast.add({ title: '删除失败', description: errorMessage(err), color: 'error' })
  }
}

onMounted(load)
</script>

<template>
  <div class="space-y-6">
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

    <template v-else-if="loading">
      <USkeleton class="h-32 w-full rounded-xl" />
      <USkeleton class="h-32 w-full rounded-xl" />
    </template>

    <template v-else>
      <!-- Logo -->
      <UFormField
        label="站点 Logo"
        description="显示在左上角页头。支持 PNG / JPG / WebP / SVG，建议横版（≤5MB）；留空使用内置 RSSFed 图形"
      >
        <div class="flex items-center gap-3">
          <!-- 横版预览：用 img 而不是方形 UAvatar，避免自定 Logo 被裁成方图 -->
          <div class="flex h-14 max-w-48 items-center justify-center rounded-lg bg-elevated px-2 ring-1 ring-default">
            <img
              v-if="logoUrl"
              :src="logoUrl"
              alt="站点 Logo"
              class="max-h-full max-w-full object-contain"
            >
            <UAvatar
              v-else
              text="R"
              size="xl"
              color="primary"
            />
          </div>
          <div class="flex flex-col gap-2 sm:flex-row">
            <UButton
              icon="i-lucide-upload"
              variant="outline"
              :loading="uploading"
              @click="logoInput?.click()"
            >
              上传
            </UButton>
            <input
              ref="logoInput"
              type="file"
              accept="image/*,.svg"
              class="hidden"
              @change="handleLogoChange"
            >
            <UButton
              v-if="logoUrl"
              icon="i-lucide-trash"
              variant="ghost"
              color="error"
              @click="removeLogo"
            >
              移除
            </UButton>
          </div>
        </div>
      </UFormField>

      <!-- 深色模式 Logo（可选）：不传则深色模式沿用上面那张 -->
      <UFormField
        label="深色模式 Logo（可选）"
        description="深色模式下显示。不传则深色模式沿用上面的浅色 Logo"
      >
        <div class="flex items-center gap-3">
          <!-- 固定深色底预览，便于确认深色版在暗背景下的可见性 -->
          <div class="flex h-14 max-w-48 items-center justify-center rounded-lg bg-neutral-900 px-2 ring-1 ring-default">
            <img
              v-if="logoDarkUrl"
              :src="logoDarkUrl"
              alt="深色模式 Logo"
              class="max-h-full max-w-full object-contain"
            >
            <span
              v-else
              class="text-xs text-neutral-400"
            >沿用浅色 Logo</span>
          </div>
          <div class="flex flex-col gap-2 sm:flex-row">
            <UButton
              icon="i-lucide-upload"
              variant="outline"
              :loading="uploadingDarkLogo"
              @click="darkLogoInput?.click()"
            >
              上传
            </UButton>
            <input
              ref="darkLogoInput"
              type="file"
              accept="image/*,.svg"
              class="hidden"
              @change="handleDarkLogoChange"
            >
            <UButton
              v-if="logoDarkUrl"
              icon="i-lucide-trash"
              variant="ghost"
              color="error"
              @click="removeDarkLogo"
            >
              移除
            </UButton>
          </div>
        </div>
      </UFormField>

      <!-- 站点图标（方形）：折叠侧边栏与主屏幕用，和横版 Logo 分开维护 -->
      <UFormField
        label="站点图标（方形）"
        description="折叠侧边栏与手机主屏幕使用。留空时用上面的 Logo 裁成方形；两者都没有时使用内置图形（底色跟随主题色）"
      >
        <div class="flex items-center gap-3">
          <img
            :src="iconPreviewUrl"
            alt="站点图标预览"
            class="size-16 rounded-xl object-contain ring-1 ring-default"
          >
          <div class="flex flex-col gap-2 sm:flex-row">
            <UButton
              icon="i-lucide-upload"
              variant="outline"
              :loading="uploadingIcon"
              @click="iconInput?.click()"
            >
              上传
            </UButton>
            <input
              ref="iconInput"
              type="file"
              accept="image/*"
              class="hidden"
              @change="handleIconChange"
            >
            <UButton
              v-if="iconUrl"
              icon="i-lucide-trash"
              variant="ghost"
              color="error"
              @click="removeIcon"
            >
              移除
            </UButton>
          </div>
          <p class="text-xs text-muted">
            {{ iconUrl ? '当前使用上传的方形图标' : (logoUrl ? '当前使用站点 Logo 裁剪' : '当前使用内置默认图形') }}
          </p>
        </div>
      </UFormField>

      <!-- 品牌 -->
      <h3 class="text-sm font-semibold text-muted uppercase tracking-wide">
        品牌
      </h3>

      <UFormField label="站点标题">
        <UInput
          v-model="form.siteTitle"
          class="w-full"
          placeholder="RSSFed"
        />
      </UFormField>

      <UFormField label="描述">
        <UTextarea
          v-model="form.description"
          class="w-full"
          :rows="2"
          placeholder="一句话介绍当前站点"
        />
      </UFormField>

      <!-- 外观 -->
      <h3 class="text-sm font-semibold text-muted uppercase tracking-wide">
        外观
      </h3>

      <SiteColorField
        v-model="form.primaryColor"
        label="主题色"
        description="主色调（hex）。留空使用应用内置默认主题"
      />

      <UFormField
        label="皮肤"
        description="皮肤标识（占位字段：皮肤体系尚未定义，可先存名字；留空使用默认皮肤）"
      >
        <UInput
          v-model="form.skin"
          class="w-64"
          placeholder="默认"
        />
      </UFormField>

      <!-- PWA：安装到手机 -->
      <h3 class="text-sm font-semibold text-muted uppercase tracking-wide">
        PWA（安装到手机）
      </h3>

      <UAlert
        color="neutral"
        variant="soft"
        icon="i-lucide-info"
        title="站点已支持安装到手机主屏幕"
        description="浏览器读取 /api/site-settings/manifest.webmanifest 自动生成安装信息，名称、图标与配色均取自本页配置。改动后手机上需重新「添加到主屏幕」才会更新已安装图标。"
      />

      <UFormField
        label="主屏幕名称"
        description="装到主屏幕后图标下方的名字（建议 12 个字符以内）。留空时使用站点标题"
      >
        <UInput
          v-model="form.pwaShortName"
          class="w-64"
          placeholder="RSSFed"
        />
      </UFormField>

      <UFormField
        label="显示模式"
        :description="displayHint"
      >
        <USelect
          v-model="form.pwaDisplay"
          :items="displayItems"
          value-key="value"
          class="w-64"
        />
      </UFormField>

      <SiteColorField
        v-model="form.pwaThemeColor"
        label="PWA 主题色"
        description="安装后系统状态栏的着色（hex）。留空时沿用站点主题色"
      />

      <SiteColorField
        v-model="form.pwaBackgroundColor"
        label="PWA 背景色"
        description="启动画面底色，同时是图标底色（hex，会被填成不透明）。留空时沿用站点主题色"
        fallback-color="#ffffff"
        placeholder="#ffffff"
      />

      <!-- 正文嵌入：iframe 的放行规则 -->
      <h3 class="text-sm font-semibold text-muted uppercase tracking-wide">
        正文嵌入（iframe）
      </h3>

      <UAlert
        color="neutral"
        variant="soft"
        icon="i-lucide-shield-check"
        title="与订阅源同源的 iframe 自动放行"
        description="条目正文里的 iframe 默认整块移除（含 srcdoc）。与订阅源同源、或命中下面白名单的嵌入才会保留；其余一律丢弃。"
      />

      <UFormField
        label="第三方嵌入白名单"
        description="每项是一个地址前缀（如 https://www.youtube.com/embed/），只放行以它开头的 iframe 地址；与订阅源同源的嵌入不必登记。留空即不放行任何第三方嵌入。"
      >
        <UInputTags
          v-model="form.iframeWhitelist"
          class="w-full"
          :duplicate="false"
          add-on-paste
          placeholder="https://www.youtube.com/embed/"
        />
      </UFormField>

      <div class="flex justify-start">
        <UButton
          variant="outline"
          size="sm"
          icon="i-lucide-rotate-ccw"
          :disabled="whitelistDefaults.length === 0"
          @click="resetWhitelist"
        >
          恢复默认列表
        </UButton>
      </div>

      <!-- 抓取代理：哪些域名走代理 -->
      <h3 class="text-sm font-semibold text-muted uppercase tracking-wide">
        抓取代理
      </h3>

      <UAlert
        color="neutral"
        variant="soft"
        icon="i-lucide-network"
        title="只有名单内的域名走代理"
        description="名单为空时不限制：只要服务器配了代理地址，所有域名都会走代理。把被墙的源填进来，能直连的源就不会白烧代理流量。填主机名即可（如 huggingface.co），支持 example.com 匹配自身与子域。"
      />

      <UFormField
        label="走代理的域名"
        description="保存后立即对后续抓取生效，无需重启服务。改动只影响下一次抓取，已经失败的源要等下一轮调度才会恢复。"
      >
        <UInputTags
          v-model="form.proxyHosts"
          class="w-full"
          :duplicate="false"
          add-on-paste
          placeholder="huggingface.co"
        />
      </UFormField>

      <UAlert
        v-if="proxyHostsStored === null"
        color="info"
        variant="soft"
        icon="i-lucide-info"
        title="当前跟随服务器环境变量"
        :description="proxyHostsEffective.length
          ? `数据库里还没保存过名单，现在生效的是环境变量 RSS_FETCH_PROXY_HOSTS：${proxyHostsEffective.join(', ')}`
          : '数据库里还没保存过名单，环境变量 RSS_FETCH_PROXY_HOSTS 也是空的 —— 这意味着配了代理时所有域名都走代理。保存本页即可改为按名单走。'"
      />
      <UAlert
        v-else
        color="neutral"
        variant="soft"
        icon="i-lucide-check-circle"
        title="已按本页名单生效"
        :description="proxyHostsEffective.length
          ? `当前生效：${proxyHostsEffective.join(', ')}`
          : '名单为空：不限制，所有域名都会走代理。'"
      />

      <div class="flex justify-start">
        <UButton
          color="primary"
          icon="i-lucide-save"
          :loading="saving"
          @click="save"
        >
          保存设置
        </UButton>
      </div>
    </template>
  </div>
</template>
