import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TimelineSidebar from '../../components/TimelineSidebar.vue'

/**
 * 时间线右栏：手动刷新按钮 + 失败源的出口。
 *
 * 手动刷新要钉住的是「点下去有反应」这件事本身 —— 这一栏最早的毛病就是按钮点了完全没动静：
 * 自动刷新走 60 秒缓存，点一下既没有网络请求、也没有 loading、更没有文案变化，
 * 用户只能怀疑按钮坏了。所以这里断言三条可观测的反馈：
 *   1. 点按钮触发一次刷新调用；
 *   2. 刷新进行中按钮处于 loading（`data-loading`），结束后收回；
 *   3. 结束后给出 toast（而不是静默完成）。
 *
 * 「有源抓取失败」那一块另有一个出口：它必须去**订阅管理并落在错误筛选**上。
 * 早先这个位置指向设置弹窗里的同步日志，那份流水讲的是「服务端每轮干了什么」，
 * 回答不了「这几个源怎么了」—— 那是订阅管理里每条的错误详情负责的事。
 *
 * 数据源全部替身：这条用例只关心组件与 `useTimelineSidebar` 的接线，不重测汇总口径
 * （那些在 utils/syncStatusSummary / readingStats 的单测里）。
 */
const H = vi.hoisted(() => ({
  refreshNow: vi.fn(),
  toastAdd: vi.fn(),
  /** 由 refreshNow 替身驱动的 loading（真实现里是 composable 的 refreshing） */
  refreshing: null as { value: boolean } | null,
  /** 失败源名单（替身订阅列表算出来的结果） */
  problemSources: null as { value: { items: { id: string, title: string }[], more: number, known: boolean } } | null
}))

vi.mock('~/composables/useTimelineSidebar', async () => {
  const { ref } = await import('vue')
  H.refreshing = ref(false) as unknown as { value: boolean }
  H.problemSources = ref({ items: [], more: 0, known: true }) as unknown as typeof H.problemSources
  return {
    useTimelineSidebar: () => ({
      syncState: ref('success'),
      syncLabel: ref('同步成功'),
      lastSyncedText: ref('刚刚'),
      cloudText: ref('600.0 MB · 6400 条'),
      localText: ref('700.0 MB'),
      problemSources: H.problemSources,
      feedCount: ref(128),
      /**
       * 替身照抄真实现的契约：进来先把 refreshing 置真、出去置假。
       * 加载态由组件渲染，这里只负责让那个 ref 真的动起来。
       */
      refreshNow: (...args: unknown[]) => {
        H.refreshing!.value = true
        return Promise.resolve(H.refreshNow(...args)).finally(() => {
          H.refreshing!.value = false
        })
      },
      refreshing: H.refreshing,
      digest: ref({ today: 36, week: 188, total: 1495, saved: 2, savedUnread: 0 }),
      digestLoaded: ref(true)
    })
  }
})

const testGlobals = globalThis as unknown as Record<string, unknown>
testGlobals.useToast = () => ({ add: H.toastAdd })

const STUBS = {
  UCard: {
    name: 'UCard',
    template: '<div><slot name="header" /><slot /></div>'
  },
  UTooltip: {
    name: 'UTooltip',
    props: ['text'],
    template: '<div class="tooltip" :data-text="text"><slot /></div>'
  },
  /**
   * UButton 替身要**把 `to` 透出来**：失败源出口的可观测事实就是「它指向哪个地址」，
   * 真组件最终渲染成 NuxtLink，桩不转发 to 就无从断言。
   */
  UButton: {
    name: 'UButton',
    inheritAttrs: false,
    props: ['loading', 'icon', 'to'],
    emits: ['click'],
    template: '<button v-bind="$attrs" :data-loading="String(loading)" :data-to="to" @click="$emit(\'click\')"><slot /></button>'
  },
  ULink: {
    name: 'ULink',
    props: ['to'],
    template: '<a><slot /></a>'
  }
}

function mountSidebar() {
  return mount(TimelineSidebar, { global: { stubs: STUBS } })
}

/** 卡片头部那颗刷新按钮（无障碍名是它的稳定标识，文案另有 tooltip） */
function refreshButton(wrapper: ReturnType<typeof mountSidebar>) {
  return wrapper.get('button[aria-label="重新读取同步状态"]')
}

