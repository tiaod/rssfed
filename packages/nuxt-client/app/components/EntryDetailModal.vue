<script setup lang="ts">
import { nextTick, ref, computed, watch, reactive, onMounted, onBeforeUnmount, defineAsyncComponent } from 'vue'
import type { RssEntry } from '~/types/rss'
import EntryToolbar from '~/components/EntryToolbar.vue'
// 打开即已读、全文懒取、上一篇/下一篇、工具栏的已读与收藏：与宽屏阅读栏共用同一份口径
import { useEntryDetail } from '~/composables/useEntryDetail'
import { entryShortcutOf, openOriginalInNewTab } from '~/utils/entryShortcuts'
import 'swiper/css'

// Swiper 仅在前端按需加载（ClientOnly 包裹 + 异步组件），避免拖慢首屏与 SSR 水合差异
const SwiperView = defineAsyncComponent(() => import('swiper/vue').then(m => m.Swiper))
const SwiperSlideView = defineAsyncComponent(() => import('swiper/vue').then(m => m.SwiperSlide))

const {
  isOpen,
  currentEntry,
  entries,
  closeEntry,
  goPrev,
  goNext,
  canGoPrev,
  canGoNext,
  isLastWithNoMore
} = useEntryModal()
const { settings } = useSettings()
const toast = useToast()

// 详情相关的状态与动作（含「到尽头时的提示」）都在共享 composable 里，见 useEntryDetail
const {
  // 顶栏按钮自己带一套（EntryToolbar），这里要的是快捷键那条路径：m/s 直接调这两个
  toggleRead,
  toggleStar,
  details,
  loadingIds,
  detailEntry,
  detailLoading,
  detailFailed,
  detailFailures,
  detailViewKey,
  loadDetail,
  retryDetail,
  fetchFullEntry,
  displayOf,
  isLoading,
  navWithHint: navEntryWithHint
} = useEntryDetail()

/** 翻页：尽头提示由共享 composable 发，弹窗这边额外把页码亮回来（正文滚动时它会被隐去） */
function navWithHint(dir: -1 | 1) {
  if (navEntryWithHint(dir)) revealCounter()
}

/**
 * 当前正在读的条目；关掉之后为 null。
 *
 * closeEntry() 只把 isOpen 置回 false，currentEntry 会留着上一篇（退场动画期间 DOM 还在）——
 * 顶栏若直接读它，工具栏就会在关掉的那一刻仍作用到那篇上。所以顶栏一律认 active，
 * 与宽屏阅读栏同一口径。
 */
const active = computed(() => (isOpen.value ? currentEntry.value : null))

// 小屏设备（手机）始终全屏；大屏按设置：选「全屏」档时也全屏
const isSmallScreen = ref(false)
const isFullscreen = computed(() => isSmallScreen.value || settings.value.entryModalSize === 'fullscreen')
// 只有「全屏 + 不固定顶/底栏」才让整个模态随 overlay 滚动（那样顶/底栏本就该跟着文章走）。
// 居中弹窗不走这条路：它曾经也是 scrollable，等于把整个卡片塞进 overlay 里滚，
// 结果工具栏（页脚）要读到文末才够得着——桌面端最常见的那条路径恰恰最难受。
// 改成非 scrollable 后，卡片自己定高、正文在 body 内滚，顶/底栏始终贴边。
const isScrollable = computed(() => isFullscreen.value && !settings.value.fixedBars)

let mql: MediaQueryList | null = null
function onScreenChange(event: MediaQueryListEvent) {
  isSmallScreen.value = event.matches
}

// ── 上一篇/下一篇（非全屏路径保留原样）──

// 切换条目时把 window 与正文所在的所有可滚动祖先统一归零，避免停留在上一篇的阅读位置。
// 居中弹窗的滚动容器是 body（UModal 非 scrollable 档由 body 内滚），全屏固定栏是 slide 内部，
// 所以这里不认定某一个节点，而是从正文节点往上把每个可滚动祖先都归零。
const bodyRef = ref<HTMLElement | null>(null)

/**
 * 当前正显示的正文高度（px）。
 *
 * 切篇时全文要先加载，这段时间让骨架屏按这个高度铺开撑住弹窗尺寸，
 * 就不会出现「先缩成小骨架、再弹成新正文」的两次尺寸变化。
 */
const detailSkeletonHeight = ref(0)

watch(
  [isOpen, () => currentEntry.value?.id],
  ([open, id]) => {
    if (isFullscreen.value) {
      if (open) scheduleAlign(false)
      return
    }
    if (!open) return
    // 记下此刻（DOM 还是上一篇正文）的高度给骨架屏用。
    // 只记有效值：关闭后正文节点已卸载、量不到高度，就沿用上一次的值，
    // 这样重新打开弹窗也会按上次阅读的正文尺寸撑住，而不是先缩成小骨架再弹开。
    const shownHeight = bodyRef.value?.offsetHeight ?? 0
    if (shownHeight) detailSkeletonHeight.value = shownHeight
    nextTick(resetScroll)
    loadDetail(id)
  },
  { immediate: true }
)

// ── 正文切换的淡入淡出 ──
//
// 弹窗高度由正文长度决定，切篇时框体尺寸必然要变。给高度本身做过渡观感并不好
// （长文收短像被「抽走」），所以尺寸就让它一步到位，只让内容交叉淡入淡出：
// 新内容（或骨架屏）立刻占据正常流、框体高度随之确定，旧内容退场时改为绝对定位并裁切，
// 两层叠着淡入淡出，既不会出现空窗，也不会先塌再弹。

