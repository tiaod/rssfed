import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SubscriptionItem from '../../components/settings/SubscriptionItem.vue'
import type { FeedSubscriptionItem } from '../../types/rss'

/**
 * 订阅卡片里的错误呈现。
 *
 * 这里钉住的是**信息可见性**，不是样式：
 *  1. 摘要（是什么问题）**不用点就能看见** —— 旧版整块藏在「错误详情」后面，
 *     一排红框各写四个字，用户得逐个展开才知道自己那 11 个源出了什么事；
 *  2. 原始错误与失败次数才折叠 —— 它们是证据，不是结论；
 *  3. 被自动停止的源有「重试抓取」出口 —— 服务端的文案里写着「点重试继续」，
 *     旧版界面上并没有那个按钮。
 */

const H = vi.hoisted(() => ({
  getFeedImageUrl: vi.fn(async () => undefined)
}))

/**
 * 组件是 `import { usePouchDb } from '~/composables/usePouchDb'` 显式引入的（不是 Nuxt 自动导入），
 * 所以挂全局桩拦不到 —— 必须 mock 模块本身。不这样做的话 onMounted 里会调到真实现，
 * 而它第一行就是 `useNuxtApp()`（单测环境没有），每个用例都会漏出一条未处理的 rejection。
 */
vi.mock('~/composables/usePouchDb', () => ({
  usePouchDb: () => ({ getFeedImageUrl: H.getFeedImageUrl })
}))

const STUBS = {
  UCard: { template: '<div class="ucard"><slot /></div>' },
  UAvatar: { props: ['src', 'text', 'alt', 'size', 'color'], template: '<span class="uavatar">{{ text }}</span>' },
  UBadge: { props: ['color', 'variant', 'size', 'label'], template: '<span class="ubadge"><slot>{{ label }}</slot></span>' },
  UButton: {
    props: ['icon', 'size', 'variant', 'color', 'label', 'loading', 'ariaLabel'],
    emits: ['click'],
    template: '<button class="ubutton" :aria-label="ariaLabel" @click="$emit(\'click\')">{{ label }}</button>'
  },
  UIcon: { props: ['name'], template: '<i class="uicon" :data-name="name" />' }
}

function sub(overrides: Partial<FeedSubscriptionItem> = {}): FeedSubscriptionItem {
  return {
    feedId: 'f1',
    title: 'Expreview | 超能网',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    ...overrides
  }
}

function mountItem(props: { subscription: FeedSubscriptionItem, retrying?: boolean }) {
  return mount(SubscriptionItem, {
    props,
    global: { stubs: STUBS }
  })
}

/**
 * 确保详情处于**展开**状态。
 *
 * 不能无脑点一下：未知错误默认就是展开的（原文是唯一有用的信息），
 * 再点一次反而收起来了。所以按 aria-expanded 判断当前状态。
 */
async function ensureExpanded(wrapper: ReturnType<typeof mount>) {
  const toggle = expandToggle(wrapper)
  if (toggle.attributes('aria-expanded') === 'false') await toggle.trigger('click')
  return toggle
}

/** 展开那枚按钮（按可见文案定位，避免依赖内部类名） */
function expandToggle(wrapper: ReturnType<typeof mount>) {
  // 文案随是否有历史变化：查看原始错误 / 查看错误历史 / 收起错误详情
  const hit = wrapper.findAll('button').find(b => /查看原始错误|查看错误历史|收起错误详情/.test(b.text()))
  if (!hit) throw new Error('卡片里没有展开详情的按钮')
  return hit
}

beforeEach(() => {
  H.getFeedImageUrl.mockReset()
  H.getFeedImageUrl.mockResolvedValue(undefined)
})

