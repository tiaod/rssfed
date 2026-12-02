import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import EditSubscriptionModal from '../../components/settings/EditSubscriptionModal.vue'
import type { EditableSubscription } from '../../components/settings/EditSubscriptionModal.vue'

/**
 * 编辑订阅弹窗：名字 / 分类 / 默认视图 / **抓取地址**都可改（bot 订阅的地址只读）。
 *
 * 盯四件事：
 *  1. 地址拿得到时展示出来，拿不到时整行不出现；
 *  2. 复制成功的反馈做在按钮自己身上（图标换 √），不弹通知；
 *  3. 改地址**必须走服务端**（只有它能重新批准 + 签名），不改地址就完全不碰那个接口；
 *  4. 地址被服务端拒时保留弹窗、把原因显示出来，而不是静默丢掉用户的输入。
 */

const testGlobals = globalThis as unknown as Record<string, unknown>

const H = vi.hoisted(() => ({
  updateSubscription: vi.fn(async () => {}),
  /** 服务端 PATCH（改地址走这里） */
  apiUpdate: vi.fn(async () => ({ ok: true as const, url: 'https://new.example/rss' })),
  /** 地址预检（改地址时先调它，等价于 /discover） */
  apiDiscover: vi.fn(async (url: string) => ({
    feedId: 'feed-1',
    url: url.trim(),
    title: '源',
    items: 1
  })),
  copy: vi.fn(async () => {}),
  /** vueuse 的 copied：复制成功后置位、到点自己收回（组件只读它） */
  copied: null as { value: boolean } | null
}))

// 剪贴板：happy-dom 里没有真实实现，只关心组件拿 copy 与 copied 做什么
vi.mock('@vueuse/core', async () => {
  const { ref } = await import('vue')
  return {
    useClipboard: () => ({
      copy: H.copy,
      copied: (H.copied ??= ref(false) as unknown as { value: boolean })
    })
  }
})

testGlobals.usePouchDb = () => ({ updateSubscription: H.updateSubscription })
testGlobals.useApi = () => ({
  feeds: { updateSubscription: H.apiUpdate, discover: H.apiDiscover }
})

const toastAdd = vi.fn()
testGlobals.useToast = () => ({ add: toastAdd })

beforeEach(() => {
  H.updateSubscription.mockReset()
  H.updateSubscription.mockResolvedValue(undefined)
  H.apiUpdate.mockReset()
  H.apiUpdate.mockResolvedValue({ ok: true, url: 'https://new.example/rss' })
  H.apiDiscover.mockReset()
  H.apiDiscover.mockImplementation(async (url: string) => ({
    feedId: 'feed-1',
    url: url.trim(),
    title: '源',
    items: 1
  }))
  H.copied = null
  H.copy.mockReset()
  // 与真实实现一致：复制成功时把 copied 置位
  H.copy.mockImplementation(async () => {
    if (H.copied) {
      H.copied.value = true
    }
  })
  toastAdd.mockReset()
})

/** 地址行：字段标签 + 值都要能定位到 */
function fieldByLabel(wrapper: ReturnType<typeof mount>, label: string) {
  return wrapper.findAll('.uformfield').find(f => f.find('.label').text() === label)
}

function copyButton(wrapper: ReturnType<typeof mount>) {
  return wrapper.get('button[aria-label="复制订阅源地址"]')
}

/** 保存按钮：校验中会改文案，所以按「保存 / 检查中」两种都认 */
function saveButton(wrapper: ReturnType<typeof mount>) {
  const hit = wrapper.findAll('button').find(b => /^(保存|检查中…)$/.test(b.text()))
  if (!hit) throw new Error('弹窗里没有保存按钮')
  return hit
}