function resetScroll() {
  if (!import.meta.client || typeof window === 'undefined') return
  window.scrollTo(0, 0)
  if (!bodyRef.value) return
  let el: HTMLElement | null = bodyRef.value
  while (el) {
    if (
      el.scrollHeight > el.clientHeight
      && (el.style.overflowY === 'auto' || el.style.overflowY === 'scroll'
        || /(auto|scroll)/.test(getComputedStyle(el).overflowY))
    ) {
      el.scrollTop = 0
    }
    el = el.parentElement
  }
}

/**
 * 正文区的 pointerdown：只抵消遮罩层那一次 preventDefault，不阻断冒泡。
 *
 * 背景：`scrollable` 的模态（全屏但不固定顶/底栏这一档）在 DOM 上把内容嵌在遮罩层里面，
 * 而 reka-ui 给遮罩层挂了 `pointerdown` + `.left.prevent`（原意只是「点遮罩本身别选中东西」）。
 * 事件从正文冒泡上去同样会被 preventDefault —— 浏览器随后就不再补发 mousedown，
 * 没有 mousedown，鼠标拖选根本不会开始，正文于是「选不中」。
 *
 * 但这里不能像原来那样 stopPropagation：reka-ui 的「点击外部关闭」状态机
 * （DismissableLayer/utils.ts 的 usePointerDownOutside）靠「层内的 pointerdown 冒泡到 document
 * 时把 isPointerInsideDOMTree 归位」来收尾。事件被掐在正文层就到不了 document，
 * 「刚才点在层内」这个标记会一直留着 —— 下一次点遮罩时它被误判成「这次也在层内」，弹窗不关；
 * 再点一次才关（即「点一下正文，再点遮罩要关两次」）。
 *
 * 所以保留完整冒泡，只把这一路上的 preventDefault 换成空操作：遮罩层那个处理器
 * 除了 preventDefault 什么都不做，置空它等价于「没有遮罩层时的默认行为」——
 * 浏览器照常补发 mousedown、正文可以拖选，而 reka-ui 的状态机也能收到这次 pointerdown 自己收尾。
 * 正文里更深的处理器（链接、图片放大、Swiper 手势）在本函数之前就已跑完，不受影响。
 */
function neutralizeOverlayPreventDefault(event: PointerEvent) {
  // 只有 scrollable 时正文才嵌在遮罩层里；遮罩层那个处理器也只对左键 preventDefault（.left）
  if (!isScrollable.value || event.button !== 0) return
  event.preventDefault = () => {}
}

// 非全屏（居中弹窗）在触屏设备上的原生划卡：横向位移足够、接近水平、速度够快才翻页
const touchStart = { x: 0, y: 0, t: 0 }

function onTouchStart(e: TouchEvent) {
  const t = e.touches[0]
  if (!t) return
  touchStart.x = t.clientX
  touchStart.y = t.clientY
  touchStart.t = performance.now()
}

function onTouchEnd(e: TouchEvent) {
  const t = e.changedTouches[0]
  if (!t) return
  const dx = t.clientX - touchStart.x
  const dy = t.clientY - touchStart.y
  const dt = performance.now() - touchStart.t
  if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx) * 1.2 || dt > 500) return
  navWithHint(dx < 0 ? 1 : -1)
}

// ── 全屏路径：用 Swiper 做「上一篇/下一篇」划卡 ──
//
// 为避免一次性渲染整份列表，Swiper 只铺当前篇两侧「真实存在」的物理槽：
// 列表中部仍是三槽 [上一篇][当前][下一篇]，当前篇在对齐到它的中间位；
// 贴到第一篇/最后一篇时不再塞空的占位槽——那一侧没有滑道可滑，滑过去就是
// Swiper 自带的边缘回弹，而不是一整页「已经是第一篇了」的提示。
// 系统触发（打开、键盘 ←/→、桌面浮钮）都会重新把滑块对齐到当前篇所在槽位。

/** 过渡动画时长（毫秒） */
const SWIPE_SPEED = 300

// Swiper 实例方法带强 `this` 约束，这里只保留本组件用到的最小面，
// 赋值时做一次类型放松即可，不影响运行时
interface LinkSwiper {
  destroyed: boolean
  activeIndex: number
  slides: HTMLElement[]
  update(): void
  slideTo(index: number, speed?: number, runCallbacks?: boolean): void
}

const swiperInst = ref<LinkSwiper | null>(null)
/** 正处于我们程序化位移（slideTo）引起的过渡中：该次 transitionend 一律吞掉，避免二次翻页 */
const aligning = ref(false)
let alignTimer: ReturnType<typeof setTimeout> | undefined

function clearAlignTimer() {
  if (alignTimer) {
    clearTimeout(alignTimer)
    alignTimer = undefined
  }
}

/**
 * 当前条目所在的物理索引：中部三槽恒为 1；只有上一篇或只有下一篇时是 0 / 1，
 * 单篇则是 0。因为没有空槽参与占位，靠这个值来代替原先写死的「中间槽 = 1」。
 */
function currentSlideIndex() {
  const found = slots.value.findIndex(s => s.raw?.id === currentEntry.value?.id)
  return found >= 0 ? found : 0
}

/** 静默或带动画地把滑块拨回到当前篇所在槽位 */
function alignOrbit(withAnim = false) {
  const sw = swiperInst.value
  if (!sw || sw.destroyed) return
  // 闸门只在「带动画的位移」时开启：动画过程会产生 transitionend，需要防自家的位移回灌成一次翻页。
  // 静默复位（speed 0）是瞬间到位、不产生过渡事件，就不该锁帧——否则刚打开弹窗的那约 720ms
  // 窗口会把紧接着的用户第一次划卡误判成「自己的过渡」而吞掉，表现为首篇划不动。
  if (withAnim) {
    aligning.value = true
    clearAlignTimer()
    // 兜底：万一这次位移没有走到 transitionend（例如宽度未变化被跳过），也定时放开闸门
    alignTimer = setTimeout(() => {
      aligning.value = false
    }, SWIPE_SPEED + 420)
  }
  sw.update()
  sw.slideTo(currentSlideIndex(), withAnim ? SWIPE_SPEED : 0)
}

