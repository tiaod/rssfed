/**
 * 设置弹窗的全局状态。
 *
 * 设置不再是独立页面：它从侧边栏用户菜单、账户页等处以弹窗打开，
 * 用户不会因此离开当前正在读的列表 —— 这是换成弹窗的主要理由（原先 /profile?tab=1
 * 会把列表、滚动位置和阅读栏整块丢掉）。
 *
 * 状态放在 useState 里而不是组件内 ref：入口分散在布局、用户菜单、账户页，
 * 它们和弹窗不在同一棵组件树上。与 useEntryModal 同一套做法。
 */

/** 弹窗左侧导航的分区（顺序即导航顺序，见 SETTINGS_SECTIONS） */
export type SettingsSection = 'general' | 'ai' | 'data'

/**
 * 窄屏的两级结构：先给分区列表，点进去才看具体设置。
 *
 * 分区里有的说明很长（常规分区一屏放不下四张卡），窄屏再把分区导航挤成顶部一条横排标签，
 * 用户既看不全分区、内容区又被压掉一行。改成「列表 → 详情」后，每屏只承担一件事。
 * 宽屏仍是左侧导航 + 右侧内容并排，这个状态不参与。
 */
export type SettingsPane = 'menu' | 'section'

/**
 * 设置行的图标底色。
 *
 * 只做「一组行一个色系」的视觉分组，不带任何语义（红色不表示危险）；
 * 具体的类名映射在 SettingsRow 里，这里只给允许的取值，免得各处随手写 className。
 */
export type SettingsTone = 'blue' | 'purple' | 'orange' | 'red' | 'green' | 'slate'

export interface SettingsSectionMeta {
  value: SettingsSection
  label: string
  icon: string
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  { value: 'general', label: '常规', icon: 'i-lucide-settings-2' },
  { value: 'ai', label: 'AI 助手', icon: 'i-lucide-bot' },
  { value: 'data', label: '数据', icon: 'i-lucide-database' }
]

export function useSettingsModal() {
  const isOpen = useState<boolean>('settings-modal-open', () => false)
  const section = useState<SettingsSection>('settings-modal-section', () => 'general')
  const pane = useState<SettingsPane>('settings-modal-pane', () => 'menu')

  function open(next?: SettingsSection): void {
    // 不带分区 = 「打开设置」这个笼统意图：宽屏落到常规、窄屏先给分区列表；
    // 带分区 = 深链，两边都直接落到该分区，否则用户点了具体的东西还得在窄屏再点一次。
    section.value = next ?? 'general'
    pane.value = next ? 'section' : 'menu'
    isOpen.value = true
  }

  function close(): void {
    isOpen.value = false
  }

  return { isOpen, section, pane, open, close }
}
