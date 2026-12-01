import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SubscriptionManager from '../../components/settings/SubscriptionManager.vue'

/**
 * 订阅管理列表把服务端状态**透传**到卡片。
 *
 * ## 为什么专门盯这件事
 *
 * `load()` 里的 `applyStatuses` 是手工挑字段重建对象的：它从本地订阅文档取标题/分类，
 * 从服务端订阅列表取抓取状态。这种"挑字段"的写法有一个安静的失效模式 ——
 * 漏掉一个字段**不会有类型错误**（源对象类型更宽），只会表现为「界面上看不出是什么问题」。
 *
 * 实际踩过：errorKind / errorStatus / errorStreak 忘了透传，于是所有出错订阅的卡片
 * 都退化成通用的「抓取失败」，服务端辛苦判出来的 404/403/502 分类全被丢在半路。
 */

const H = vi.hoisted(() => ({
  listSubscriptions: vi.fn(async () => [] as unknown[]),
  listGroupViews: vi.fn(async () => ({})),
  removeSubscription: vi.fn(async () => {}),
  getFeedUrl: vi.fn(async () => undefined),
  apiSubscriptions: vi.fn(async () => [] as unknown[])
}))

const testGlobals = globalThis as unknown as Record<string, unknown>
testGlobals.usePouchDb = () => ({
  listSubscriptions: H.listSubscriptions,
  listGroupViews: H.listGroupViews,
  removeSubscription: H.removeSubscription,
  getFeedUrl: H.getFeedUrl
})
testGlobals.useApi = () => ({
  feeds: { subscriptions: H.apiSubscriptions, refetchSubscription: vi.fn(async () => ({ ok: true })) }
})
// 订阅卡片自己会拉图标，这里整个替身掉：本文件只关心状态字段有没有流到它手上
testGlobals.useToast = () => ({ add: vi.fn() })

vi.mock('~/components/settings/SubscriptionItem.vue', () => ({
  default: {
    name: 'SubscriptionItem',
    props: ['subscription', 'retrying'],
    // 把收到的 subscription 摊成可断言文本：字段名:值
    template: '<div class="sub-item" :data-sub="JSON.stringify(subscription)" />'
  }
}))
vi.mock('~/components/settings/EditSubscriptionModal.vue', () => ({
  default: { name: 'EditSubscriptionModal', props: ['subscription'], emits: ['close', 'saved'], template: '<div />' }
}))
vi.mock('~/components/settings/OpmlImportModal.vue', () => ({
  default: { name: 'OpmlImportModal', props: ['open'], emits: ['imported'], template: '<div />' }
}))

const STUBS = {
  UAlert: { props: ['color', 'variant', 'title', 'icon'], template: '<div class="ualert">{{ title }}<slot name="description" /><slot name="actions" /></div>' },
  UTabs: { props: ['modelValue', 'items', 'content', 'size'], template: '<div class="utabs"><slot /></div>' },
  UButton: { props: ['icon', 'size', 'variant', 'color', 'label', 'ariaLabel', 'title', 'to'], template: '<button class="ubutton">{{ label }}</button>' },
  UInput: { props: ['modelValue', 'icon', 'placeholder', 'clearable'], template: '<input class="uinput">' },
  UBadge: { props: ['label', 'color', 'variant', 'size', 'icon'], template: '<span class="ubadge">{{ label }}<slot /></span>' },
  UIcon: { props: ['name'], template: '<i class="uicon" />' },
  USkeleton: { template: '<div class="uskeleton" />' },
  UModal: { props: ['open', 'title', 'ui'], template: '<div class="umodal"><slot name="body" /><slot name="footer" /></div>' },
  UDropdownMenu: { props: ['items', 'content'], template: '<div class="udropdown"><slot /></div>' },
  TransitionGroup: { template: '<div class="tgroup"><slot /></div>' }
}

function localSub(id: string) {
  return { id, title: `源 ${id}`, siteUrl: 'https://e.com', createdAt: '2026-01-01T00:00:00.000Z' }
}

/** 列表里各卡片收到的 subscription 对象 */
function renderedSubs(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll('.sub-item').map(el => JSON.parse(el.attributes('data-sub')!)) as Array<Record<string, unknown>>
}

async function mountAndSettle() {
  const wrapper = mount(SubscriptionManager, { global: { stubs: STUBS } })
  // 两段：本地先上屏，随后服务端状态合并进来
  await flushPromises()
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  H.listSubscriptions.mockReset()
  H.listGroupViews.mockReset()
  H.apiSubscriptions.mockReset()
  H.listGroupViews.mockResolvedValue({})
  H.listSubscriptions.mockResolvedValue([localSub('f1')])
})