function scheduleAlign(withAnim = false) {
  nextTick(() => {
    // 抹平后再把当前篇的正文滚回顶部，避免跳到之前读到一半的位置
    const activeSlide = swiperInst.value?.slides[currentSlideIndex()]
    if (activeSlide) activeSlide.scrollTop = 0
    alignOrbit(withAnim)
  })
}

function onSwiperReady(sw: unknown) {
  swiperInst.value = sw as LinkSwiper
  slidesWaitTicks = 0
  waitForSlidesThenAlign()
}

// SwiperView/SwiperSlideView 都是懒加载异步组件，冷启动首次打开时根组件会比子槽更早挂载，
// 此时 onSwiperReady 拿到的是 slides=0 的半成品实例：updateSlides 推不出有效网格
// （slidesGrid 空、snapGrid 只剩 [0]），横向划卡会原地不动、直到关掉重开才恢复。
// 这里等真正的 slide 子件挂载到位（通常一两帧，热缓存时第一帧即就绪）再对齐。
const ALIGN_WAIT_FRAMES = 30
let slidesWaitTicks = 0
function waitForSlidesThenAlign() {
  const sw = swiperInst.value
  if (!sw || sw.destroyed) return
  if (sw.slides.length > 0 || slidesWaitTicks >= ALIGN_WAIT_FRAMES) {
    scheduleAlign(false)
    return
  }
  slidesWaitTicks += 1
  requestAnimationFrame(waitForSlidesThenAlign)
}

function onTransitionEnd() {
  const wasAligning = aligning.value
  aligning.value = false
  clearAlignTimer()
  revealCounter() // 任何一次划卡落定（包括切到新一篇）都把页码亮回来
  const cur = currentSlideIndex()
  const pos = swiperInst.value?.activeIndex
  if (pos === undefined) return
  if (wasAligning) {
    // 我们自己的程序化位移所致的过渡：不翻页。若落点偏离当前槽（理论上不该发生，
    // 但极端时序下可能残留），就地静默纠正，别让滑块悬在错位上等着下一次手势
    if (pos !== cur) alignOrbit(false)
    return
  }
  if (pos === cur) return
  const dir = pos > cur ? 1 : -1
  const toNext = dir === 1
  if (toNext && canGoNext.value) {
    goNext()
    return
  }
  if (!toNext && canGoPrev.value) {
    goPrev()
    return
  }
  // 起点/终点：轻轻弹回中间并有提示，与键盘/浮钮共用文案
  if (toNext) {
    if (isLastWithNoMore()) toast.add({ title: '没有下一篇了', color: 'neutral' })
  } else if (!canGoPrev.value) {
    toast.add({ title: '已经是第一篇了', color: 'neutral' })
  }
  alignOrbit(true)
}

// 打开弹窗时对齐一次（打开前异步 Swiper 可能尚未就绪，交给 onSwiperReady 兜底）
watch(isOpen, (open) => {
  if (open) scheduleAlign(false)
})

// ── 三槽窗口：与 useEntryModal 的列表联动 ──

const idx = computed(() => {
  const cur = currentEntry.value
  if (!cur) return -1
  return entries.value.findIndex(e => e.id === cur.id)
})

interface Slot {
  raw: RssEntry | null
  hint: string
}

const slots = computed<Slot[]>(() => {
  const cur = currentEntry.value
  const i = idx.value
  const list = entries.value
  if (!isOpen.value || i < 0 || list.length === 0) {
    return cur ? [{ raw: cur, hint: '' }] : [{ raw: null, hint: '' }]
  }
  // 只铺真实存在的邻项：第一篇不铺「上一篇」空槽、最后一篇不铺「下一篇」空槽，
  // 让那一侧的边缘直接由 Swiper 挡住，不再出现占位提示页
  const arr: Slot[] = []
  if (i - 1 >= 0) arr.push({ raw: list[i - 1]!, hint: '' })
  arr.push({ raw: list[i]!, hint: '' })
  if (i + 1 < list.length) arr.push({ raw: list[i + 1]!, hint: '' })
  return arr
})

// 槽内全文懒取：给三槽的每个条目补齐全文（命中缓存的跳过），未命中先展示骨架。
// 三槽预取是划卡全屏档特有的（阅读栏一次只显示一篇），所以这里自己读本地库
function hydrateSlots() {
  if (!isOpen.value) return
  for (const s of slots.value) {
    const raw = s.raw
    if (!raw || details.has(raw.id) || loadingIds.has(raw.id)) continue
    // 深链打开时 currentEntry 本身就是全文（openEntry(full)），不必再读一遍库
    if (raw.content?.trim()) continue
    loadingIds.add(raw.id)
    void hydrateOne(raw)
  }
}

/**
 * 取单个槽的全文。
 *
 * 失败（读取错误或本地库暂无这条）只记进 detailFailures，**不把投影塞进 details**：
 * 投影没有 content，一旦当成全文缓存下来，这个槽就会永久显示空白正文（之前就是这样，
 * 只能刷新页面才恢复）。失败态由模板给出重试入口。
 */
async function hydrateOne(raw: RssEntry) {
  detailFailures.delete(raw.id)
  try {
    const full = await fetchFullEntry(raw.id)
    if (full) details.set(raw.id, full)
    else detailFailures.add(raw.id)
  } catch {
    detailFailures.add(raw.id)
  } finally {
    loadingIds.delete(raw.id)
  }
}

/** 某个槽的全文是否取不到（模板据此显示「加载失败 + 重试」而不是空正文） */
function isDetailFailed(raw: RssEntry | null): boolean {
  return !!raw && detailFailures.has(raw.id)
}

