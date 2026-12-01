import { describe, it, expect, beforeEach, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'

/**
 * 设置弹窗 →「数据」分区：同步日志的展开时机。
 *
 * 这里要钉住的只有一件事：**默认折叠** —— 日志是调试面板，不该每次打开设置都为了它多打一个接口。
 *
 * 曾经还有一条「时间线侧栏点了『查看同步日志』→ 挂载即展开」的用例：那个深链入口已经拆掉了，
 * 时间线右栏的失败源改去订阅管理（见 TimelineSidebar.test.ts 与 utils/subscriptionFilter）。
 * 现在这一块是纯粹的「想看的自己展开」，因此挂载一律不请求。
 *
 * 注意：本组件用到的 composable 都是 Nuxt 自动导入（源码里没有 import 语句），
 * `vi.mock` 拦不到，只能挂全局桩 —— 与项目里其它组件测试同一套做法。
 */

const H = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  loadMore: vi.fn(),
  clear: vi.fn(),
  loadBackgroundSync: vi.fn(async () => {}),
  clearBackgroundSync: vi.fn()
}))

vi.mock('~/composables/useStorageEstimate', async () => {
  const { ref } = await import('vue')
  return {
    formatBytes: () => '0 B',
    useStorageEstimate: () => ({
      info: ref(null),
      loading: ref(false),
      supported: ref(false),
      refresh: vi.fn()
    })
  }
})

vi.mock('~/composables/useLocalDbCleanup', async () => {
  const { ref } = await import('vue')
  return {
    useLocalDbCleanup: () => ({
      supported: ref(false),
      scanning: ref(false),
      cleaning: ref(false),
      error: ref(null),
      accountCount: ref(0),
      canClean: ref(false),
      scan: vi.fn(),
      clean: vi.fn()
    })
  }
})

// 自动导入的那些（源码里没有 import 语句）只能挂全局桩
const nuxtGlobals = globalThis as unknown as Record<string, unknown>

nuxtGlobals.useUserStore = () => ({ user: { id: 'user-a' } })
nuxtGlobals.useToast = () => ({ add: vi.fn() })
nuxtGlobals.usePouchDb = () => ({
  syncStatuses: reactive({}),
  resetLocalData: vi.fn(),
  syncNow: vi.fn()
})
nuxtGlobals.useTimelineLog = () => ({
  events: ref([]),
  sources: ref([]),
  heartbeat: ref(null),
  loaded: ref(false),
  loading: ref(false),
  clearing: ref(false),
  error: ref(null),
  canLoadMore: ref(false),
  load: H.load,
  loadMore: H.loadMore,
  clear: H.clear
})

nuxtGlobals.useBackgroundSyncLog = () => ({
  events: ref([]),
  summary: ref({ ok: 0, failed: 0, lastOkAt: null, supported: null }),
  loading: ref(false),
  clearing: ref(false),
  loaded: ref(false),
  load: H.loadBackgroundSync,
  clear: H.clearBackgroundSync
})

const STUBS = {
  UCard: { template: '<div><slot /></div>' },
  UButton: {
    inheritAttrs: false,
    props: ['label'],
    emits: ['click'],
    template: '<button v-bind="$attrs" @click="$emit(\'click\')">{{ label }}<slot /></button>'
  },
  UAlert: { template: '<div><slot /></div>' },
  UBadge: { template: '<span><slot /></span>' },
  UModal: { template: '<div><slot name="body" /><slot name="footer" /></div>' }
}

async function mountSection() {
  const { default: SettingsDataSection } = await import('../../components/settings/SettingsDataSection.vue')
  const wrapper = mount(SettingsDataSection, { global: { stubs: STUBS } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  H.load.mockReset().mockResolvedValue(undefined)
  H.loadBackgroundSync.mockReset().mockResolvedValue(undefined)
})

describe('SettingsDataSection（设置 → 数据）', () => {
  it('同步日志默认折叠，挂载时不请求', async () => {
    const wrapper = await mountSection()

    // 折叠态的标志：只有那个「查看」按钮，没有「刷新 / 清空」这一排
    expect(H.load).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('同步日志')
  })

  it('点「查看」才拉一次服务端日志', async () => {
    const wrapper = await mountSection()

    const viewButton = wrapper.findAll('button').find(b => b.text() === '查看')
    expect(viewButton).toBeDefined()
    await viewButton!.trigger('click')
    await flushPromises()

    expect(H.load).toHaveBeenCalledTimes(1)
    // 展开后才有「刷新 / 清空」这一排操作
    expect(wrapper.text()).toContain('刷新')
  })
})

/**
 * 后台同步面板（本机 IndexedDB 日志）。
 *
 * 与服务端日志面板是两块独立面板，各自的折叠状态互不影响：点开其中一块不该顺手把另一块
 * 也拉一遍 —— 两份日志查的是完全不同的两种「同步」。
 */
describe('SettingsDataSection → 后台同步面板', () => {
  it('默认折叠，且挂载时不读本地日志', async () => {
    await mountSection()

    expect(H.loadBackgroundSync).not.toHaveBeenCalled()
  })

  it('点开后只读本地那份，不连带服务端日志', async () => {
    const wrapper = await mountSection()

    // 两个面板各有一个「查看」，后台同步那个是第二个
    const viewButtons = wrapper.findAll('button').filter(b => b.text() === '查看')
    expect(viewButtons.length).toBeGreaterThanOrEqual(2)

    await viewButtons[viewButtons.length - 1]!.trigger('click')
    await flushPromises()

    expect(H.loadBackgroundSync).toHaveBeenCalledTimes(1)
    expect(H.load).not.toHaveBeenCalled()
  })
})