describe('SubscriptionManager 透传抓取失败信息', () => {
  it('失败事实（原文 + 结构化字段）都要流到卡片上', async () => {
    H.apiSubscriptions.mockResolvedValue([{
      feedId: 'f1',
      title: '源 f1',
      status: 'error',
      errorMessage: 'HTTP 502',
      errorStatus: 502,
      errorCode: 'ECONNRESET',
      errorName: 'HttpStatusError',
      errorStreak: 7,
      lastErrorAt: '2026-05-01T10:00:00.000Z',
      lastFetchedAt: '2026-05-01T10:00:00.000Z'
    }])

    const wrapper = await mountAndSettle()
    const [sub] = renderedSubs(wrapper)

    // 少任何一个，卡片就只剩一个笼统的「抓取失败」
    expect(sub!.errorMessage).toBe('HTTP 502')
    expect(sub!.errorStatus).toBe(502)
    expect(sub!.errorCode).toBe('ECONNRESET')
    expect(sub!.errorName).toBe('HttpStatusError')
    expect(sub!.errorStreak).toBe(7)
    expect(sub!.lastErrorAt).toBe('2026-05-01T10:00:00.000Z')
  })

  it('错误历史也要透传（连续失败期间换过的错误）', async () => {
    H.apiSubscriptions.mockResolvedValue([{
      feedId: 'f1',
      status: 'error',
      errorMessage: 'connect ETIMEDOUT',
      errorStreak: 62,
      errorHistory: [
        { errorMessage: 'HTTP 502', errorStatus: 502, at: '2026-05-01T10:00:00.000Z', lastAt: '2026-05-01T12:00:00.000Z', count: 58 },
        { errorMessage: 'connect ETIMEDOUT', errorCode: 'ETIMEDOUT', at: '2026-05-01T13:00:00.000Z', lastAt: '2026-05-01T14:00:00.000Z', count: 4 }
      ]
    }])

    const wrapper = await mountAndSettle()
    const [sub] = renderedSubs(wrapper)

    // 丢了它，卡片就只显示最后一次错误，中间换过什么完全看不到
    expect(sub!.errorHistory).toHaveLength(2)
    expect((sub!.errorHistory as Array<Record<string, unknown>>)[0]!.message ?? (sub!.errorHistory as Array<Record<string, unknown>>)[0]!.errorMessage).toBe('HTTP 502')
  })

  it('服务端的「自动停止」结论也要透传（它决定重试是不是主按钮）', async () => {
    H.apiSubscriptions.mockResolvedValue([{
      feedId: 'f1',
      status: 'error',
      errorMessage: 'Unrecognized feed format',
      errorName: 'FeedParseError',
      errorStreak: 11,
      errorStoppedReason: '连续 11 次无法解析成订阅源'
    }])

    const wrapper = await mountAndSettle()
    const [sub] = renderedSubs(wrapper)

    expect(sub!.errorStoppedReason).toBe('连续 11 次无法解析成订阅源')
  })

  it('本地信息（标题/分类/地址）与服务端状态各取一处，不互相覆盖', async () => {
    H.listSubscriptions.mockResolvedValue([{ ...localSub('f1'), category: '科技·资讯' }])
    H.apiSubscriptions.mockResolvedValue([{
      feedId: 'f1',
      title: '服务端的标题（不该用）',
      status: 'error',
      errorMessage: 'ENOTFOUND',
      errorCode: 'ENOTFOUND',
      errorStreak: 3
    }])

    const wrapper = await mountAndSettle()
    const [sub] = renderedSubs(wrapper)

    // 标题/分类来自用户自己的库（可离线改），状态来自服务端
    expect(sub!.title).toBe('源 f1')
    expect(sub!.category).toBe('科技·资讯')
    expect(sub!.errorCode).toBe('ENOTFOUND')
  })

  it('服务端不可达时保持「活跃」默认值，而不是把列表变空', async () => {
    H.apiSubscriptions.mockRejectedValue(new Error('offline'))

    const wrapper = await mountAndSettle()
    const subs = renderedSubs(wrapper)

    expect(subs).toHaveLength(1)
    expect(subs[0]!.status).toBe('active')
    expect(subs[0]!.errorMessage).toBeUndefined()
  })

  it('正常订阅不带错误字段（卡片不该渲染错误块）', async () => {
    H.apiSubscriptions.mockResolvedValue([{ feedId: 'f1', status: 'active', lastFetchedAt: '2026-05-01T10:00:00.000Z' }])

    const wrapper = await mountAndSettle()
    const [sub] = renderedSubs(wrapper)

    expect(sub!.status).toBe('active')
    expect(sub!.errorMessage).toBeUndefined()
  })
})