/** 失败槽的重试：重新取这一篇的全文 */
function retrySlot(raw: RssEntry | null) {
  if (!raw || loadingIds.has(raw.id)) return
  loadingIds.add(raw.id)
  void hydrateOne(raw)
}

// 当前位置/总数（顶栏右侧页码）。列表上下文缺失（深链直接打开、条目已不在列表里）时不显示，
// 而不是画一个「0 / 0」—— 与宽屏阅读栏同一口径
const counterLabel = computed(() => {
  const i = idx.value
  if (!active.value || i < 0) return ''
  return `${i + 1} / ${entries.value.length}`
})

// 阅读时（正文向下滚动超过阈值）隐去顶栏页码，滑回顶部或左右翻页结束时再浮出。
// 滚动容器不唯一（居中弹窗是 body 内滚，全屏固定栏是 slide 内滚，全屏不固定栏是整个 overlay），
// 但 scroll 事件在捕获阶段仍会向上传播，挂在 document 上用 capture 就能统一收齐。
const COUNTER_HIDE_GAP = 24
const showingCounter = ref(true)

function syncCounterOnScroll(e: Event) {
  if (!isOpen.value) return
  const scroller = e.target
  // document 走整体页面向下滚动量
  if (scroller === document) {
    showingCounter.value = window.scrollY <= COUNTER_HIDE_GAP
    return
  }
  // 其余情形为可滚动元素；用 instanceof Element 收窄后读取 scrollTop
  if (!(scroller instanceof Element)) return
  showingCounter.value = scroller.scrollTop <= COUNTER_HIDE_GAP
}

/** 左右切篇或划卡结束后即将展示新一页的顶部，强制亮出页码 */
function revealCounter() {
  showingCounter.value = true
}

watch(slots, hydrateSlots, { immediate: true })

// 浏览器返回键可关闭弹窗：
// 打开时压入一条历史记录，返回键触发 popstate 时关闭（浏览器已自动出栈）；
// 程序化关闭（关闭按钮/Esc/遮罩）时若该记录仍在栈顶则退掉，避免历史堆积
const HISTORY_KEY = '__entryModal'

/**
 * 路由状态一律读 `router.currentRoute`，不用 `useRoute()`：Nuxt 的 `_route` 是浅拷贝，
 * 在导航收尾之后才同步，而 isOpen 变 true 的这一刻它可能还停在**上一条地址**上（实测如此）。
 * 这里判错一次的代价是：本该跳过的那条历史被压进去 —— 返回键要按两次才关得掉详情，
 * 关闭时的 go(-1) 也会退到同一条地址上。
 */
const router = useRouter()

/**
 * 打开这一篇时地址里是否已经带着它（单源页的 `/rss/feed/:id/entry/:entryId`）。
 *
 * 带着就说明「在读哪一篇」由路由承载：返回键与关闭都交给路由（见 useEntryRoute），
 * 这里再压一条自己的历史记录会和路由的历史打架 —— 关闭时的 go(-1) 会退到同一个地址上，
 * 弹窗看起来没关掉，而路由那边又把它重新打开。
 *
 * 必须在**打开那一刻**定死：关闭时地址可能已经被页面改回列表页，那时再读就晚了。
 */
let openedWithUrl = false

function onPopState() {
  if (isOpen.value) {
    isOpen.value = false
  }
}

watch(isOpen, (open, wasOpen) => {
  // 服务端没有 window / 历史栈（用 typeof window 而不是 import.meta.client：这段历史交互要能在
  // 单测里跑，import.meta.client 在 vitest 里恒为 undefined，会把整段逻辑一起跳过）
  if (typeof window === 'undefined') return
  if (open) {
    openedWithUrl = Boolean(router.currentRoute.value.params.entryId)
    if (!openedWithUrl) {
      window.history.pushState({ ...window.history.state, [HISTORY_KEY]: true }, '', window.location.href)
    }
  } else if (wasOpen && !openedWithUrl && window.history.state?.[HISTORY_KEY]) {
    window.history.go(-1)
  }
})

// 电脑端键盘 ←/→ 快速翻页，m/s/o 切换已读、收藏、开原文（焦点在输入框/可编辑区时不拦截）
function onKeydown(e: KeyboardEvent) {
  if (!isOpen.value) return
  const target = e.target as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
  if (e.key === 'ArrowLeft') {
    e.preventDefault()
    navWithHint(-1)
    return
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault()
    navWithHint(1)
    return
  }
  const entry = active.value
  if (!entry) return
  const action = entryShortcutOf(e)
  if (action === 'toggleRead') {
    e.preventDefault()
    void toggleRead()
  } else if (action === 'toggleStar') {
    e.preventDefault()
    void toggleStar()
  } else if (action === 'openOriginal') {
    e.preventDefault()
    openOriginalInNewTab(entry.url)
  }
}

// 全局监听统一在 onMounted 里挂：它本来只在客户端跑，不用再包 import.meta.client
// （那样在单测里永远挂不上，快捷键与翻页的用例就测不到真实路径）。
// scroll 用 capture 收：正文的滚动容器随展示档位变，捕获阶段才能不漏。
onMounted(() => {
  mql = window.matchMedia('(max-width: 767px)')
  isSmallScreen.value = mql.matches
  mql.addEventListener('change', onScreenChange)
  window.addEventListener('popstate', onPopState)
  window.addEventListener('keydown', onKeydown)
  document.addEventListener('scroll', syncCounterOnScroll, { capture: true, passive: true })
})

onBeforeUnmount(() => {
  mql?.removeEventListener('change', onScreenChange)
  window.removeEventListener('popstate', onPopState)
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('scroll', syncCounterOnScroll, { capture: true })
  clearAlignTimer()
})

// 弹窗内容节点的标记类：桌面端翻页浮钮靠它量出弹窗的左右边缘（见 syncNavInset）
const MODAL_CONTENT_CLASS = 'entry-detail-modal-content'