describe('SubscriptionItem 的错误呈现', () => {
  it('摘要不用展开就能看见（这是用户打开这一页的原因）', () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorStatus: 404,
        errorStreak: 6,
        errorMessage: 'HTTP 404'
      })
    })

    // 标题级摘要（"地址不存在（HTTP 404）"）直接可见
    expect(wrapper.text()).toContain('地址不存在')
    // 且给了怎么办
    expect(wrapper.text()).toContain('编辑')
    // 原始错误此时**还没**出现：它在折叠区里
    expect(wrapper.text()).not.toContain('HTTP 404：源站说这个地址不存在')
  })

  it('展开后才显示原始错误与失败次数', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorCode: 'ETIMEDOUT',
        errorStreak: 60,
        errorMessage: '代理失败（connect ETIMEDOUT）；直连也失败（connect ETIMEDOUT）'
      })
    })

    await expandToggle(wrapper).trigger('click')

    // 原始错误原样在：报障时这是唯一证据，不该被改写
    expect(wrapper.text()).toContain('ETIMEDOUT')
    expect(wrapper.find('pre').text()).toContain('ETIMEDOUT')
    // 服务端计数也要给（"失败了几次"是排查最先问的）
    expect(wrapper.text()).toContain('连续失败 60 次')
  })

  it('展开按钮反映展开状态（aria-expanded + 文案切换）', async () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorCode: 'ENOTFOUND', errorMessage: 'getaddrinfo ENOTFOUND x' })
    })

    const toggle = expandToggle(wrapper)
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')

    expect(expandToggle(wrapper).attributes('aria-expanded')).toBe('true')
    expect(expandToggle(wrapper).text()).toContain('收起')
  })

  it('被自动停止的源：按钮说「重试抓取」，因为服务端文案指向它', () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorName: 'FeedParseError',
        errorStreak: 11,
        errorStoppedReason: '连续 11 次无法解析成订阅源（可能已不是 RSS/Atom，或返回了登录页/维护页）',
        errorMessage: 'Unrecognized feed format'
      })
    })

    expect(wrapper.text()).toContain('已自动停止抓取')
    expect(wrapper.text()).toContain('重试抓取')
    // 停止的源不会再自己重试，不能说"下一轮会恢复"
    expect(wrapper.text()).not.toContain('自动重试；多数情况下下一轮就会恢复')
  })

  it('其它错误态也给「立即重试」（改完地址后这是最直接的确认方式）', () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorStatus: 503, errorMessage: 'HTTP 503' })
    })
    expect(wrapper.text()).toContain('立即重试')
  })

  /**
   * 结构性问题（404 / 403 / 不是订阅源）不该主推「重试」。
   *
   * 这类失败重试一万次也是同一个结果，摆一个显眼的「立即重试」等于骗用户点。
   * 真正该做的是改地址，所以主按钮是「编辑地址」，重试降级成文字链接
   * （源站可能刚修好，想立刻验证一下是合理诉求，只是不该更显眼）。
   */
  it('404 主推「编辑地址」，重试降级为次要入口', () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorStatus: 404, errorMessage: 'HTTP 404' })
    })
    expect(wrapper.text()).toContain('编辑地址')
    expect(wrapper.text()).toContain('仍要重试')
    expect(wrapper.text()).not.toContain('立即重试')
  })

  it('点「编辑地址」抛 edit、点「仍要重试」抛 retry（各走各的）', async () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorStatus: 404, errorMessage: 'HTTP 404' })
    })
    const editBtn = wrapper.findAll('button').find(b => b.text() === '编辑地址')
    await editBtn!.trigger('click')
    expect(wrapper.emitted('edit')).toHaveLength(1)
    expect(wrapper.emitted('retry')).toBeUndefined()

    const retryBtn = wrapper.findAll('button').find(b => b.text() === '仍要重试')
    await retryBtn!.trigger('click')
    expect(wrapper.emitted('retry')).toHaveLength(1)
  })

  it('网络类失败仍主推「立即重试」（重试对它有意义）', () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorCode: 'ETIMEDOUT', errorStreak: 2, errorMessage: 'ETIMEDOUT' })
    })
    expect(wrapper.text()).toContain('立即重试')
    expect(wrapper.text()).not.toContain('编辑地址')
  })

  it('403 这类用户改不了的失败不推「编辑地址」（换地址没用）', () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorStatus: 403, errorMessage: 'HTTP 403' })
    })
    expect(wrapper.text()).toContain('403')
    // 站点拒绝我们 —— 换哪个地址都一样，不该引导用户去改地址
    expect(wrapper.text()).not.toContain('编辑地址')
    // 但「过一会儿再看看」仍然要有入口，否则用户以为界面死了
    expect(wrapper.text()).toContain('立即重试')
  })

  it('点重试会抛出 retry 事件', async () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorCode: 'ETIMEDOUT', errorMessage: 'timeout' })
    })
    const retryBtn = wrapper.findAll('button').find(b => /立即重试|重试抓取/.test(b.text()))
    await retryBtn!.trigger('click')
    expect(wrapper.emitted('retry')).toHaveLength(1)
  })

  it('retrying 时重试按钮转圈（防连点）', () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorMessage: 'timeout' }),
      retrying: true
    })
    const btn = wrapper.findAll('button').find(b => /重试/.test(b.text()))
    expect(btn!.classes()).toContain('ubutton')
    // 桩把 loading 暴露成属性，真实 UButton 会转圈
    expect(wrapper.props('retrying')).toBe(true)
  })

  /**
   * 认不出的错误：**原文默认展开**。
   *
   * 既然没认出来，原文就是唯一有价值的信息，不该再让用户多点一次。
   * 这是「前端负责翻译」这个设计的兜底价值 —— 没覆盖的情况信息也不会被藏起来。
   */
  it('未知错误默认展开原文（不让人多点一次才看到唯一有用的信息）', () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorStreak: 4,
        errorMessage: 'ECC_SOMETHING_WE_HAVE_NEVER_SEEN'
      })
    })

    expect(wrapper.text()).toContain('抓取失败')
    // 原文已经在页面上，不需要展开
    expect(wrapper.find('pre').text()).toContain('ECC_SOMETHING_WE_HAVE_NEVER_SEEN')
    expect(expandToggle(wrapper).attributes('aria-expanded')).toBe('true')
  })

  it('已分类的错误默认收起（结论已在摘要里说清）', () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorStatus: 404, errorMessage: 'HTTP 404' })
    })
    expect(wrapper.text()).toContain('地址不存在')
    expect(wrapper.find('pre').exists()).toBe(false)
    expect(expandToggle(wrapper).attributes('aria-expanded')).toBe('false')
  })

  it('原文里同时列出结构化事实（报障时比一句自然语言有用）', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorStatus: 502,
        errorStreak: 7,
        lastErrorAt: '2026-05-01T10:00:00.000Z',
        errorMessage: 'HTTP 502'
      })
    })
    await expandToggle(wrapper).trigger('click')
    expect(wrapper.text()).toContain('连续失败 7 次')
    expect(wrapper.text()).toContain('HTTP 502')
  })

  it('停止原因与服务端原文分开渲染（它们不是同一件事）', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorName: 'FeedParseError',
        errorStreak: 11,
        errorStoppedReason: '连续 11 次无法解析成订阅源',
        errorMessage: 'Unrecognized feed format'
      })
    })
    expect(wrapper.text()).toContain('已自动停止抓取')
    // 停止结论在摘要区
    expect(wrapper.text()).toContain('连续 11 次无法解析成订阅源')
    await expandToggle(wrapper).trigger('click')
    // 抓取原文在详情区
    expect(wrapper.find('pre').text()).toContain('Unrecognized feed format')
  })

  /**
   * 错误历史：连续失败期间报过的**不同**错误。
   *
   * 摘要行只说得清「最后一次失败」。一个源连续失败几十次时中间可能换过错误
   * （先 502 源站挂 → 后来 ETIMEDOUT 网络也不通了），只看最后一条会把前一个
   * 问题完全掩盖掉，排查方向就错了。
   */
  it('多条错误历史都列出来（这正是用户要的「一并显示」）', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorStreak: 62,
        errorMessage: 'connect ETIMEDOUT',
        errorHistory: [
          { errorMessage: 'HTTP 502', errorStatus: 502, at: '2026-05-01T10:00:00.000Z', lastAt: '2026-05-01T12:00:00.000Z', count: 58 },
          { errorMessage: 'connect ETIMEDOUT', errorCode: 'ETIMEDOUT', at: '2026-05-01T13:00:00.000Z', lastAt: '2026-05-01T14:00:00.000Z', count: 4 }
        ]
      })
    })

    await ensureExpanded(wrapper)
    const text = wrapper.text()

    // 两种错误都要能看到各自的分类结论
    expect(text).toContain('源站自己出错了')
    expect(text).toContain('连不上目标站点')
    // 原文也都在（证据不能被概括吞掉）
    expect(wrapper.find('ul').text()).toContain('HTTP 502')
    expect(wrapper.find('ul').text()).toContain('ETIMEDOUT')
    // 重复次数要标出来
    expect(text).toContain('×58')
    expect(text).toContain('×4')
  })

  it('有历史时展开按钮改说「错误历史」（那才是新增的东西）', () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorMessage: 'HTTP 502',
        errorHistory: [
          { errorMessage: 'HTTP 502', errorStatus: 502, at: '2026-05-01T10:00:00.000Z', lastAt: '2026-05-01T12:00:00.000Z', count: 3 }
        ]
      })
    })
    expect(expandToggle(wrapper).text()).toContain('错误历史')
  })

  it('历史里已含最后一次错误时，不再单独重复渲染一遍原文', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorMessage: 'HTTP 502',
        errorStatus: 502,
        errorHistory: [
          { errorMessage: 'HTTP 502', errorStatus: 502, at: '2026-05-01T10:00:00.000Z', lastAt: '2026-05-01T12:00:00.000Z', count: 3 }
        ]
      })
    })
    await ensureExpanded(wrapper)

    // 历史条目里已经有一条，不该再多一个 pre 把同一句话显示第二遍
    expect(wrapper.findAll('pre')).toHaveLength(0)
    expect(wrapper.text()).toContain('HTTP 502')
  })

  it('历史里认不出的错误用原文开头当标题（不能显示成一句空概括）', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorMessage: 'Weird: something odd',
        errorHistory: [
          { errorMessage: 'Weird: something nobody classified', at: '2026-05-01T10:00:00.000Z', lastAt: '2026-05-01T10:00:00.000Z', count: 1 }
        ]
      })
    })
    await ensureExpanded(wrapper)
    expect(wrapper.find('ul').text()).toContain('Weird: something nobody classified')
  })

  it('历史按旧 → 新排（最新的在最后，符合时间线直觉）', async () => {
    const wrapper = mountItem({
      subscription: sub({
        status: 'error',
        errorMessage: 'C',
        errorHistory: [
          { errorMessage: 'A', at: '2026-05-01T10:00:00.000Z', lastAt: '2026-05-01T10:00:00.000Z', count: 1 },
          { errorMessage: 'B', at: '2026-05-01T11:00:00.000Z', lastAt: '2026-05-01T11:00:00.000Z', count: 1 },
          { errorMessage: 'C', at: '2026-05-01T12:00:00.000Z', lastAt: '2026-05-01T12:00:00.000Z', count: 1 }
        ]
      })
    })
    await ensureExpanded(wrapper)

    const items = wrapper.findAll('ul > li')
    expect(items).toHaveLength(3)
    expect(items[0]!.text()).toContain('A')
    expect(items[2]!.text()).toContain('C')
  })

  it('没有历史时退回只显示最新原文（老数据兼容）', async () => {
    const wrapper = mountItem({
      subscription: sub({ status: 'error', errorMessage: 'HTTP 403', errorStatus: 403 })
    })
    await ensureExpanded(wrapper)

    expect(wrapper.find('ul').exists()).toBe(false)
    expect(wrapper.find('pre').text()).toContain('HTTP 403')
  })

  it('非错误状态不渲染错误块', () => {
    const wrapper = mountItem({ subscription: sub({ status: 'active' }) })
    expect(wrapper.text()).not.toContain('查看原始错误')
    expect(wrapper.find('pre').exists()).toBe(false)
  })

  it('错误但既没原文也没计数时：如实说明，且不给一个点了没反应的按钮', () => {
    const wrapper = mountItem({ subscription: sub({ status: 'error' }) })
    expect(wrapper.text()).toContain('抓取失败')
    expect(wrapper.text()).toContain('没有留下具体原因')
    // 没有任何可展开的内容，就不该有展开按钮
    expect(wrapper.findAll('button').some(b => /原始错误|错误历史|错误详情/.test(b.text()))).toBe(false)
  })

  it('编辑与取消订阅两个动作仍然各自抛出事件', async () => {
    const wrapper = mountItem({ subscription: sub() })
    await wrapper.get('button[aria-label="编辑"]').trigger('click')
    await wrapper.get('button[aria-label="取消订阅"]').trigger('click')
    expect(wrapper.emitted('edit')).toHaveLength(1)
    expect(wrapper.emitted('remove')).toHaveLength(1)
  })
})