const STUBS = {
  UModal: {
    name: 'UModal',
    props: ['open', 'title', 'ui'],
    template: '<div class="umodal"><slot name="body" /><slot name="footer" /></div>'
  },
  UForm: {
    name: 'UForm',
    emits: ['submit'],
    template: '<form @submit.prevent="$emit(\'submit\')"><slot /></form>'
  },
  UFormField: {
    name: 'UFormField',
    props: ['label', 'description', 'hint'],
    template: '<div class="uformfield"><span class="label">{{ label }}</span><span class="desc">{{ description }}</span><slot /></div>'
  },
  // 原生 blur / keydown 要往上冒：组件在 UInput 上挂了 @blur / @keydown.enter，
  // 真实 Nuxt UI 会把这些透传到内部 <input>，替身必须做同样的事，否则测不到「失焦才校验」。
  UInput: {
    name: 'UInput',
    props: ['modelValue', 'placeholder', 'readonly', 'disabled', 'trailing', 'ui', 'title'],
    emits: ['update:modelValue', 'blur', 'keydown'],
    template: '<div class="uinput"><input :value="modelValue" :readonly="readonly" :disabled="disabled" :placeholder="placeholder" :title="title" @input="$emit(\'update:modelValue\', $event.target.value)" @blur="$emit(\'blur\', $event)" @keydown="$emit(\'keydown\', $event)"><slot name="trailing" /></div>'
  },
  UTooltip: {
    name: 'UTooltip',
    props: ['text', 'content'],
    template: '<span class="utooltip" :data-text="text"><slot /></span>'
  },
  USelect: {
    name: 'USelect',
    props: ['modelValue', 'items', 'valueKey'],
    emits: ['update:modelValue'],
    template: '<select class="uselect"><option v-for="i in items" :key="i.value" :value="i.value">{{ i.label }}</option></select>'
  },
  UAlert: {
    name: 'UAlert',
    props: ['color', 'variant', 'title', 'icon'],
    template: '<div class="ualert">{{ title }}</div>'
  },
  UButton: {
    name: 'UButton',
    props: ['icon', 'label', 'color', 'variant', 'size', 'loading', 'ariaLabel', 'disabled'],
    emits: ['click'],
    template: '<button class="ubtn" :aria-label="ariaLabel" :data-icon="icon" :data-color="color" :data-variant="variant" :data-loading="loading ? \'true\' : undefined" :disabled="disabled" @click="$emit(\'click\')"><slot>{{ label }}</slot></button>'
  },
  UIcon: {
    name: 'UIcon',
    props: ['name'],
    template: '<i class="uicon" :data-icon="name" />'
  }
}

function mountModal(subscription: EditableSubscription | null) {
  return mount(EditSubscriptionModal, { props: { subscription }, global: { stubs: STUBS } })
}