// 全屏 + 固定顶/底栏：content 铺满视口，body 内部滚动、顶栏固定
// 全屏 + 不固定：整个模态（含顶栏）随 overlay 一起滚动，短内容至少铺满高度
// 非全屏：按设置的宽度控制，卡片定高、正文在 body 内滚，顶栏固定（见 isScrollable 的注释）
//
// 三档都不再给 footer：动作按钮搬到了顶栏（EntryToolbar），底栏没有非它不可的东西，
// 留着只会把「滚到文末才够得着」这件事重新做一遍。
//
// 顶栏高度自己定，不吃主题的 --ui-header-height（默认 4rem）：那一档是给页面导航栏 / 侧边栏 /
// 阅读栏用的，它们要靠同一个高度把横线接起来；弹窗是浮起来的卡片，没有可对齐的邻居，
// 而它顶栏里最高只是个 28px 的图标按钮 —— 4rem 的 min-height 会在按钮上下各留一条 18px 的空白，
// 占掉一整行正文还不显眼。这里按内容收口：28px 按钮 + 上下 py-2 = 44px（min-h-11）。
// 三条分支的 header 都用这一串，改一处三档一起变。
const MODAL_HEADER_CLASS = 'shrink-0 min-h-11 py-2 px-4 sm:px-6'

/**
 * 居中档的标记类：真正的居中规则在文件末尾的非 scoped <style> 里（见那里的注释）。
 *
 * 为什么不直接写 Tailwind 工具类：主题给居中弹窗的居中方式是
 * `top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2`，由 UModal 加在同一个元素上。
 * 我们要盖掉其中的 top/left/translate 三项，而工具类之间谁赢只取决于 Tailwind 的排序、
 * 与 class 属性的书写顺序无关 —— 实测 `translate-none` 就盖不掉 `-translate-x-1/2`。
 * 用「两个类」的 CSS 规则（0,2,0）压过主题的单类（0,1,0）才是确定的，不靠排序运气。
 */
const CENTERED_CONTENT_CLASS = 'entry-modal-centered'

const modalUi = computed(() => {
  if (!isFullscreen.value) {
    // 高度仍跟着内容走：短文章卡片就矮（长文章到顶后由 body 内部滚动），所以别在这里写 h-dvh。
    //
    // max-h 要覆盖主题默认的 sm:max-h-[calc(100dvh-4rem)]（上下各留 32px）：ui 覆盖只合并、
    // 同属性后写的类赢，所以把 sm: 那一档也一起写成 1.5rem。桌面上那圈留白是纯装饰，
    // 正文能多出一整行高度更划算；手机上 UModal 本来就是 max-h-[calc(100dvh-2rem)]，不用管。
    return {
      content: `${MODAL_CONTENT_CLASS} ${CENTERED_CONTENT_CLASS} ${settings.value.entryModalSize} max-h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-1.5rem)] flex flex-col`,
      header: MODAL_HEADER_CLASS,
      // body 基础类自带 flex-1 与 p-4 sm:p-6（这里的正文靠它留边，别再像全屏档那样清成 p-0）；
      // 补 min-h-0（否则子项按内容撑高、overflow 不生效）与 overflow-y-auto，长文到顶后在此内滚
      body: 'min-h-0 overflow-y-auto'
    }
  }
  if (settings.value.fixedBars) {
    return {
      content: `${MODAL_CONTENT_CLASS} h-dvh flex flex-col`,
      header: MODAL_HEADER_CLASS,
      // UModal body 基础类是 p-4 sm:p-6 且 ui 覆盖只做合并不会替换，必须显式 p-0 清掉，
      // 否则和 slide 内的 px-4 sm:px-6 叠出双倍水平边距
      body: 'flex-1 min-h-0 p-0 sm:p-0'
    }
  }
  // 同样的原因，全屏不固定栏这条路径也要清掉 body 默认的内边距
  return { content: `${MODAL_CONTENT_CLASS} min-h-dvh flex flex-col`, header: MODAL_HEADER_CLASS, body: 'flex-1 p-0 sm:p-0' }
})

// ── 电脑端翻页浮钮的横向落点 ──
//
// 浮钮原先固定贴屏幕两端：桌面窗口越宽、弹窗越窄（如 sm:max-w-6xl），
// 按钮离弹窗边缘就越远，鼠标要长距离移动才点得到。
// 这里量弹窗内容在视口中的真实位置，把浮钮摆到弹窗左右边缘外侧；正文落地后几何还会变，见 observeContent。
//
// 用 getBoundingClientRect 而不是 offsetLeft：offsetLeft 不含任何 translate/transform 的位移，
// 给的是未平移的布局位置。居中档现在已不再用 translate 居中（见 style 里的 .entry-modal-centered），
// 两者是一致的；但 rect 读的是「最终画在哪儿」，不依赖居中的实现方式，
// 将来主题换了居中法也不会再悄悄错位 —— 之前正是 offsetLeft 碰上 translate 才把左钮量到正文中央。
//
// rect 会被入场动画的 scale(.95→1) 污染（次像素级的偏差），所以动画结束后再重量一次，见 revealNav。
// 全屏档弹窗铺满视口，直接退化为贴屏幕两侧的最小留白（与旧行为一致）。
const NAV_BUTTON_SPAN = 52 // 浮钮边长(40) + 浮钮与弹窗边缘的间距(12)
const NAV_EDGE_MIN = 12 // 浮钮到屏幕边缘的最小留白（全屏或窗口过窄时的兜底）

/** 浮钮容器到视口左右两侧的距离 */
const navInset = reactive({ left: NAV_EDGE_MIN, right: NAV_EDGE_MIN })

/** 等待弹窗内容挂载的逐帧重试句柄 */
let navSyncRaf = 0