/** 「有源抓取失败」那个出口按钮：卡片里唯一带 to 的按钮 */
function problemSourcesLink(wrapper: ReturnType<typeof mountSidebar>) {
  return wrapper.find('button[data-to]:not([aria-label])')
}

beforeEach(() => {
  H.refreshNow.mockReset()
  H.toastAdd.mockReset()
  H.problemSources!.value = { items: [], more: 0, known: true }
})

describe('TimelineSidebar 的手动刷新', () => {
  it('点刷新就真的刷一轮，结束后给 toast', async () => {
    H.refreshNow.mockResolvedValue(true)
    const wrapper = mountSidebar()

    await refreshButton(wrapper).trigger('click')
    await flushPromises()

    expect(H.refreshNow).toHaveBeenCalledTimes(1)
    expect(H.toastAdd).toHaveBeenCalledWith(expect.objectContaining({ title: '已刷新' }))
  })

  it('刷新进行中按钮是 loading，完成后收回', async () => {
    let finish!: (value: boolean) => void
    H.refreshNow.mockReturnValue(new Promise<boolean>((resolve) => {
      finish = resolve
    }))
    const wrapper = mountSidebar()

    await refreshButton(wrapper).trigger('click')
    await flushPromises()
    // 转起来的那一下就是「点到了」的证据：否则几百毫秒里界面一片死寂
    expect(refreshButton(wrapper).attributes('data-loading')).toBe('true')

    finish(true)
    await flushPromises()
    expect(refreshButton(wrapper).attributes('data-loading')).toBe('false')
  })

  it('重入被 composable 拒掉时不再多报一次「已刷新」', async () => {
    H.refreshNow.mockResolvedValue(false)
    const wrapper = mountSidebar()

    await refreshButton(wrapper).trigger('click')
    await flushPromises()

    // 上一轮还在跑：事实是什么都没发生，就不能给成功提示
    expect(H.toastAdd).not.toHaveBeenCalled()
  })

  it('tooltip 说明这是「跳过缓存」的重新读取，而不只是刷新界面', () => {
    const wrapper = mountSidebar()
    const tooltip = wrapper.get('.tooltip')

    expect(tooltip.attributes('data-text')).toContain('重新读取')
  })
})

describe('TimelineSidebar 的失败源出口', () => {
  it('没有失败源时整块不出现（不留一个通往空列表的链接）', () => {
    const wrapper = mountSidebar()

    expect(wrapper.text()).not.toContain('有源抓取失败')
    expect(problemSourcesLink(wrapper).exists()).toBe(false)
  })

  it('出口指向订阅管理，并直接落在「错误」筛选上', () => {
    H.problemSources!.value = {
      items: [{ id: 'a', title: 'B站 每周必看' }],
      more: 8,
      known: true
    }
    const wrapper = mountSidebar()

    expect(wrapper.text()).toContain('有源抓取失败')
    expect(wrapper.text()).toContain('另有 8 个')
    // 不带筛选就落在一百多条订阅的「全部」上，用户还得自己再找一遍
    expect(problemSourcesLink(wrapper).attributes('data-to')).toBe('/subscriptions?status=error')
  })
})

/**
 * 栏内滚动的前提条件。
 *
 * 这一栏是 `flex-col` + `overflow-y-auto`，而卡片是它的 flex 子项、默认 `flex-shrink: 1`：
 * 窗口一矮，浏览器会先把卡片**压得比内容还矮**，而不是让它们溢出。后果不是「不好看」而是
 * 「内容没了」—— 卡片里的文字被裁掉，而卡片自身的 scrollHeight 等于 clientHeight，
 * 于是这一栏的滚动条也不出现，用户看到一张「已经到底」的卡、却读不到后半段。
 *
 * 这条用例钉住那个类名：`[&>*]:shrink-0` 少了，上面整套行为会静默退回去 ——
 * 浏览器里看大屏一切正常，只有矮窗口才露出来，正是最容易漏掉的那种回归。
 */
describe('TimelineSidebar 的滚动前提', () => {
  it('卡片作为 flex 子项不收缩，溢出交给这一栏去滚', () => {
    const aside = mountSidebar().get('aside')

    expect(aside.classes()).toContain('overflow-y-auto')
    expect(aside.classes()).toContain('[&>*]:shrink-0')
  })
})