describe('EditSubscriptionModal 订阅源地址', () => {
  it('feed 订阅：地址可改（不再是禁用框）', () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '腾讯云开发者',
      category: '技术团队与博客',
      feedUrl: 'https://example.com/feed.xml'
    })

    const field = fieldByLabel(wrapper, '订阅源地址')
    expect(field).toBeTruthy()

    const input = field!.find('input')
    expect(input.element.value).toBe('https://example.com/feed.xml')
    expect(input.attributes('disabled')).toBeUndefined()
    // 悬停能看全（单行框装不下长地址）
    expect(input.attributes('title')).toBe('https://example.com/feed.xml')
  })

  it('bot 订阅：地址是联邦身份，仍是禁用框', () => {
    const wrapper = mountModal({ feedId: 'bot:42', title: '验证机器人', kind: 'bot', feedUrl: '@alice@rss.example.com' })

    const input = fieldByLabel(wrapper, '订阅源地址')!.find('input')
    expect(input.element.value).toBe('@alice@rss.example.com')
    expect(input.attributes('disabled')).toBeDefined()
  })

  it('取不到地址（离线 / 未订阅）：整行不渲染，其余字段照常', () => {
    const wrapper = mountModal({ feedId: 'bot:42', title: '验证机器人' })

    expect(fieldByLabel(wrapper, '订阅源地址')).toBeUndefined()
    expect(fieldByLabel(wrapper, '显示名称')).toBeTruthy()
  })

  it('点复制按钮亮 √（不弹通知），vueuse 收回 copied 后图标复原', async () => {
    const wrapper = mountModal({ feedId: 'feed-1', title: '源', feedUrl: 'https://example.com/feed.xml' })
    expect(copyButton(wrapper).attributes('data-icon')).toBe('i-lucide-copy')

    await copyButton(wrapper).trigger('click')
    await flushPromises()
    await nextTick()

    expect(H.copy).toHaveBeenCalledWith('https://example.com/feed.xml')
    const done = wrapper.get('button[aria-label="已复制订阅源地址"]')
    expect(done.attributes('data-icon')).toBe('i-lucide-copy-check')
    expect(done.attributes('data-color')).toBe('success')
    // 轻提示就够了：不弹右下角通知
    expect(toastAdd).not.toHaveBeenCalled()

    // vueuse 到点把 copied 收回（copiedDuring），图标与配色跟着复原
    H.copied!.value = false
    await nextTick()
    expect(copyButton(wrapper).attributes('data-icon')).toBe('i-lucide-copy')
    expect(copyButton(wrapper).attributes('data-color')).toBe('neutral')
  })

  it('复制没成功（copied 没置位）：保持复制图标，也不弹通知', async () => {
    H.copy.mockImplementation(async () => {})
    const wrapper = mountModal({ feedId: 'feed-1', title: '源', feedUrl: 'https://example.com/feed.xml' })

    await copyButton(wrapper).trigger('click')
    await flushPromises()
    await nextTick()

    expect(copyButton(wrapper).attributes('data-icon')).toBe('i-lucide-copy')
    expect(toastAdd).not.toHaveBeenCalled()
  })

  it('没改地址：完全不打服务端接口，只写本地补丁', async () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '旧名字',
      category: '技术团队与博客',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[0]!.setValue('新名字')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    // 地址没变 → 不走服务端（否则每次改名都要一次 PATCH，还得等它重新签名）
    expect(H.apiUpdate).not.toHaveBeenCalled()
    expect(H.updateSubscription).toHaveBeenCalledTimes(1)
    const [feedId, patch] = H.updateSubscription.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(feedId).toBe('feed-1')
    expect(Object.keys(patch).sort()).toEqual(['category', 'title', 'view'])
    expect(patch.title).toBe('新名字')
  })

  it('打字期间不发任何请求', async () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    const input = wrapper.findAll('.uinput input')[1]!
    for (const ch of 'https://new.example/rss') {
      await input.setValue((input.element as HTMLInputElement).value + ch)
      await flushPromises()
    }

    expect(H.apiDiscover).not.toHaveBeenCalled()
  })

  it('失焦也不校验（只有点保存才校验）', async () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    const input = wrapper.findAll('.uinput input')[1]!
    await input.setValue('https://new.example/rss')
    await input.trigger('blur')
    await flushPromises()

    expect(H.apiDiscover).not.toHaveBeenCalled()
  })

  it('校验期间显示加载状态：按钮转圈禁用、文案换成「检查中…」、地址框下面提示在检查', async () => {
    // 卡住 /discover，好观察「保存点下去、校验还没回来」这段中间态
    let release!: () => void
    H.apiDiscover.mockImplementation((url: string) => new Promise((resolve) => {
      release = () => resolve({ feedId: 'feed-1', url, title: '源', items: 1 })
    }))

    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('https://new.example/rss')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    // 校验是保存的第一步，不能等它回来才让按钮转圈 —— 等待期间看起来像没点上
    const pending = saveButton(wrapper)
    expect(pending.text()).toBe('检查中…')
    expect(pending.attributes('data-loading')).toBe('true')
    expect(pending.attributes('disabled')).toBeDefined()

    // 地址框下面有文字提示，且地址框本身禁用（校验期间改地址会让结果对不上）
    expect(wrapper.text()).toContain('正在检查订阅源')
    expect(wrapper.findAll('.uinput input')[1]!.attributes('disabled')).toBeDefined()

    // 校验期间复制按钮换成转圈，免得把「检查中」误读成「复制中」
    expect(wrapper.find('button[aria-label="复制订阅源地址"]').exists()).toBe(false)

    release()
    await flushPromises()

    // 校验通过 → 继续走 PATCH，加载状态收干净
    expect(H.apiUpdate).toHaveBeenCalledTimes(1)
    expect(saveButton(wrapper).text()).toBe('保存')
    expect(saveButton(wrapper).attributes('data-loading')).toBeUndefined()
    expect(wrapper.text()).not.toContain('正在检查订阅源')
  })

  it('校验失败后加载状态收起，按钮回到「保存」可再试', async () => {
    H.apiDiscover.mockRejectedValue({ data: { error: '拒绝访问内网/保留地址：127.0.0.1' } })
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('http://127.0.0.1:5984/rss')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(saveButton(wrapper).text()).toBe('保存')
    expect(saveButton(wrapper).attributes('data-loading')).toBeUndefined()
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(wrapper.findAll('.uinput input')[1]!.attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).toContain('拒绝访问内网')
  })

  it('连点保存时只校验一次（等待期间不接受第二次提交）', async () => {
    let release!: () => void
    H.apiDiscover.mockImplementation((url: string) => new Promise((resolve) => {
      release = () => resolve({ feedId: 'feed-1', url, title: '源', items: 1 })
    }))

    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('https://new.example/rss')
    const button = saveButton(wrapper)
    await button.trigger('click')
    await flushPromises()
    // 按钮此时 disabled，但直接再触发一次事件也不能再发一轮（防的是真实的快速双击）
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(H.apiDiscover).toHaveBeenCalledTimes(1)

    release()
    await flushPromises()
    expect(H.apiUpdate).toHaveBeenCalledTimes(1)
  })

  it('点保存才开始校验：先 /discover，通过后再 PATCH 并写本地', async () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('https://new.example/rss')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(H.apiDiscover).toHaveBeenCalledTimes(1)
    expect(H.apiDiscover).toHaveBeenCalledWith('https://new.example/rss')
    expect(H.apiUpdate).toHaveBeenCalledTimes(1)
    const [feedId, body] = H.apiUpdate.mock.calls[0] as unknown as [string, { url: string }]
    expect(feedId).toBe('feed-1')
    expect(body.url).toBe('https://new.example/rss')
    expect(H.updateSubscription).toHaveBeenCalledTimes(1)
    expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({ color: 'success' }))
  })

  it('校验失败：提示原因，什么都不写、弹窗不关', async () => {
    H.apiDiscover.mockRejectedValue({ data: { error: '拒绝访问内网/保留地址：127.0.0.1' } })
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('http://127.0.0.1:5984/rss')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    // 原因显示在地址框下面
    expect(wrapper.text()).toContain('拒绝访问内网')
    // 校验没过 → 不 PATCH、不写本地、不弹成功提示、也不 emit 关闭
    expect(H.apiUpdate).not.toHaveBeenCalled()
    expect(H.updateSubscription).not.toHaveBeenCalled()
    expect(toastAdd).not.toHaveBeenCalled()
    expect(wrapper.emitted('saved')).toBeUndefined()
  })

  it('离线（校验请求失败）：同样提示原因，不保存', async () => {
    H.apiDiscover.mockRejectedValue(new Error('Failed to fetch'))
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('https://new.example/rss')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Failed to fetch')
    expect(H.apiUpdate).not.toHaveBeenCalled()
    expect(H.updateSubscription).not.toHaveBeenCalled()
  })

  it('校验通过后用服务端规范化后的地址（去掉首尾空白）', async () => {
    H.apiDiscover.mockResolvedValue({
      feedId: 'feed-1',
      url: 'https://new.example/rss',
      title: '源',
      items: 1
    })
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('  https://new.example/rss  ')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    const [, body] = H.apiUpdate.mock.calls[0] as unknown as [string, { url: string }]
    expect(body.url).toBe('https://new.example/rss')
  })

  it('改了地址又改回原值：不校验、不 PATCH，只写本地', async () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    const input = wrapper.findAll('.uinput input')[1]!
    await input.setValue('https://new.example/rss')
    await input.setValue('https://example.com/feed.xml')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(H.apiDiscover).not.toHaveBeenCalled()
    expect(H.apiUpdate).not.toHaveBeenCalled()
    expect(H.updateSubscription).toHaveBeenCalledTimes(1)
  })

  it('空地址：不发请求，直接提示', async () => {
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('   ')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(H.apiDiscover).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('地址不能为空')
    expect(H.updateSubscription).not.toHaveBeenCalled()
  })

  it('校验通过但 PATCH 失败：显示错误且不写本地补丁', async () => {
    H.apiUpdate.mockRejectedValue({ data: { error: '连不上服务端' } })
    const wrapper = mountModal({
      feedId: 'feed-1',
      title: '源',
      feedUrl: 'https://example.com/feed.xml'
    })

    await wrapper.findAll('.uinput input')[1]!.setValue('https://new.example/rss')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.find('.ualert').text()).toContain('连不上服务端')
    expect(H.updateSubscription).not.toHaveBeenCalled()
    expect(toastAdd).not.toHaveBeenCalled()
  })
})