function syncNavInset(retry = 0) {
  if (!import.meta.client || !isOpen.value) return
  cancelAnimationFrame(navSyncRaf)
  if (isFullscreen.value) {
    // 全屏铺满视口，浮钮贴屏幕两侧：不再需要量内容几何，也不必继续观察它
    stopObservingContent()
    navInset.left = NAV_EDGE_MIN
    navInset.right = NAV_EDGE_MIN
    return
  }
  // reka-ui 的内容节点挂载晚于 isOpen 变化，首帧可能还查不到，逐帧重试到出现为止
  const content = document.querySelector<HTMLElement>(`[data-slot="content"].${MODAL_CONTENT_CLASS}`)
  if (!content) {
    if (retry < 20) navSyncRaf = requestAnimationFrame(() => syncNavInset(retry + 1))
    return
  }
  const rect = content.getBoundingClientRect()
  // 弹窗两侧各留出「按钮 + 间距」；窗口太窄时空间不足，退化为贴屏幕边缘。
  // 此时浮钮会轻微压住弹窗边缘，但总比被挤出屏幕点不到强。
  navInset.left = Math.max(NAV_EDGE_MIN, Math.round(rect.left - NAV_BUTTON_SPAN))
  navInset.right = Math.max(
    NAV_EDGE_MIN,
    Math.round(document.documentElement.clientWidth - rect.right - NAV_BUTTON_SPAN)
  )
  observeContent(content)
}

/**
 * 变化侦测：正文落地/骨架屏换高度都会让遮罩层多出或少掉一条纵向滚动条（居中弹窗由遮罩层滚动）。
 *
 * 滚动条一出现就占掉遮罩内容盒的一条宽度，居中在里面的弹窗随之横移半条滚动条（实测 15px 滚动条
 * 横移 7.5px）。只在打开、切篇那一刻量一次几何是量不到这次横移的 —— 那一刻正文还没上屏、弹窗还是
 * 短的，量出来的落点等正文撑开后就偏了：左侧浮钮贴住弹窗、右侧离得远，两侧间距差正好一条滚动条。
 * 所以内容盒尺寸一变就按当前几何重量一次。
 */
let navObserver: ResizeObserver | null = null
let navObservedEl: HTMLElement | null = null

function observeContent(content: HTMLElement) {
  if (typeof ResizeObserver === 'undefined' || navObservedEl === content) return
  navObserver?.disconnect()
  navObservedEl = content
  navObserver = new ResizeObserver(() => syncNavInset())
  navObserver.observe(content)
}

function stopObservingContent() {
  navObserver?.disconnect()
  navObserver = null
  navObservedEl = null
}

/** 关闭时复位，避免下次打开先用上一次的落点闪一帧 */
function resetNavInset() {
  cancelAnimationFrame(navSyncRaf)
  stopObservingContent()
  navInset.left = NAV_EDGE_MIN
  navInset.right = NAV_EDGE_MIN
}

/**
 * 入场动画结束后才露出浮钮。
 *
 * 浮钮已经是弹窗内容（content）的 fixed 子元素，而入场动画正是 content 自身的 scale(.95→1)：
 * 动画期间 content 会成为 fixed 子元素的包含块，浮钮会被按「相对弹窗」而非「相对视口」摆放，
 * 位置会瞬时跑偏，所以先不渲染，等 after:enter 再显示。
 * 万一该事件没来（例如动画被跳过）则由定时器兜底，避免浮钮一直不出现。
 * 监听名必须写成 @after:enter：UModal 抛的是带冒号的 after:enter，写成 @after-enter 收不到。
 *
 * 显示的同时重量一次落点：syncNavInset 读的是 getBoundingClientRect，而打开那一刻入场缩放还在
 * （scale .95 会让 rect 比实际小 5%），量出来的落点会偏。以动画结束后这一次为准。
 */
const navRevealed = ref(false)
let navRevealTimer = 0

function revealNav() {
  clearTimeout(navRevealTimer)
  navRevealed.value = true
  syncNavInset()
}

// 打开/关闭、弹窗宽度设置变化时重新对齐；窗口尺寸变化走 resize 监听。
// 整块只在客户端注册：浮钮本就不参与 SSR，服务端没有 rAF 与视口几何。
if (import.meta.client) {
  // flush: 'post' 让首次量测落在本轮回调后的 DOM 更新之后：弹窗内容与浮钮同批挂载，
  // 量到之后才绘制，浮钮不会先用兜底落点在屏幕边缘闪一帧。
  // isFullscreen 一并监听：小屏↔桌面的临界切换（浮钮隐藏↔出现）也要重新量，
  // 否则从窄窗口拉宽回来时，浮钮会停在「全屏兜底」的贴屏位置。
  watch([isOpen, isFullscreen, () => settings.value.entryModalSize, () => currentEntry.value?.id], ([open]) => {
    clearTimeout(navRevealTimer)
    if (open) {
      syncNavInset()
      // after:enter 的兜底：事件没来也要能露出浮钮（动画只有 200ms，等 400ms 足够）
      navRevealTimer = window.setTimeout(revealNav, 400)
    } else {
      resetNavInset()
      navRevealed.value = false
    }
  }, { immediate: true, flush: 'post' })

  const onViewportResize = () => syncNavInset()
  window.addEventListener('resize', onViewportResize)
  onBeforeUnmount(() => {
    window.removeEventListener('resize', onViewportResize)
    clearTimeout(navRevealTimer)
    cancelAnimationFrame(navSyncRaf)
    stopObservingContent()
  })
}

/**
 * 弹窗顶栏标题显示「订阅源名字」而非文章标题（文章标题已在正文区内展示）。
 * feed.title 已由 enrichEntries 换成用户在订阅列表里设置的名字（与侧边栏一致），
 * 仅当该源在本地完全没有数据时 title 为空，此时回退到文章标题，避免顶栏空白。
 */
