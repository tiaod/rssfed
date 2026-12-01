export default defineAppConfig({
  ui: {
    colors: {
      primary: 'green',
      neutral: 'slate'
    },
    /**
     * 徽标（UBadge）的字号下限。
     *
     * Nuxt UI v4 的默认尺寸阶梯是按拉丁字母校准的：`xs` 是 `text-[8px]`、`sm` 是 `text-[10px]`。
     * 这两个尺寸在中文界面上**基本读不出来** —— 订阅管理页的状态徽标（「错误」「活跃」）、
     * 分组计数、筛选标签上的数字都挤在 8–10px，放大看是糊的，正常看只剩色块。
     *
     * 汉字没有小写字母那种 x-height，8px 下笔画会粘在一起；可读下限约 11px。
     * 所以这里把 `xs`/`sm` 抬到 11px/12px，同时把内边距补回来（字号变大后原来的
     * `py-0.5`/`py-1` 会让文字贴着上下边框）。
     *
     * 只覆盖 `size` 这一个维度：颜色、变体（solid/soft/subtle/outline）全部沿用默认值。
     * `md` 及以上本来就在 12px 起步，不动。
     *
     * 合并语义：Nuxt UI 用 tailwind-variants 的 `extend` 深合并（见 Badge.vue 的
     * `tv({ extend: tv(theme), ...appConfig.ui?.badge })`），所以这里只写 `base`，
     * 同尺寸下的 `leadingIcon`/`trailingIcon` 尺寸不会被一起抹掉。
     */
    badge: {
      variants: {
        size: {
          xs: {
            base: 'text-[11px]/4 px-1.5 py-0.5'
          },
          sm: {
            base: 'text-xs px-2 py-0.5'
          }
        }
      }
    }
  }
})
