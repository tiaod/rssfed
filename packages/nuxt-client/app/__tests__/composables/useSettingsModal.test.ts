import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { Ref } from 'vue'
import { SETTINGS_SECTIONS, useSettingsModal } from '../../composables/useSettingsModal'

/**
 * 设置弹窗的状态层。
 *
 * 要盯的是两件事：入口打开时落在哪个分区、关掉再打开不会记住上一次的分区
 * （否则从某个深链进过一次后，之后每次点「设置」都落到同一处）。
 */

// 复刻 Nuxt auto-import：useState 按 key 全局单例（同一 key 必须拿到同一个 ref）
const nuxtGlobals = globalThis as unknown as Record<string, unknown>
const stateCache = new Map<string, Ref<unknown>>()
nuxtGlobals.useState = vi.fn(<T>(key: string, init: () => T) => {
  if (!stateCache.has(key)) stateCache.set(key, ref<T>(init()) as Ref<unknown>)
  return stateCache.get(key) as Ref<T>
})

beforeEach(() => {
  // 每个用例都从全新的 useState 缓存开始，等于「重新加载页面后第一次打开设置」
  stateCache.clear()
})

describe('useSettingsModal', () => {
  it('分区清单覆盖三个分区，顺序即导航顺序', () => {
    expect(SETTINGS_SECTIONS.map(item => item.value)).toEqual(['general', 'ai', 'data'])
  })

  it('open() 默认打开常规；带参数时落在该分区', () => {
    const modal = useSettingsModal()
    expect(modal.isOpen.value).toBe(false)

    modal.open()
    expect(modal.isOpen.value).toBe(true)
    expect(modal.section.value).toBe('general')

    modal.close()
    modal.open('ai')
    expect(modal.section.value).toBe('ai')
  })

  it('open() 不带分区时窄屏先落到分区列表', () => {
    const modal = useSettingsModal()

    modal.open('data')
    expect(modal.pane.value).toBe('section')
    modal.close()

    // 「打开设置」这个笼统意图：窄屏应先给列表，宽屏无视 pane、直接显示常规
    modal.open()
    expect(modal.pane.value).toBe('menu')
    expect(modal.section.value).toBe('general')
  })

  it('close() 之后再 open() 不会记住上一次的分区', () => {
    const modal = useSettingsModal()

    modal.open('data')
    modal.close()
    modal.open()

    // 记住的话，用户点「设置」会莫名其妙落到「数据」上
    expect(modal.section.value).toBe('general')
  })
})