const modalTitle = computed(() => active.value?.feed?.title || active.value?.title || '')
</script>

<template>
  <UModal
    v-model:open="isOpen"
    :title="modalTitle"
    :fullscreen="isFullscreen"
    :scrollable="isScrollable"
    :ui="modalUi"
    @after:enter="revealNav"
  >
    <!--
      顶栏：关闭 + 源名 + 页码 + 动作簇。

      动作按钮原先在页脚，而页脚只有读到文末才够得着 —— 顶栏才是始终贴边的位置，
      滚到哪儿都在。自定义 #header 会整块替换 UModal 的默认顶栏（连它自带的绝对定位关闭按钮
      一起），所以标题和关闭都得在这里自己画；:title 仍然传着，那是给 VisuallyHidden 里
      的无障碍标题用的（读屏仍能读到对话框名字）。

      关闭放在最左、只留一个图标：它是「离开」这个动作，位置固定在左上角比挤在动作簇末尾
      更好找，也不跟已读/收藏/分享那一排抢注意力。没有文字就必须给 aria-label，
      否则读屏只会念出一个「按钮」。

      -ms-2 / -me-2 是视觉对齐，不是布局微调：图标按钮自己带 6px 内边距，lucide 的 × 字形
      在 16px 盒里还内缩约 3px，直接放进 24px 的容器内边距里，墨迹会比下方正文的左缘缩进
      约 9px —— 顶栏高的时候看不出来，收窄到 44px 后左边就显出一块空。把两侧各拉回 8px，
      × 与右端分享图标的墨迹正好跟正文列对齐（实测距卡片左/右缘 25px，正文 24px）。
    -->
    <template #header>
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-x"
        size="sm"
        class="-ms-2"
        aria-label="关闭"
        title="关闭"
        @click="closeEntry"
      />

      <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-medium text-highlighted">
          {{ modalTitle }}
        </p>
      </div>

      <!-- 页码：读正文时隐去、翻篇或滑回顶部再浮出，与原先贴在正文右下角时同一套时机 -->
      <Transition name="counter-fade">
        <span
          v-show="showingCounter && counterLabel"
          class="shrink-0 text-xs tabular-nums text-muted"
        >{{ counterLabel }}</span>
      </Transition>

      <EntryToolbar
        :entry="active"
        class="-me-2"
      />
    </template>

    <template #body>
      <!--
        全屏（手机恒定全屏，桌面选全屏档也是）：Swiper 三槽划卡。
        两条正文分支都挂 neutralizeOverlayPreventDefault，原因见该函数。
      -->
      <div
        v-if="isFullscreen"
        class="article-swiper relative h-full"
        @pointerdown="neutralizeOverlayPreventDefault"
      >
        <ClientOnly>
          <!--
            划卡只认触屏：Swiper 的 simulateTouch 默认把鼠标拖动也当手势，并在 pointerdown 上
            preventDefault，桌面端鼠标拖选正文因此被吃掉。关掉它，鼠标拖动恢复成正常的文本选中；
            桌面翻页走浮钮与 ←/→ 键（触屏滑动不受影响），grabCursor 也随之失效，不再设置。
          -->
          <!--
            longSwipesRatio：Swiper 默认 0.5，慢速拖动要滑过半个屏宽才翻页，手机上太重；
            压到 0.2（约五分之一屏宽）后短距离拖动即可切篇。快速轻扫仍走 shortSwipes，
            只要超过 threshold 就翻页，手感保持灵敏。
          -->
          <SwiperView
            :slides-per-view="1"
            :space-between="0"
            :speed="SWIPE_SPEED"
            :simulate-touch="false"
            :threshold="12"
            :long-swipes-ratio="0.2"
            class="h-full"
            @swiper="onSwiperReady"
            @transition-end="onTransitionEnd"
          >
            <SwiperSlideView
              v-for="(slot, i) in slots"
              :key="slot.raw?.id ?? `edge-${i}`"
              class="h-full overflow-y-auto article-slide"
            >
              <div
                v-if="!slot.raw"
                class="grid h-full min-h-full place-items-center px-6 text-center text-sm text-muted"
              >
                {{ slot.hint }}
              </div>
              <!--
                此前这里手写了 article>header 标题后又嵌了 EntryDetail，
                造成整块标题/元信息重复渲染，且两层 prose 叠加出双倍留白。
                现在只留水平内边距，单篇的标题/正文统一交给 EntryDetail 渲染；
                全文未就位前先用骷髅占位，避免投影里缺 content 时的空白闪烁。
              -->
              <div
                v-else
                class="px-4 sm:px-6 py-4 sm:py-6"
              >
                <EntryDetailSkeleton v-if="isLoading(slot.raw)" />
                <!-- 全文取不到时给出明确的重试入口：不能退回只有标题的投影（正文会是一块空白） -->
                <div
                  v-else-if="isDetailFailed(slot.raw)"
                  class="grid min-h-60 place-items-center text-center"
                >
                  <div class="space-y-2">
                    <UIcon
                      name="i-lucide-triangle-alert"
                      class="mx-auto size-8 text-dimmed"
                    />
                    <p class="text-sm text-muted">
                      正文加载失败：这篇文章可能尚未同步到本机，或已被源端清理（超出保留范围）
                    </p>
                    <UButton
                      size="xs"
                      variant="outline"
                      color="neutral"
                      @click="retrySlot(slot.raw)"
                    >
                      重试
                    </UButton>
                  </div>
                </div>
                <EntryDetail
                  v-else
                  :entry="displayOf(slot.raw)!"
                />
              </div>
            </SwiperSlideView>
          </SwiperView>
        </ClientOnly>
      </div>

      <!--
        非全屏（桌面居中弹窗）：保持单条渲染与原有的触屏手势。
        这一档不是 scrollable（见 isScrollable），正文不在遮罩层里，也就没有那次需要抵消的
        preventDefault，所以不挂 neutralizeOverlayPreventDefault —— 只有全屏不固定栏那条路径才要。
      -->
      <div
        v-else
        ref="bodyRef"
        class="relative min-h-full"
        @touchstart.passive="onTouchStart"
        @touchend.passive="onTouchEnd"
      >
        <!--
          全文未到位时只显示骨架屏：投影（只有标题）不上屏，否则框体会先塌再弹。
          外层 div 只负责给 :key，切换条目/加载态时由 .entry-fade 做交叉淡入淡出。
        -->
        <Transition name="entry-fade">
          <div :key="detailViewKey">
            <EntryDetailSkeleton
              v-if="detailLoading"
              :height="detailSkeletonHeight"
            />
            <!-- 全文取不到时显示「加载失败 + 重试」，不再把无正文的投影当正文上屏 -->
            <div
              v-else-if="detailFailed"
              class="grid min-h-60 place-items-center text-center"
            >
              <div class="space-y-2">
                <UIcon
                  name="i-lucide-triangle-alert"
                  class="mx-auto size-8 text-dimmed"
                />
                <p class="text-sm text-muted">
                  正文加载失败，可能还没同步到这台设备
                </p>
                <UButton
                  size="xs"
                  variant="outline"
                  color="neutral"
                  @click="retryDetail"
                >
                  重试
                </UButton>
              </div>
            </div>
            <EntryDetail
              v-else-if="detailEntry"
              :entry="detailEntry"
            />
          </div>
        </Transition>
      </div>

      <!--
        电脑端：贴近弹窗左右边缘的上一篇/下一篇浮钮；小屏不渲染，改用触屏滑动。
        必须挂在弹窗内容里（而不是 Teleport 到 body）：reka-ui 的 DismissableLayer 按
        pointerdown 是否落在 content 子树内判断「点击了弹窗外部」，放在外面的浮钮会被当成
        外部点击，一点就顺带把弹窗关掉。位置用 fixed 固定在视口垂直中央（见 navInset）。
      -->
      <div
        v-if="isOpen && !isSmallScreen && navRevealed"
        class="pointer-events-none fixed inset-y-0 z-[70] flex items-center justify-between"
        :style="{ left: `${navInset.left}px`, right: `${navInset.right}px` }"
      >
        <UButton
          square
          size="lg"
          color="neutral"
          variant="soft"
          class="pointer-events-auto rounded-full shadow-md"
          :disabled="!canGoPrev"
          aria-label="上一篇"
          title="上一篇"
          @click="navWithHint(-1)"
        >
          <UIcon
            name="i-lucide-chevron-left"
            class="size-6"
          />
        </UButton>
        <UButton
          square
          size="lg"
          color="neutral"
          variant="soft"
          class="pointer-events-auto rounded-full shadow-md"
          :disabled="!canGoNext"
          aria-label="下一篇"
          title="下一篇"
          @click="navWithHint(1)"
        >
          <UIcon
            name="i-lucide-chevron-right"
            class="size-6"
          />
        </UButton>
      </div>
    </template>
  </UModal>
</template>

<!-- swiper 输出的节点不在内层作用域内，需要全局样式：把三槽撑满高度，正文在各自槽内纵向滚动 -->
<style>
/*
  居中弹窗的居中方式（桌面非全屏档）。

  主题的居中法 `top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2` 有两个副作用，
  都出在同一件事上：它产生了 translate。

  1. translate（和 transform 一样）会让卡片成为其内 position: fixed 后代的包含块。翻页浮钮正是
     卡片里的 fixed 元素（见模板里「必须挂在弹窗内容里」那段注释），于是不再相对视口定位，
     left/right 变成「相对卡片左右边缘」—— 右侧碰巧落在卡片右缘外 12px 看着没问题，
     左侧直接横在正文中央。
  2. 卡片同时带 overflow-hidden（长文在内滚），浮钮即便算对了坐标，摆到卡片外侧也会被裁掉、点不到。

  改成 inset-0 + margin:auto 居中：不产生任何 translate/transform，浮钮恢复相对视口定位，
  也能露在卡片外面被点到。height:fit-content 不能省 —— 只有 inset-0 会让卡片撑满视口，
  短文章就成了一整屏。

  用「两个类」提高特异性压过主题的单类规则：工具类之间谁赢取决于 Tailwind 的排序而不是
  class 的书写顺序（实测加 translate-none 盖不掉），靠后者不可靠。
  只作用于居中档：全屏档本来就没有这组类，不需要也不该被覆盖。
*/
.entry-detail-modal-content.entry-modal-centered {
  inset: 0;
  margin: auto;
  height: fit-content;
  translate: none;
}

.article-swiper .swiper,
.article-swiper .swiper-wrapper {
  height: 100%;
}

.article-swiper .swiper-slide {
  height: 100%;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}

/* 页码渐入渐出 */
.counter-fade-enter-active,
.counter-fade-leave-active {
  transition: opacity 0.25s ease;
}

.counter-fade-enter-from,
.counter-fade-leave-to {
  opacity: 0;
}

/* 正文切换的交叉淡入淡出：新内容正常占位（框体高度即时到位），
   退场层改为绝对定位铺满正文区并裁切，不参与撑高，因此不会出现空窗或高度反复。
   宽屏的常驻阅读栏用的是同一套类名，样式在这里（非 scoped，全局生效） */
.entry-fade-enter-active,
.entry-fade-leave-active {
  transition: opacity 0.18s ease;
}

.entry-fade-enter-from,
.entry-fade-leave-to {
  opacity: 0;
}

.entry-fade-leave-active {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}
</style>
