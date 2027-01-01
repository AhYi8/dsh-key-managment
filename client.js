/**
 * 密钥管理插件 Web 客户端半区。
 *
 * - 会话页右上角 utilities slot 注册钥匙按钮,弹出悬浮框,分「密钥池 / 设置」
 *   两个页签:密钥池页签含自定义供应商下拉(含取消纳管)、密钥列表(无边框
 *   图标按钮,每行按钮组最左侧圆环余额,tooltip 式明细弹层带立即刷新,
 *   删除走 tooltip 式二次确认,列表分页渲染每页 50 条、滚动到底自动追加)、
 *   添加密钥、批量添加、立即轮换、可纳管常驻区;
 *   设置页签含自动轮换、后台探测设置(探测开关 + 探测间隔,展开平铺)、
 *   WebDAV 备份(展开平铺);
 * - 设置页供应商卡片注册"已纳入管理"徽标;
 * - 对话输入栏注册当前会话所选供应商的额度圆环按钮,点击展开明细并支持刷新。
 *
 * 数据走 Host 半区的同源 HTTP 路由(POST JSON),不引宿主 UI 原语包,
 * 控件按宿主主题令牌(--dsw-alias-*)自绘。
 */
window.__ModuleLoader__.load({
  id: 'dsh-key-managment',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useLayoutEffect, useCallback, useRef, useContext } = React
    // portal 让弹层渲染到 body 下:密钥列表(maxHeight + overflowY:auto)与整个面板
    // (overflowY:auto)都会裁剪自己的绝对定位后代,zIndex 再高也顶不出去。
    // 宿主 staticModules 已注册 react-dom,官方插件同样在 factory 内直接 require。
    const { createPortal } = require('react-dom')

    /** 窄屏判定断点:手机 Web 视图统一用它,matchMedia 与语义共用一份。 */
    const NARROW_MEDIA_QUERY = '(max-width: 480px)'

    /**
     * 密钥列表每页条数:列表只在首屏渲染一页,滚动触底再追加一页。
     * 全量密钥已在 getState 的视图里,分页只削减首屏渲染量,不增加请求。
     * 一页(50 行)远高于列表 320px 限高,正常必然可滚;若以后调整页大小或
     * 容器高度导致一页不满一屏,"数据变化后补页"的 effect 会继续追加兜底。
     */
    const KEY_PAGE_SIZE = 50

    /**
     * 列表是否已贴近底部(容差 32px):滚动触底与"数据变化后补页"共用同一判定。
     * 惯性滚动与小数 scrollTop 下差值不会精确归零,32px 余量避免漏触发。
     */
    function isNearListBottom(element) {
      if (element === null || element === undefined) return false
      // 密钥池页签切走后容器被 display:none,clientHeight/scrollHeight 都为 0;
      // 不排除这种情况会被误判成"已在底部",在设置页刷新时白加载一页。
      if (element.clientHeight <= 0) return false
      return element.scrollHeight - element.scrollTop - element.clientHeight <= 32
    }

    /**
     * 把文本写入剪贴板。
     * 优先 Clipboard API；不可用或被拒绝时只降级一次旧式选区复制。
     * 只返回是否成功，不抛含原文的错误，避免调用方把密钥带进界面或日志。
     */
    async function copyTextToClipboard(text) {
      const clipboard = globalThis.navigator?.clipboard
      if (clipboard != null && typeof clipboard.writeText === 'function') {
        try {
          await clipboard.writeText(text)
          return true
        } catch {
          // 权限或焦点限制下继续尝试旧式复制；失败由调用方给统一反馈。
        }
      }
      if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.setAttribute('spellcheck', 'false')
      textarea.setAttribute('autocomplete', 'off')
      textarea.setAttribute('autocapitalize', 'off')
      textarea.tabIndex = -1
      // 移到视口外且不可交互，避免复制瞬间遮挡界面或抢走键盘焦点。
      textarea.style.position = 'fixed'
      textarea.style.left = '-9999px'
      textarea.style.top = '0'
      textarea.style.opacity = '0'
      textarea.style.pointerEvents = 'none'
      const activeElement = document.activeElement
      let copied = false
      try {
        document.body.appendChild(textarea)
        textarea.focus()
        textarea.select()
        copied = document.execCommand('copy') === true
      } catch {
        copied = false
      } finally {
        // 先清掉节点里的明文再移除，避免复制失败后密钥残留在隐藏 DOM 中。
        textarea.value = ''
        textarea.remove()
        try {
          if (activeElement !== null && typeof activeElement?.focus === 'function' && activeElement.isConnected !== false) {
            activeElement.focus({ preventScroll: true })
          }
        } catch {
          // 焦点恢复失败不能把已经成功的剪贴板写入改判为失败。
        }
      }
      return copied
    }

    /**
     * 在点击的同步调用栈内启动异步剪贴板写入。
     * ClipboardItem 接受 Promise<Blob>，浏览器可把异步取到的值绑定到本次用户手势，
     * 避免 Safari 等环境在 await 后丢失用户激活。返回 null 表示当前环境不支持。
     */
    function writeTextPromiseToClipboard(valuePromise) {
      const clipboard = globalThis.navigator?.clipboard
      if (
        clipboard == null
        || typeof clipboard.write !== 'function'
        || typeof globalThis.ClipboardItem !== 'function'
      ) return null
      try {
        const item = new globalThis.ClipboardItem({
          'text/plain': valuePromise.then(value => new Blob([value], { type: 'text/plain' })),
        })
        return clipboard.write([item])
      } catch {
        return null
      }
    }

    /**
     * 按用户手势取值的完整写入流程。
     * 先尝试 ClipboardItem 的同步手势路径；不可用或失败时，再用已取回的原文
     * 走 writeText/旧式复制。任何分支都只返回布尔值，不向外抛含原文的错误。
     */
    async function copyFetchedTextToClipboard(fetchValue) {
      let valuePromise
      try {
        valuePromise = Promise.resolve(fetchValue())
      } catch {
        return false
      }
      const gestureWrite = writeTextPromiseToClipboard(valuePromise)
      if (gestureWrite !== null) {
        try {
          await gestureWrite
          return true
        } catch {
          // 权限、平台限制或取值失败时继续走回退，不重复请求。
        }
      }
      try {
        const value = await valuePromise
        if (typeof value !== 'string' || value.length === 0) return false
        return await copyTextToClipboard(value)
      } catch {
        return false
      }
    }

    /** 16px 线性图标集:path 是 24 视窗的描边路径。 */
    const ICON_PATHS = {
      use: 'M5 12l5 5L20 7',
      copy: 'M9 9h10v10H9zM15 9V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h4',
      rename: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
      trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
      plus: 'M12 5v14M5 12h14',
      refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5',
      unlink: 'M9 15l6-6M8.5 8.5L5 5M15.5 15.5L19 19M6 12H3M12 6V3M18 12h3M12 18v3',
      manage: 'M12 3l2.5 5.5L20 9l-4 4 1 6-5-2.7L7 19l1-6-4-4 5.5-.5z',
      key: 'M15 9a4 4 0 1 0-3.5 4L14 15h2v2h2v2h3v-3l-6-6z',
      close: 'M6 6l12 12M18 6L6 18',
      chevron: 'M6 9l6 6 6-6',
      check: 'M5 12l5 5L20 7',
      tune: 'M4 7h8M16 7h4M4 17h4M12 17h8M14 4v6M8 14v6',
    }

    /**
     * 状态色向 label-primary 收拢的比例(百分比)。
     *
     * 60 这个数的来历:亮色主题下三种状态色直接当文字色只有 2.28 / 2.15 / 4.50,
     * 11px 小字读不清。混向 label-primary 后实测 5.18 / 4.93 / 8.91(均过 AA 4.5)。
     * 刚好达到 4.5:1 的临界比例是 success 66.3%、warn 64.1%,60% 留了 4~6 个点余量。
     *
     * 余量偏窄的方向性风险:宿主把状态色调**深**是安全的(对比度只会更高);
     * 调**浅**才会跌破 —— 例如 success 换成 #4ade80 时 60% 只有 4.18 不达标。
     * 届时把这里的数字调小即可(比例越小越接近 label-primary,对比度越高)。
     */
    const STATUS_MIX_PERCENT = 60

    /**
     * 状态语义色(用于文字、进度填充、徽章)。
     *
     * 直接拿宿主的 --dsw-alias-state-*-primary 当白底小字色对比度不足:
     * 绿 #22c55e 仅 2.28:1、黄 #f59e0b 仅 2.15:1,11px 文字读不清。
     * 宿主这两类令牌是给图形/图标/徽章底色设计的,不是给文字设计的。
     *
     * 这里用 color-mix 把状态色向 label-primary 收拢(比例见 STATUS_MIX_PERCENT):
     * 亮色主题下 label-primary 是近黑色,自动把颜色压深;暗色主题下是近白色,
     * 自动把颜色提亮。同一表达式在两个主题下各自达到 WCAG AA。
     * 暗色数值按 layer-1 计为 9.21/9.70/7.46;面板实际底色是 layer-2,对应 8.17/8.61/6.62。
     *
     * color-mix(in srgb, ...) 是宿主自身的既定写法(宿主产物里大量使用),
     * 目标运行时是 Electron 44.7,其 Chromium 版本远高于该特性所需的 111。
     * 万一它失效,整条 color 声明会被丢弃、颜色回退到继承值 —— 本插件所有
     * STATUS_COLOR 的落点都在 PoolPanel 根 div(已设 label-primary)之内,
     * 所以继承值仍是可读的主文字色,不会重现深底深字。改动面板根 div 的 color
     * 时要保住这条兜底链。
     *
     * 令牌名必须写全字面量、不能用模板串拼:theme.test.mjs 靠扫描源码里的
     * 完整令牌名做白名单校验,拼出来的名字它看不见,等于绕过护栏。
     * 只有百分比数字可以插值,不影响扫描。
     */
    const STATUS_COLOR = {
      success: `color-mix(in srgb, var(--dsw-alias-state-success-primary) ${STATUS_MIX_PERCENT}%, var(--dsw-alias-label-primary))`,
      warn: `color-mix(in srgb, var(--dsw-alias-state-warn-primary) ${STATUS_MIX_PERCENT}%, var(--dsw-alias-label-primary))`,
      error: `color-mix(in srgb, var(--dsw-alias-state-error-primary) ${STATUS_MIX_PERCENT}%, var(--dsw-alias-label-primary))`,
    }

    /**
     * 浮层的不透明底:一层恒定不透明的兜底 + 一层皮肤色调。
     *
     * 背景:部分主题/皮肤会把背景令牌写成半透明(例:dream-skin 的 mist 皮肤
     * 里 layer-1 是 rgba(240,248,255,0.62)、layer-2 是 rgba(252,253,255,0.94)),
     * 浮层直接用它当底色就会透出背后聊天气泡的文字。
     *
     * 为什么不能拿 --dsw-alias-bg-base 兜底:启用壁纸时,皮肤会把它重写成
     * rgba(基底色, 壁纸不透明度)。用户把壁纸不透明度调到 0.3,这个令牌就只有
     * 30% 不透明,拿它当"不透明底"反而更透。
     *
     * 为什么也不能只靠 layer-2 多叠几层:layer-2 的 alpha 不是常量,它会被
     * 皮肤设置里的"弹窗透明度"滑块重写。用户拖到 50% 时,叠三层还有 12.5% 残透;
     * 拖到 30% 时残透 34.3%;拖到 0 就是全透明 —— 叠层只是在近似,安全性押在
     * 用户没动滑块上。当前之所以不显形,是因为滑块恰好在 100%。
     *
     * 所以这里改成"兜底色恒为不透明 + 上面铺一层皮肤色调":
     *   - label-primary-foreground 亮色是 #fff、暗色是 #0f1115,两套主题都完全不透明,
     *     且不在皮肤会改写的令牌之列(壁纸/弹窗滑块都碰不到它);
     *   - layer-2 只负责带上该皮肤自己的色调,它透不准也不影响最终不透明。
     * 合成 alpha 恒为 1,与 layer-2 的 alpha 无关,叠层数也从 3 降到 2。
     */
    const OPAQUE_SURFACE_STYLE = {
      backgroundColor: 'var(--dsw-alias-label-primary-foreground)',
      backgroundImage: 'linear-gradient(var(--dsw-alias-bg-layer-2), var(--dsw-alias-bg-layer-2))',
    }

    /** 最常用的一档细边(16 处):宿主 l2 边框。改令牌只需动这一处。 */
    const HAIRLINE_L2 = '1px solid var(--dsw-alias-border-l2)'

    /**
     * 文本输入类控件的公共皮肤(7 处):输入框、下拉触发器、数字框、文本域共用。
     * 只收拢完全一致的三个属性;padding、fontSize、borderRadius 各站点确实不同,
     * 留在原处,不为了统一而统一。
     */
    const FIELD_SKIN = {
      border: HAIRLINE_L2,
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)',
    }

    function Icon(props) {
      return h('svg', {
        width: props.size ?? 15,
        height: props.size ?? 15,
        viewBox: '0 0 24 24',
        'aria-hidden': true,
        style: { display: 'block' },
      }, h('path', {
        d: ICON_PATHS[props.name] ?? '',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    /** 窄屏布局上下文:面板子树内共享"手机布局"状态,控件免逐层传参。 */
    const NarrowContext = React.createContext(false)

    /**
     * 渠道级的"限流中仍参与探测调度"开关(迷你开关按钮)。
     *
     * 用按钮而不是 input[type=checkbox]:渠道行只有一行高度,原生勾选框会把
     * 行高撑开、与右侧图标基线错位;这里自绘轨道+滑块,尺寸与 IconButton 对齐。
     * 语义靠 aria-pressed 暴露,读屏与 title 都能读到当前状态。
     */
    function ProbeToggle(props) {
      const narrow = useContext(NarrowContext)
      const trackWidth = narrow ? 34 : 28
      const trackHeight = narrow ? 18 : 16
      const knob = trackHeight - 4
      const on = props.checked === true
      return h('button', {
        type: 'button',
        title: props.title,
        'aria-label': props.title,
        // 开关语义:aria-pressed 用字符串是 React 的既有要求(布尔值会被
        // 渲染成 "true"/"false" 之外的形态);读屏据此播报"已按下/未按下"。
        'aria-pressed': on ? 'true' : 'false',
        disabled: props.busy,
        onMouseDown: event => event.stopPropagation(),
        onClick: event => { event.stopPropagation(); props.onToggle() },
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          flex: '0 0 auto',
          width: trackWidth,
          height: trackHeight,
          padding: 2,
          // 宿主没有全局 box-sizing 重置:不显式声明的话 28x16 + padding 会
          // 渲染成 32x20,与同行 IconButton(26x26)不等高,行内基线错位。
          boxSizing: 'border-box',
          borderRadius: trackHeight / 2,
          // 关闭态用中性描边而不是叠加层:interactive-bg-active 是半透明叠加,
          // 亮色下成 ≈#e9eaec,配白色旋钮对比度只有 1.12:1,旋钮几乎看不见。
          border: `1px solid ${on ? 'transparent' : 'var(--dsw-alias-border-l2)'}`,
          cursor: props.busy ? 'default' : 'pointer',
          opacity: props.busy ? 0.5 : 1,
          // 开启=探测语义(可用色);关闭=中性轨道,不抢删除按钮的视觉。
          background: on ? 'var(--dsw-alias-state-success-primary)' : 'transparent',
          transition: 'background 120ms ease, opacity 120ms ease',
        },
      },
      h('span', {
        style: {
          display: 'block',
          width: knob,
          height: knob,
          borderRadius: '50%',
          // 旋钮跟随开关语义:开在绿底上用前景白,关在透明底上用主文字色,
          // 两种主题下都能看清位置。
          background: on
            ? 'var(--dsw-alias-label-primary-foreground)'
            : 'var(--dsw-alias-label-tertiary)',
          transform: on ? `translateX(${trackWidth - knob - 6}px)` : 'translateX(0)',
          transition: 'transform 120ms ease, background 120ms ease',
        },
      }))
    }

    /** 纯图标、无边框按钮:悬停有 title 提示;可选 onMouseDown 供弹层触发器防抖。 */
    function IconButton(props) {
      // 触控目标:窄屏加到 32px,满足手机可点性;桌面保持 26px 紧凑布局。
      const narrow = useContext(NarrowContext)
      const buttonSize = narrow ? 32 : 26
      return h('button', {
        // buttonRef:弹层锚点。portal 后的弹层要靠锚点实测坐标定位,
        // 调用方需要拿到这个按钮的真实 DOM 节点。
        ref: props.buttonRef,
        onClick: props.onClick,
        disabled: props.disabled,
        title: props.title,
        'aria-label': props.ariaLabel ?? props.title,
        'aria-busy': props.busy === true ? 'true' : undefined,
        onMouseDown: props.onMouseDown,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: buttonSize,
          height: buttonSize,
          borderRadius: 7,
          border: 'none',
          background: props.primary
            ? (props.danger
              // 危险主按钮:底色直接用错误色,前景沿用 label-primary-foreground。
              // 亮色 #ec1313 配 #fff = 4.50、暗色 #f25a5a 配 #0f1115 = 5.75,都达标。
              // 不要换成宿主的 label-on-color(纯白):暗色下只有 3.29,反而更差。
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-button-primary-fill)')
            : 'transparent',
          color: props.primary
            ? 'var(--dsw-alias-label-primary-foreground)'
            : props.danger
              // 危险图标按钮:图标即文字色,要按 White 底可读性走混色。
              ? STATUS_COLOR.error
              : 'var(--dsw-alias-label-primary)',
          cursor: props.disabled ? 'default' : 'pointer',
          opacity: props.disabled ? 0.4 : 1,
          flex: 'none',
          padding: 0,
        },
      }, h(Icon, { name: props.icon }))
    }

    /** 轻量标签(chip)。 */
    function Chip(props) {
      return h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '1px 8px',
          borderRadius: 999,
          fontSize: 11,
          flex: 'none',
          color: props.color ?? 'var(--dsw-alias-label-tertiary)',
          border: `1px solid ${props.color ?? 'var(--dsw-alias-border-l2)'}`,
          background: 'transparent',
        },
      }, props.label)
    }

    /**
     * 窄屏(手机 Web 视图)判断:视口 ≤ 480px 视为移动端布局。
     * matchMedia 不可用或非浏览器环境兜底返回 false,保持桌面行为不变。
     * 多个组件共用同一 media query 实例的监听成本可忽略,不做全局单例。
     */
    function useNarrowScreen() {
      const [narrow, setNarrow] = useState(() => {
        try {
          return window.matchMedia(NARROW_MEDIA_QUERY).matches
        } catch {
          return false
        }
      })
      useEffect(() => {
        let mediaQuery
        try {
          mediaQuery = window.matchMedia(NARROW_MEDIA_QUERY)
        } catch {
          return undefined
        }
        const onChange = (event) => setNarrow(event.matches)
        // 老浏览器无 addEventListener: Safari < 14 用 addListener。
        if (typeof mediaQuery.addEventListener === 'function') {
          mediaQuery.addEventListener('change', onChange)
          return () => mediaQuery.removeEventListener('change', onChange)
        }
        mediaQuery.addListener(onChange)
        return () => mediaQuery.removeListener(onChange)
      }, [])
      return narrow
    }

    /**
     * portal 弹层的标记属性。
     *
     * 弹层挂到 body 后已经脱离所有容器的 DOM 子树,任何"点在容器外就关闭"的
     * 逻辑(面板本身、供应商下拉)都会把"点弹层内部"误判成外部点击,进而把
     * 整个面板/下拉关掉。用属性做一次统一豁免,比给每个调用点透传弹层的 ref
     * 更可靠:调用点拿不到 Popover 内部的 ref。
     */
    const POPOVER_ATTR = 'data-dkm-popover'

    /** 事件目标是否落在任一 portal 弹层内。 */
    function isInsidePopover(target) {
      if (target === null || target === undefined) return false
      if (typeof target.closest !== 'function') return false
      return target.closest(`[${POPOVER_ATTR}]`) !== null
    }

    /**
     * 点击容器外部时触发 onClose(供弹层用)。
     *
     * refs 接受单个 ref 或 ref 数组:弹层走 portal 后已不在锚点的 DOM 子树里,
     * 只认弹层自身会把"点锚点按钮"误判成外部点击,出现"先关后开"的抖动。
     * 因此调用方把锚点 ref 一并传进来,命中任一个都算内部。
     */
    function useOutside(open, refs, onClose) {
      // 数组在每次渲染都是新引用:直接进依赖会重绑 document 监听。
      // 用 ref 存最新值,effect 依赖仍只留 open。
      const latestRefs = useRef(refs)
      latestRefs.current = refs
      useEffect(() => {
        if (!open) return undefined
        const close = (event) => {
          // portal 弹层永远算内部:它可能是当前容器的延伸,不属于"外部"。
          if (isInsidePopover(event.target)) return
          const list = Array.isArray(latestRefs.current) ? latestRefs.current : [latestRefs.current]
          const inside = list.some(item => item?.current?.contains(event.target) === true)
          if (!inside) onClose()
        }
        // Escape 可能已被更上层弹层消费(defaultPrevented),此时不再重复关闭当前层。
        const onKey = (event) => { if (event.key === 'Escape' && event.defaultPrevented !== true) onClose() }
        // pointerdown 同时覆盖鼠标、触屏与手写笔;mousedown 在触屏上并不可靠。
        document.addEventListener('pointerdown', close)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', close)
          document.removeEventListener('keydown', onKey)
        }
      }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
      // 约束:onClose 必须是稳定引用(setState 类)。依赖只留 open 是刻意的,
      // 否则每次父渲染都重绑 document 监听;传依赖渲染期变量的 onClose 会静默失效。
    }

    /** 弹层与视口边缘的最小留白(px):保证描边与阴影不被切掉。 */
    const POPOVER_VIEWPORT_GAP = 8

    /** 弹层与锚点之间的间隙(px):视觉上归属锚点,又不压住锚点本身。 */
    const POPOVER_ANCHOR_GAP = 6

    /** 向下/向上弹出所需的最小可用高度(px):低于它就换另一侧。 */
    const POPOVER_MIN_SPACE = 120

    /** 弹层高度上限(px):空间充裕时也不让它长成整屏。 */
    const POPOVER_MAX_HEIGHT = 320

    /**
     * 量锚点相对视口的位置,供 fixed 定位的弹层使用。
     *
     * 三种返回值必须区分开,否则会误关弹层:
     *   - undefined:还没量过(首次渲染)。此时不能当作"锚点消失"去关闭,
     *     否则弹层一挂载就被自己关掉;
     *   - null:量过但锚点已不可用(不在文档里、被 display:none、滚出视口),
     *     典型场景是行被分页/折叠移除或用户滚动列表,继续按旧坐标画会留下
     *     飘在页面上的残影,调用方应当自愈关闭;
     *   - 矩形:正常定位依据。
     *
     * 监听 window 的 scroll(capture)而不是某个滚动容器:密钥列表、面板、
     * 页面都可能滚动,捕获阶段能一次覆盖全部来源。
     */
    function useAnchorRect(anchorRef) {
      const [rect, setRect] = useState(undefined)
      // 测量逻辑存进 ref,让"每次提交都重测"与"监听只绑一次"两个需求互不干扰。
      const measureRef = useRef(null)
      useLayoutEffect(() => {
        // 首次拿不到锚点不能立刻判"锚点消失":同一次 commit 里锚点 ref 与
        // 弹层的赋值顺序取决于树中位置(确认弹层可能排在触发按钮之前),
        // 这里先补测一帧,仍然拿不到才算锚点真的没了。
        let retried = false
        let frame = 0
        // 亚像素抖动对定位无意义:任意容器滚动都会触发 measure,按 0.5px
        // 取整后比较,相等就不提交,避免整个弹层子树跟着滚动全量重渲染。
        const commit = (next) => {
          setRect(prev => prev !== null && prev !== undefined
            && Math.abs(prev.top - next.top) < 0.5 && Math.abs(prev.bottom - next.bottom) < 0.5
            && Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.right - next.right) < 0.5
            ? prev : next)
        }
        const measure = () => {
          const element = anchorRef?.current
          if (element === null || element === undefined || !element.isConnected) {
            if (!retried) {
              retried = true
              frame = requestAnimationFrame(measure)
              return
            }
            commit(null)
            return
          }
          const box = element.getBoundingClientRect()
          // 0 尺寸说明元素被隐藏(display:none)或还没布局,不能当作有效锚点。
          if (box.width === 0 && box.height === 0) {
            commit(null)
            return
          }
          // 锚点整体滚出视口:继续按旧坐标画只会留下贴在视口边缘的浮层,
          // 直接当作"锚点不可用"自愈关闭,与行被移除时的处理一致。
          if (box.bottom <= 0 || box.top >= window.innerHeight) {
            commit(null)
            return
          }
          commit({ top: box.top, bottom: box.bottom, left: box.left, right: box.right })
        }
        measureRef.current = measure
        measure()
        window.addEventListener('scroll', measure, true)
        window.addEventListener('resize', measure)
        return () => {
          if (frame !== 0) cancelAnimationFrame(frame)
          measureRef.current = null
          window.removeEventListener('scroll', measure, true)
          window.removeEventListener('resize', measure)
        }
      }, [anchorRef])
      // 锚点因任何原因位移(错误条插入、翻页追加行、列表高度变化)都要跟上:
      // scroll/resize 覆盖不了纯 React 重排,所以每次提交后再重测一次。
      useLayoutEffect(() => { measureRef.current?.() })
      return rect
    }

    /**
     * 按锚点矩形与视口算弹层坐标。
     *
     * 方向不再用"行序号是否过半"近似:弹层挂到 body 后与行序号无关,滚动后
     * 同一个行可能出现在视口任意位置,只有实测上下剩余空间才准确。优先向下
     * (与按钮的阅读方向一致),下方不够且上方更宽裕时向上。
     *
     * 不用 MIN_SPACE 抬高可用空间:portal 后没有任何容器替弹层裁切,
     * 抬高只会让弹层顶出视口,溢出的部分既看不见也滚不到。
     * 统一用 top/left 表达并夹回视口:锚点滚出容器时坐标可能为负,
     * bottom 定位 + maxHeight 组合会把弹层顶到视口外且无法滚动到达。
     */
    function popoverPlacement(rect, minWidth) {
      // undefined = 还没量到(首帧),null = 锚点已失效。两者都不能拿来算坐标。
      if (rect === null || rect === undefined) return null
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      // 横向先钳:min-width 在 CSS 里优先于 max-width,两者必须一起收,
      // 否则极窄视口下只加 maxWidth 会被 min-width 顶回去继续溢出。
      const maxWidth = Math.max(1, viewportWidth - POPOVER_VIEWPORT_GAP * 2)
      const min = Math.min(Math.max(minWidth, 1), maxWidth)
      const spaceBelow = viewportHeight - rect.bottom - POPOVER_ANCHOR_GAP - POPOVER_VIEWPORT_GAP
      const spaceAbove = rect.top - POPOVER_ANCHOR_GAP - POPOVER_VIEWPORT_GAP
      // upward:下方放不下且上方更宽裕时向上弹;两侧都不足则选空间大的一侧。
      const upward = spaceBelow < POPOVER_MIN_SPACE && spaceAbove > spaceBelow
      const space = Math.max(upward ? spaceAbove : spaceBelow, 1)
      const maxHeight = Math.min(POPOVER_MAX_HEIGHT, space)
      const rawTop = upward
        ? rect.top - POPOVER_ANCHOR_GAP - maxHeight
        : rect.bottom + POPOVER_ANCHOR_GAP
      // 水平:默认贴锚点右缘向左展开(锚点多在行尾),左缘越界时改为贴左留白。
      const right = Math.max(POPOVER_VIEWPORT_GAP, viewportWidth - rect.right)
      const leftAligned = viewportWidth - right - min < POPOVER_VIEWPORT_GAP
      const rawLeft = leftAligned
        ? Math.min(rect.left, viewportWidth - min - POPOVER_VIEWPORT_GAP)
        : viewportWidth - right - min
      return {
        position: 'fixed',
        top: Math.max(POPOVER_VIEWPORT_GAP, Math.min(rawTop, viewportHeight - maxHeight - POPOVER_VIEWPORT_GAP)),
        left: Math.max(POPOVER_VIEWPORT_GAP, Math.min(rawLeft, viewportWidth - min - POPOVER_VIEWPORT_GAP)),
        maxWidth,
        minWidth: min,
        maxHeight,
        overflowY: 'auto',
      }
    }

    /**
     * tooltip 式弹层的公共外壳:portal 到 body、fixed 定位、小尺寸、暗边框。
     *
     * 为什么必须 portal:密钥列表容器有 maxHeight:320 + overflowY:auto,外层
     * 面板也有 overflowY:auto。overflow 容器必然裁剪其绝对定位后代,zIndex
     * 再高也突破不了——这正是余额明细弹层被切掉半截的原因。挂到 body 下才能
     * 真正"不被任何容器遮挡"。
     *
     * 为什么不能只把 absolute 换成 fixed 而不 portal:窄屏面板带
     * transform: translateY(-50%),transform 祖先会让 fixed 退化成相对该祖先
     * 定位,弹层仍然跑不出面板。
     */
    function Popover(props) {
      const ref = useRef(null)
      // 可选把弹层 DOM 暴露给调用方(如 dialog 首次打开聚焦),不传时行为与旧版一致。
      const setPanelRef = (node) => {
        ref.current = node
        if (props.panelRef !== undefined && props.panelRef !== null) props.panelRef.current = node
      }
      // 锚点与弹层自身都算"内部":弹层已在 body 下,只认弹层会把点锚点按钮
      // 误判成外部点击,出现"先关后开"的抖动。
      useOutside(true, [ref, props.anchorRef], props.onClose)
      const rect = useAnchorRect(props.anchorRef)
      const minWidth = props.minWidth ?? 200
      // 窄屏垂直居中(centered):手机视口小,跟随锚点容易贴边,改为视口居中。
      const centered = props.narrow && props.centered
      // 锚点消失(行被分页/折叠移除、滚出视口)时自愈关闭,不留下悬空浮层;
      // 窄屏 centered 分支不依赖锚点坐标,锚点量不到也照常显示,
      // 只有跟随锚点定位的分支才需要自愈。
      useEffect(() => {
        if (rect === null && !centered) props.onClose()
      }, [rect]) // eslint-disable-line react-hooks/exhaustive-deps
      // 非浏览器环境(纯 Node 单测)没有 document,直接不渲染,不抛错。
      // 必须在调用 popoverPlacement 之前判:它会读 window.innerWidth。
      if (typeof document === 'undefined') return null
      const placement = centered ? null : popoverPlacement(rect, minWidth)
      if (!centered && placement === null) return null
      // 窄屏宽度:min() 混用单位合法,钳住视口但不超过原 minWidth。
      const narrowWidth = props.narrow
        ? { width: `min(${minWidth}px, calc(100vw - 32px))`, minWidth: 0 }
        : null
      const node = h('div', {
        ref: setPanelRef,
        [POPOVER_ATTR]: '',
        ...(props.role !== undefined ? { role: props.role } : {}),
        ...(props.ariaLabel !== undefined ? { 'aria-label': props.ariaLabel } : {}),
        ...(props.role === 'dialog' ? { tabIndex: -1 } : {}),
        onClick: event => event.stopPropagation(),
        style: {
          ...(centered
            ? {
              position: 'fixed',
              top: '50%',
              left: 8,
              right: 8,
              transform: 'translateY(-50%)',
              maxHeight: '80vh',
              overflowY: 'auto',
              margin: 'auto',
              // left/right 双向约束下宽度由内容撑,钳住上限避免超宽。
              width: 'fit-content',
              maxWidth: 'calc(100vw - 32px)',
            }
            : placement),
          // 宿主浮层档位(实测产物):菜单 70、hovercard 100、平台遮罩 1000/1001、
          // toast 与子菜单 1100/1101、inspector 1200+。取 900:压过面板(60)、
          // 下拉(70)与所有容器层叠上下文,又低于宿主模态遮罩,不越权盖住对话框。
          zIndex: 900,
          minWidth: props.narrow ? undefined : (placement?.minWidth ?? minWidth),
          ...narrowWidth,
          // maxHeight/minWidth 按边框盒算:宿主没有全局 box-sizing 重置,
          // 默认 content-box 会让每次钳制都少算 padding+border 的 22px,
          // 弹层实际占位超出 maxHeight,底部越出视口。
          boxSizing: 'border-box',
          padding: 10,
          borderRadius: 10,
          border: HAIRLINE_L2,
          ...OPAQUE_SURFACE_STYLE,
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: 'var(--dsw-shadow-lv3)',
          fontSize: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          // 弹层挂在 body 下,没有任何容器再替它裁切宽度;错误信息是外部字符串
          // (适配器报错原文最长可到 300 字符),anywhere 才参与 min-content
          // 计算,保证无空格长串也会换行,而不是把弹层横向撑出视口。
          overflowWrap: 'anywhere',
          ...(props.role === 'dialog' ? { outline: 'none' } : {}),
        },
      }, props.children)
      return createPortal(node, document.body)
    }

    /**
     * 单窗口展示模型(纯函数):把不同供应商的字段统一成
     * ratio(剩余百分比 0-100)、amount(剩余金额)、empty(不可用)等语义。
     *
     * - usedPercent 是已用比例,取反成剩余;remainingPercent 本身就是剩余。
     * - 带 maxValue 的金额窗口(ollama-cloud 月度 allowance)按剩余/总额度换算,
     *   不能当成"纯余额"画满圈。
     * - tier='balance' 但带 maxValue/usedPercent(new-api)同样保留比例与重置时间。
     * - 纯余额指 tier='balance' 且没有可计算比例的窗口(deepseek 官方余额等),
     *   这类窗口没有总量分母,才用整圈与金额状态展示。
     */
    function windowDisplayOf(win) {
      if (win === null || typeof win !== 'object') {
        return {
          name: undefined, ratio: undefined, amount: undefined, empty: false,
          pureBalance: false, amountLike: false, usable: false, resetAt: undefined,
        }
      }
      let ratio
      if (typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)) {
        ratio = 100 - win.usedPercent
      } else if (typeof win.remainingPercent === 'number' && Number.isFinite(win.remainingPercent)) {
        ratio = win.remainingPercent
      } else if (typeof win.remainingValue === 'number' && typeof win.maxValue === 'number'
        && Number.isFinite(win.remainingValue) && Number.isFinite(win.maxValue) && win.maxValue > 0) {
        ratio = (win.remainingValue / win.maxValue) * 100
      }
      if (ratio !== undefined) ratio = Math.min(100, Math.max(0, ratio))
      const amount = typeof win.remainingValue === 'number' && Number.isFinite(win.remainingValue)
        ? { value: win.remainingValue, unit: win.unit }
        : undefined
      const amountLike = win.tier === 'balance' || amount !== undefined
      const pureBalance = win.tier === 'balance' && amount !== undefined && ratio === undefined
      const empty = win.available === false
        || (amount !== undefined && amount.value <= 0)
        || (ratio !== undefined && ratio <= 0)
      const usable = !empty && (ratio !== undefined || amount !== undefined)
      return {
        name: typeof win.name === 'string' && win.name !== '' ? win.name : undefined,
        ratio,
        amount,
        empty,
        pureBalance,
        amountLike,
        usable,
        resetAt: typeof win.resetAt === 'number' && Number.isFinite(win.resetAt) ? win.resetAt : undefined,
      }
    }

    /**
     * 一次探测负载的展示模型:圆环与明细共用同一个"主窗口"选择,
     * 避免旧实现里 usedPercentOf 看首窗口、balanceWindowOf 看余额窗口导致的分裂。
     *
     * 主窗口优先级:
     * 1. 非金额型百分比窗口已耗尽(健康判定会 limited):优先展示该受限窗口(红色 0%);
     * 2. 仍有剩余的套餐/带额度金额窗口(如 ollama 月度 allowance);
     * 3. 仍有剩余的余额窗口(如月度额度为 0 但已购余额还有钱);
     * 4. 只有名称、没有数值的成功窗口(如 new-api Unlimited);
     * 5. 全部耗尽时退回第一个可计算比例/金额的窗口,不伪造绿色满圈。
     */
    function quotaDisplayOf(payload) {
      if (payload?.status !== 'ok' || !Array.isArray(payload.windows)) return undefined
      const windows = payload.windows.map((win, index) => ({
        ...windowDisplayOf(win), raw: win, index,
      }))
      const limiting = windows.find(d => !d.amountLike && d.ratio !== undefined && d.ratio <= 0)
      const primary = limiting
        ?? windows.find(d => d.usable && !d.pureBalance && d.ratio !== undefined)
        ?? windows.find(d => d.usable && d.amount !== undefined)
        ?? windows.find(d => d.ratio === undefined && d.amount === undefined && d.name !== undefined)
        ?? windows.find(d => !d.pureBalance && d.ratio !== undefined)
        ?? windows.find(d => d.ratio !== undefined || d.amount !== undefined)
        ?? windows[0]
      return { windows, primary }
    }

    /**
     * 行内余额标签用的金额窗口:优先仍未耗尽的金额窗口,全部耗尽才取第一个。
     * 混合场景(ollama 月度额度 + 已购余额)下,不能让 0 的补充余额盖过
     * 仍有额度的月度窗口,也不能在月度归零但已购余额仍有钱时显示余额不足。
     */
    function balanceWindowOf(payload) {
      const display = quotaDisplayOf(payload)
      if (display === undefined) return undefined
      const amounts = display.windows.filter(d => d.amount !== undefined)
      const chosen = amounts.find(d => !d.empty) ?? amounts[0]
      if (chosen === undefined) return undefined
      return { value: chosen.amount.value, unit: chosen.amount.unit, available: chosen.raw?.available }
    }

    /** 余额是否已不可用:官方 is_available=false,或余额 ≤0(含透支)。 */
    function isBalanceEmpty(balance) {
      if (balance === undefined) return false
      return balance.available === false || balance.value <= 0
    }

    /** 金额展示:适配器只产出 cny/usd,未知单位按人民币兜底。 */
    function formatAmount(value, unit) {
      const symbol = unit === 'usd' ? '$' : '¥'
      const abs = Math.abs(value)
      // 余额可能只有几分钱,保留两位;上千后小数没有意义,取整避免撑破弹层。
      const text = abs >= 1000 ? abs.toFixed(0) : abs.toFixed(2)
      return `${value < 0 ? '-' : ''}${symbol}${text}`
    }

    /**
     * 余额行内标签:把余额金额直接显示在密钥名后面,不再需要点开圆环弹窗。
     *
     * 只在余额型渠道出现(balanceWindowOf 返回 undefined 时不渲染),因此
     * 套餐型渠道的行完全不受影响。颜色与圆环同一套语义:不足/透支用错误色,
     * 可用用成功色,让"没钱"在列表里一眼可见。
     *
     * 金额本身是读数不是按钮,所以用 span 而不是 Chip:后者的圆角描边会把
     * 它画成"状态徽章",与旁边的生效中/限流徽章抢视觉。
     */
    function BalanceLabel(props) {
      const balance = props.balance
      if (balance === undefined) return null
      const empty = isBalanceEmpty(balance)
      const text = formatAmount(balance.value, balance.unit)
      return h('span', {
        // 悬停给出完整语义:金额 + 是否可用(负数/透支时尤其需要解释)。
        title: empty ? `${text} · ${props.t('quotaBalanceEmpty')}` : `${props.t('quota')} ${text}`,
        style: {
          // inline-flex 而不是行内 span:行内元素的 border/padding 不参与行高
          // 计算,竖线会比文字矮一截、且宽度会多算进 flex 布局。
          display: 'inline-flex',
          alignItems: 'center',
          flex: 'none',
          boxSizing: 'border-box',
          fontSize: 11,
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          // 左侧竖线与名称隔开:金额紧贴名称时会连成一个字符串(Key_1¥5.92),
          // 读不出哪部分是哪部分。分隔线用最轻的层级色,不参与强调。
          paddingLeft: 6,
          marginLeft: 4,
          borderLeft: '1px solid var(--dsw-alias-border-l2)',
          color: empty ? STATUS_COLOR.error : STATUS_COLOR.success,
        },
      }, text)
    }

    /**
     * 剩余额度的统一分档:与上游输入栏额度按钮同口径,
     * 剩余 <20% 红、20%~60% 黄、>60% 绿;无比例返回中性。
     * 密钥池圆环、输入栏圆环与明细进度条共用这一份阈值,避免同一数值变色不一致。
     */
    function quotaToneOf(remaining) {
      if (remaining === undefined) return 'neutral'
      if (remaining < 20) return 'error'
      return remaining <= 60 ? 'warn' : 'ok'
    }

    /** 剩余额度的分档色:统一走 quotaBarToneColor,与输入栏额度按钮同色系。 */
    function remainingColor(remaining) {
      return quotaBarToneColor(quotaToneOf(remaining))
    }

    /** 窗口标签的中文映射。 */
    function tierLabel(tier) {
      const labels = {
        five_hour: '5 小时',
        weekly: '每周',
        monthly: '每月',
        session: '会话',
      }
      return labels[tier] ?? String(tier ?? '窗口')
    }

    function formatReset(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-'
      const diff = ms - Date.now()
      if (diff <= 0) return '-'
      // 向上取整到分钟:还剩 10 秒时显示"1m"而不是"0m"(0m 读起来像已到期)。
      const minutes = Math.ceil(diff / 60_000)
      // 余额型冷却可达 30 天:只按小时换算会显示成"720h 0m",加大天数档
      // 便于一眼看出这是"按不可用处理"而不是几分钟后会重试。
      // 拆分时小时位用 ceil 到小时再取余:否则 48h59m 会被舍成"2d 0h"
      // 少报 59 分钟;30 天差 1 分也不该显示成"29d 23h"。
      if (minutes >= 48 * 60) {
        const hours = Math.ceil(minutes / 60)
        return `${Math.floor(hours / 24)}d ${hours % 24}h`
      }
      return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`
    }

    /**
     * 圆环形余额展示:展示"剩余额度",颜色按剩余分档。
     * 放在按钮组最左侧;点击弹 tooltip 式明细弹层。
     */
    function QuotaRing(props) {
      const [open, setOpen] = useState(false)
      const wrapRef = useRef(null)
      // 窄屏取值必须在顶层:不能放在条件表达式里,否则违反 Hooks 规则。
      const narrow = useContext(NarrowContext)
      // 关闭逻辑交给 Popover:弹层已 portal 到 body,不再在 wrapRef 子树内,
      // 这里再挂一份 outside 监听会把"点弹层内部"误判成外部点击而立刻关闭。
      const payload = props.payload
      const display = quotaDisplayOf(payload)
      const primary = display?.primary
      // 展示语义与 token-usage 一致:环与数字都是"剩余额度"。
      // 只有纯余额(没有总量分母)才画金额整圈;带 maxValue/usedPercent 的窗口
      // (ollama 月度 allowance、new-api 余额)按比例画环,不伪造满圈。
      const balance = primary !== undefined && primary.pureBalance ? primary.amount : undefined
      const balanceEmpty = balance !== undefined && primary.empty
      const remaining = primary?.ratio
      const remainingRatio = remaining !== undefined ? remaining / 100 : undefined
      const radius = 7
      const circumference = 2 * Math.PI * radius
      const color = remaining !== undefined
        ? remainingColor(remaining)
        : balance !== undefined
          ? (balanceEmpty ? STATUS_COLOR.error : STATUS_COLOR.success)
          : 'var(--dsw-alias-label-tertiary)'
      const amountText = balance === undefined ? undefined : formatAmount(balance.value, balance.unit)
      // 成功但没有数值比例的窗口(new-api Unlimited)也要有明确标识,不能回落成"加载中"。
      const ringText = remaining !== undefined
        ? String(Math.round(remaining))
        : balance !== undefined
          ? (balanceEmpty ? '!' : (balance.unit === 'usd' ? '$' : '¥'))
          : primary?.name !== undefined
            ? (/unlimited/i.test(primary.name) ? '∞' : '…')
            : null
      const title = payload === undefined
        ? props.t('quotaLoading')
        : payload.status === 'ok'
          ? balance !== undefined
            ? (balanceEmpty ? props.t('quotaBalanceEmpty') : `${props.t('quota')} ${amountText}`)
            : remaining !== undefined
              ? `${props.t('quotaRemaining')} ${Math.round(remaining)}%`
              : primary?.name ?? props.t('quota')
          : payload.status === 'unsupported'
            ? props.t('quotaUnsupported')
            : payload.status === 'error'
              ? `${props.t('quotaError')}: ${payload.error?.message ?? ''}`
              : props.t('quotaLoading')
      return h('div', { ref: wrapRef, style: { position: 'relative', display: 'inline-flex', flex: 'none' } },
        h('button', {
          onClick: () => setOpen(value => !value),
          disabled: props.disabled,
          title,
          'aria-label': title,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 22,
            height: 22,
            borderRadius: '50%',
            border: 'none',
            background: 'transparent',
            padding: 0,
            cursor: props.disabled ? 'default' : 'pointer',
          },
        }, h('svg', { width: 18, height: 18, viewBox: '0 0 18 18', 'aria-hidden': true },
          h('circle', {
            cx: 9, cy: 9, r: radius, fill: 'none',
            // 主题令牌必须走 style:SVG 演示属性不解析 var(),写在属性上会失效。
            style: { stroke: 'var(--dsw-alias-border-l2)' },
            strokeWidth: 2.5,
            // 余额不可用或窗口耗尽时用虚线,与错误态一致,提示"不是可用进度"。
            strokeDasharray: payload?.status === 'error' || primary?.empty === true ? '2 3' : undefined,
          }),
          // 余额型窗口画整圈表示"已充值";颜色只区分可用(绿)/不足(红),
          // 金额本身在 title 与明细弹层里给出。
          balance !== undefined ? h('circle', {
            cx: 9, cy: 9, r: radius, fill: 'none',
            style: { stroke: color },
            strokeWidth: 2.5,
            strokeLinecap: 'round',
            strokeDasharray: balanceEmpty ? '2 3' : undefined,
          }) : null,
          remainingRatio !== undefined ? h('circle', {
            cx: 9, cy: 9, r: radius, fill: 'none',
            style: { stroke: color },
            strokeWidth: 2.5,
            strokeLinecap: 'round',
            strokeDasharray: `${remainingRatio * circumference} ${circumference}`,
            transform: 'rotate(-90 9 9)',
          }) : null,
          ringText !== null
            ? h('text', {
              x: 9, y: 9, textAnchor: 'middle', dominantBaseline: 'central',
              fontSize: remaining !== undefined ? 5.5 : (balance !== undefined ? 7 : 9),
              style: { fill: color },
            }, ringText)
            : payload?.status === 'unsupported'
              ? h('text', {
                x: 9, y: 9, textAnchor: 'middle', dominantBaseline: 'central',
                fontSize: 8, style: { fill: 'var(--dsw-alias-label-tertiary)' },
              }, '?')
              : null,
        )),
        // tooltip 式明细弹层:列各窗口用量 + 立即刷新(纯图标)。
        // anchorRef 交给 Popover:弹层 portal 到 body 后要靠锚点实测坐标定位。
        open ? h(Popover, { minWidth: 230, anchorRef: wrapRef, narrow, centered: true, onClose: () => setOpen(false) },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('strong', null,
              props.alias,
              // 订阅等级随探测负载透传(如 zhipu data.level):供应商原词原样展示,不翻译。
              // 标题不带"余额/额度"字样:套餐型窗口没有余额语义,与 token-usage 的"名称 · 等级"一致。
              payload?.status === 'ok' && payload.planTier !== undefined
                ? h('span', { style: { opacity: 0.65, fontWeight: 'normal' } }, ` · ${payload.planTier}`)
                : null),
            h('div', { style: { flex: 1 } }),
            h(IconButton, {
              icon: 'refresh',
              title: props.t('quotaRefresh'),
              disabled: props.refreshing,
              onClick: () => props.onRefresh?.(),
            })),
          payload?.fetchedAt !== undefined
            ? h('div', { style: { opacity: 0.55, fontSize: 11 } },
              `${props.t('quotaFetchedAt')}: ${new Date(payload.fetchedAt).toLocaleTimeString()}`)
            : null,
          payload === undefined
            ? h('div', { style: { opacity: 0.7 } }, props.t('quotaLoading'))
            : payload.status === 'ok'
              ? h(QuotaWindowList, { display, t: props.t })
              : h('div', { style: { opacity: 0.75 } },
                payload.status === 'unsupported'
                  ? props.t('quotaUnsupported')
                  : `${props.t('quotaError')}: ${payload.error?.message ?? props.t('unknownError')}`),
        ) : null,
      )
    }

    /**
     * 输入框额度按钮的展示模型:根据探测负载推导圆环填充比例、色调与提示数值。
     *
     * 与上游输入栏额度按钮同口径:按剩余比例分档,<20% 红、20%~60% 黄、
     * >60% 绿;没有总量分母的可用余额保持中性色,只在余额耗尽或不可用时标红。
     * 返回 undefined 表示当前不应展示按钮(尚未探测、不支持或非成功/错误负载)。
     */
    function quotaBarViewOf(payload) {
      if (payload === null || payload === undefined) return undefined
      if (payload.status === 'error') {
        return { kind: 'error', fill: 0, tone: 'error', figure: undefined, primary: undefined, display: undefined }
      }
      if (payload.status !== 'ok') return undefined
      const display = quotaDisplayOf(payload)
      const primary = display?.primary
      if (primary === undefined) {
        return { kind: 'ok', fill: 0, tone: 'neutral', figure: undefined, figureKind: undefined, primary: undefined, display }
      }
      const ratio = primary.ratio
      const amount = primary.amount
      const empty = primary.empty === true
      const fill = ratio !== undefined
        ? Math.min(1, Math.max(0, ratio / 100))
        : (amount !== undefined && amount.value > 0 ? 1 : 0)
      let tone = 'neutral'
      if (empty) tone = 'error'
      else if (ratio !== undefined) tone = quotaToneOf(ratio)
      else if (amount !== undefined && amount.value <= 0) tone = 'error'
      let figure
      let figureKind
      if (ratio !== undefined) {
        figureKind = 'ratio'
        const rounded = Math.round(ratio * 10) / 10
        figure = `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)}%`
      } else if (amount !== undefined) {
        figureKind = 'amount'
        figure = formatAmount(amount.value, amount.unit)
      } else if (primary.name !== undefined) {
        figureKind = 'name'
        figure = primary.name
      }
      return { kind: 'ok', fill, tone, figure, figureKind, primary, display }
    }

    /** 输入框额度按钮的色调映射:统一走 STATUS_COLOR,避免亮色下状态色对比度不足。 */
    function quotaBarToneColor(tone) {
      if (tone === 'ok') return STATUS_COLOR.success
      if (tone === 'warn') return STATUS_COLOR.warn
      if (tone === 'error') return STATUS_COLOR.error
      return 'var(--dsw-alias-label-tertiary)'
    }

    /** 把探测负载状态映射为输入栏视图状态;未知形状保持旧状态,不误改展示。 */
    function quotaPayloadStatus(payload, fallback) {
      if (payload?.status === 'ok') return 'ok'
      if (payload?.status === 'error') return 'error'
      if (payload?.status === 'unsupported') return 'unsupported'
      return fallback
    }

    /**
     * 合并一次宿主只读 quotaEntry 响应。
     * 同一供应商同一生效密钥下,本地主动探测若拿到 fetchedAt 更新的负载则保留,
     * 避免较慢的只读轮询把刚探测到的新结果覆盖回旧值。
     */
    function mergeQuotaEntryView(prev, next) {
      if (next === null || typeof next !== 'object') return prev
      if (prev === null || prev.provider !== next.provider) return next
      if (prev.keyId !== next.keyId) return next
      const prevPayload = prev.payload
      const nextPayload = next.payload
      if (prevPayload !== undefined) {
        const prevAt = prevPayload.fetchedAt ?? 0
        if (nextPayload === undefined) {
          // 宿主在本地探测结果之后才判定为“无快照”(如恢复备份清空缓存)时以宿主为准;
          // 若该只读响应早于本地结果(乱序迟到),保留本地较新负载。
          const checkedAt = typeof next.checkedAt === 'number' ? next.checkedAt : 0
          if (checkedAt <= prevAt) return { ...next, status: prev.status, payload: prevPayload }
        } else if (prevAt > (nextPayload.fetchedAt ?? 0)) {
          return { ...next, status: prev.status, payload: prevPayload }
        }
      }
      return next
    }

    /**
     * 把一次本地 quotaKey 结果并入当前视图。
     * 仅同供应商同生效密钥的新鲜结果(按 fetchedAt 不倒退)才覆盖,乱序迟到响应直接丢弃。
     */
    function mergeLocalQuotaResult(prev, provider, keyId, payload) {
      if (prev === null || prev.provider !== provider || prev.keyId !== keyId) return prev
      const prevAt = typeof prev.payload?.fetchedAt === 'number' ? prev.payload.fetchedAt : -1
      const nextAt = typeof payload?.fetchedAt === 'number' ? payload.fetchedAt : -1
      if (nextAt < prevAt) return prev
      return { ...prev, status: quotaPayloadStatus(payload, prev.status), payload }
    }

    /** 输入框额度按钮的 14px 圆环字形:填充弧长表示剩余比例,与上游同构。 */
    function InputQuotaGlyph(props) {
      const fill = Math.min(1, Math.max(0, props.fill))
      const radius = 5.5
      const circumference = 2 * Math.PI * radius
      const capReach = 2
      const nominal = fill * circumference
      const dashLen = fill >= 1 ? circumference : nominal <= capReach ? nominal : nominal - capReach
      return h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true, style: { display: 'block' } },
        h('circle', {
          cx: 7, cy: 7, r: radius, fill: 'none', stroke: 'currentColor', strokeWidth: 2, opacity: 0.22,
        }),
        fill > 0
          ? h('circle', {
            cx: 7, cy: 7, r: radius, fill: 'none', stroke: 'currentColor', strokeWidth: 2,
            strokeLinecap: fill < 1 ? 'round' : 'butt',
            strokeDasharray: `${dashLen.toFixed(3)} ${circumference.toFixed(3)}`,
            transform: 'rotate(-90 7 7)',
          })
          : null)
    }

    /** 输入框额度面板里的窗口明细列表:与圆环弹层共用同一套展示模型。 */
    function QuotaWindowList(props) {
      const t = props.t
      const display = props.display
      return h(React.Fragment, null, (display?.windows ?? []).map((entry) => {
        const win = entry.raw
        // 纯余额窗口(无总量分母):展示金额与可用性,没有百分比条和重置时间。
        if (entry.pureBalance) {
          const amount = entry.amount !== undefined ? formatAmount(entry.amount.value, entry.amount.unit) : '-'
          return h('div', { key: `${win?.tier ?? 'balance'}-${entry.index}`, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between' } },
              h('span', null, t('quota')),
              h('strong', { style: { color: entry.empty ? STATUS_COLOR.error : STATUS_COLOR.success } }, amount)),
            entry.empty ? h('div', { style: { opacity: 0.7 } }, t('quotaBalanceEmpty')) : null)
        }
        const remaining = entry.ratio
        const amountText = entry.amount !== undefined ? formatAmount(entry.amount.value, entry.amount.unit) : undefined
        const windowLabel = entry.name !== undefined
          ? entry.name
          : (win?.tier === 'balance' ? t('quota') : tierLabel(win?.tier))
        const labelText = remaining === undefined && entry.name !== undefined
          ? entry.name
          : `${windowLabel}${amountText !== undefined ? ` · ${amountText}` : ''} ${t('quotaRemaining')}`
        const barColor = remainingColor(remaining)
        return h('div', { key: `${win?.tier ?? 'window'}-${win?.name ?? ''}-${entry.index}`, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between' } },
            h('span', null, labelText),
            remaining !== undefined ? h('strong', null, `${Math.round(remaining)}%`) : null),
          remaining !== undefined
            ? h('div', {
              style: {
                height: 4, borderRadius: 2,
                background: 'var(--dsw-alias-border-l2)',
                overflow: 'hidden',
              },
            }, h('div', {
              style: {
                height: '100%',
                width: `${Math.min(100, remaining)}%`,
                background: barColor,
              },
            }))
            : null,
          remaining !== undefined && entry.resetAt !== undefined && entry.resetAt > 0
            ? h('div', { style: { opacity: 0.6 } }, `${formatReset(entry.resetAt)} ${t('resetSuffix')}`)
            : null)
      }))
    }

    /**
     * 模型目录服务句柄:与 token-usage 输入栏额度按钮同样走可选注入,
     * 用于实时读取当前会话模型芯片所选中的供应商。服务晚到时通知已挂载按钮重渲染。
     */
    const modelDirectory = { service: undefined, listeners: new Set() }

    function setModelDirectoryService(service) {
      modelDirectory.service = service
      for (const listener of Array.from(modelDirectory.listeners)) {
        try { listener() } catch { /* 单个订阅者异常不影响其他订阅者 */ }
      }
    }

    /** 订阅当前会话模型芯片的实时选择(供应商/模型)。服务缺失或作用域不可解析时返回 undefined。 */
    function useChipSelection(sessionId) {
      const [, setRevision] = useState(0)
      const service = modelDirectory.service
      const scopeKey = `${typeof sessionId === 'string' ? sessionId : ''}\t${service === undefined ? '0' : '1'}`
      const read = () => {
        if (typeof sessionId !== 'string' || sessionId === '' || service === undefined) return undefined
        try {
          return service.directoryFor(sessionId)?.store?.getSnapshot?.()?.current ?? undefined
        } catch {
          return undefined
        }
      }
      const [cached, setCached] = useState(() => ({ scopeKey, selection: read() }))
      useEffect(() => {
        const listener = () => setRevision(value => value + 1)
        modelDirectory.listeners.add(listener)
        // 监听注册前服务可能刚到达且无人通知:注册后主动重读一次,补齐通知窗口。
        setRevision(value => value + 1)
        return () => { modelDirectory.listeners.delete(listener) }
      }, [])
      useEffect(() => {
        const next = { scopeKey, selection: read() }
        setCached(next)
        if (typeof sessionId !== 'string' || sessionId === '' || service === undefined) return undefined
        let store
        try {
          store = service.directoryFor(sessionId)?.store
        } catch {
          return undefined
        }
        if (store === null || store === undefined || typeof store.subscribe !== 'function') return undefined
        return store.subscribe(() => { setCached({ scopeKey, selection: read() }) })
      }, [sessionId, service]) // eslint-disable-line react-hooks/exhaustive-deps
      // 会话或服务已切换但 effect 尚未提交时,直接按当前作用域读取,首帧不返回旧会话的选择。
      return cached.scopeKey === scopeKey ? cached.selection : read()
    }

    /**
     * 输入栏额度按钮:注册在 `conversation.input.right` 槽位(模型芯片左侧)。
     *
     * 跟随当前会话模型芯片所选供应商,只读轮询本插件宿主 `quotaEntry` 得到的
     * 当前生效密钥快照;首次无快照补查一次,点击打开/手动刷新时调用 `quotaKey`,
     * 面板打开期间每 60 秒跟随刷新,关闭即停。
     * 未纳管、关闭探测、无适配器、无生效密钥或不支持时自动隐藏,不占工具栏。
     * 点击打开明细弹层(复用 Popover),悬停用原生 title 给出供应商与剩余数值。
     */
    function InputQuotaButton(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const translate = typeof props?.t === 'function' ? props.t : t
      const narrow = useNarrowScreen()
      const selection = useChipSelection(sessionId)
      const provider = typeof selection?.provider === 'string' ? selection.provider : ''
      const [view, setView] = useState(null)
      const [open, setOpen] = useState(false)
      const [refreshing, setRefreshing] = useState(false)
      const rootRef = useRef(null)
      const triggerRef = useRef(null)
      const panelRef = useRef(null)
      const refreshSeqRef = useRef(0)

      // 供应商切换:清空旧快照并自适应轮询只读视图;隐藏态降频、页面不可见时暂停请求。
      useEffect(() => {
        setView(null)
        setOpen(false)
        setRefreshing(false)
        refreshSeqRef.current += 1
        if (provider === '') return undefined
        let cancelled = false
        let timer
        let controller
        let inFlight = false
        const schedule = (ms) => {
          if (cancelled) return
          timer = setTimeout(tick, ms)
        }
        const tick = () => {
          if (cancelled || inFlight) return
          timer = undefined
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            schedule(60000)
            return
          }
          inFlight = true
          controller = new AbortController()
          api('quotaEntry', { provider }, { signal: controller.signal }).then((next) => {
            if (cancelled) return
            inFlight = false
            setView((prev) => mergeQuotaEntryView(prev, next))
            const status = next?.status
            // 可见可展示态 15 秒同步;隐藏/不支持等状态 60 秒低频探测即可。
            schedule(status === 'ok' || status === 'error' || status === 'pending' ? 15000 : 60000)
          }).catch(() => {
            inFlight = false
            if (!cancelled) schedule(30000)
          })
        }
        const onVisibility = () => {
          if (cancelled) return
          if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
            if (timer !== undefined) clearTimeout(timer)
            timer = undefined
            tick()
          }
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        void tick()
        return () => {
          cancelled = true
          if (timer !== undefined) clearTimeout(timer)
          if (controller !== undefined) controller.abort()
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [provider])

      const activeKeyId = view !== null && view.provider === provider && typeof view.keyId === 'string' ? view.keyId : undefined
      const activeStatus = view !== null && view.provider === provider ? view.status : undefined

      // 生效密钥已知时:无快照立即补查一次(false 可吃宿主 60 秒 TTL);
      // 面板打开期间每 60 秒跟随刷新,关闭即停,避免与宿主后台探测重复打厂商接口。
      useEffect(() => {
        if (provider === '' || activeKeyId === undefined) return undefined
        if (activeStatus !== 'pending' && activeStatus !== 'ok' && activeStatus !== 'error') return undefined
        if (activeStatus !== 'pending' && !open) return undefined
        let cancelled = false
        const controller = new AbortController()
        const run = (force) => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          api('quotaKey', { provider, keyId: activeKeyId, force }, { signal: controller.signal }).then((result) => {
            if (cancelled || result?.ok !== true || result.payload === undefined) return
            setView((prev) => mergeLocalQuotaResult(prev, provider, activeKeyId, result.payload))
          }).catch(() => { /* 自动刷新失败保持旧快照;用户仍可点击刷新重试 */ })
        }
        if (activeStatus === 'pending') void run(false)
        const timer = open && activeStatus !== 'pending'
          ? setInterval(() => { void run(false) }, 60000)
          : undefined
        return () => {
          cancelled = true
          if (timer !== undefined) clearInterval(timer)
          controller.abort()
        }
      }, [provider, activeKeyId, activeStatus, open]) // eslint-disable-line react-hooks/exhaustive-deps

      const current = view !== null && view.provider === provider ? view : null
      const payload = current?.payload
      const barView = current !== null && (current.status === 'ok' || current.status === 'error')
        ? quotaBarViewOf(payload)
        : undefined
      const visible = current !== null && barView !== undefined

      useEffect(() => {
        if (!visible && open) setOpen(false)
      }, [visible, open])

      // 打开后把焦点移入 dialog 面板,键盘/读屏不必穿过整个文档才够到刷新按钮。
      useEffect(() => {
        if (!open) return
        const node = panelRef.current
        if (node !== null && typeof node.focus === 'function') {
          try { node.focus({ preventScroll: true }) } catch { /* 非标准焦点环境忽略 */ }
        }
      }, [open])

      // Esc 关闭时把焦点归还触发按钮;点击外部关闭不抢回输入焦点。
      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented === true) return
          const trigger = triggerRef.current
          if (trigger !== null && typeof trigger.focus === 'function') {
            try { trigger.focus({ preventScroll: true }) } catch { /* 非标准焦点环境忽略 */ }
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [open])

      const refresh = (force) => {
        if (provider === '' || activeKeyId === undefined) return
        // 请求代次:只有最新一次刷新有权清忙碌态,避免旧请求的 finally 提前解除新请求的禁用。
        const seq = refreshSeqRef.current + 1
        refreshSeqRef.current = seq
        setRefreshing(true)
        api('quotaKey', { provider, keyId: activeKeyId, force }).then((result) => {
          if (seq !== refreshSeqRef.current) return
          if (result?.ok !== true || result.payload === undefined) return
          setView((prev) => mergeLocalQuotaResult(prev, provider, activeKeyId, result.payload))
        }).catch(() => { /* 刷新失败保留旧值;最近一次探测结果与错误仍由下一次响应更新 */ }).finally(() => {
          if (seq === refreshSeqRef.current) setRefreshing(false)
        })
      }

      if (!visible || current === null || barView === undefined) return null

      const displayName = typeof current.displayName === 'string' && current.displayName !== ''
        ? current.displayName
        : provider
      let triggerTitle = `${displayName} · ${translate('quota')}`
      if (barView.kind === 'error') {
        const message = payload?.error?.message
        triggerTitle = typeof message === 'string' && message !== ''
          ? `${displayName} · ${translate('quotaError')}: ${message}`
          : `${displayName} · ${translate('quotaError')}`
      } else if (barView.figure === undefined) {
        triggerTitle = `${displayName} · ${translate('quota')}`
      } else if (barView.figureKind === 'amount') {
        triggerTitle = `${displayName} · ${translate('quota')} ${barView.figure}`
      } else if (barView.figureKind === 'name') {
        triggerTitle = `${displayName} · ${barView.figure}`
      } else {
        triggerTitle = `${displayName} · ${translate('quotaRemaining')} ${barView.figure}`
      }

      const panel = open
        ? h(Popover, {
          minWidth: 250,
          anchorRef: rootRef,
          narrow,
          centered: true,
          role: 'dialog',
          ariaLabel: `${displayName} · ${translate('quota')}`,
          panelRef,
          onClose: () => setOpen(false),
        },
        h(NarrowContext.Provider, { value: narrow },
          h(React.Fragment, null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h('strong', {
                style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              }, displayName,
              payload?.status === 'ok' && payload.planTier !== undefined
                ? h('span', { style: { opacity: 0.65, fontWeight: 'normal' } }, ` · ${payload.planTier}`)
                : null),
              h('div', { style: { flex: 1 } }),
              h(IconButton, {
                icon: 'refresh',
                title: translate('quotaRefresh'),
                disabled: refreshing,
                busy: refreshing,
                onClick: () => refresh(true),
              })),
            h('div', {
              style: {
                display: 'flex', alignItems: 'baseline', justifyContent: 'space-between',
                gap: 8, fontSize: 11, opacity: 0.65, minWidth: 0,
              },
            },
            h('span', {
              style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              title: current.alias,
            }, `${translate('currentKey')}: ${current.alias ?? '-'}`),
            typeof payload?.fetchedAt === 'number'
              ? h('span', { style: { flex: 'none' } }, `${translate('quotaFetchedAt')}: ${new Date(payload.fetchedAt).toLocaleTimeString()}`)
              : null),
            payload?.status === 'error'
              ? h('div', { role: 'alert', style: { color: STATUS_COLOR.error, lineHeight: 1.5, overflowWrap: 'anywhere' } },
                `${translate('quotaError')}: ${payload?.error?.message ?? translate('unknownError')}`)
              : h(QuotaWindowList, { display: barView.display, t: translate }))))
        : null

      return h('span', { ref: rootRef, style: { position: 'relative', display: 'inline-flex', flex: 'none' } },
        h('button', {
          ref: triggerRef,
          type: 'button',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': triggerTitle,
          title: triggerTitle,
          onClick: () => {
            if (!open) {
              setOpen(true)
              // 打开即刷新(宿主 60 秒 TTL 缓存兜底),与上游输入栏额度按钮交互一致。
              refresh(false)
            } else {
              setOpen(false)
            }
          },
          style: {
            display: 'grid',
            placeItems: 'center',
            flex: 'none',
            width: 28,
            height: 28,
            padding: 0,
            border: 'none',
            borderRadius: 999,
            background: open ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent',
            color: quotaBarToneColor(barView.tone),
            cursor: 'pointer',
          },
        }, h(InputQuotaGlyph, { fill: barView.fill })),
        panel)
    }

    /**
     * tooltip 式二次确认弹层:确认/取消都是纯图标。
     * anchorRef 必传:弹层 portal 到 body,靠锚点实测坐标决定弹出位置与方向。
     */
    function ConfirmPopover(props) {
      // 总是渲染在 NarrowContext.Provider 子树内,自读窄屏状态,免调用方逐层透传。
      const narrow = useContext(NarrowContext)
      // 翻译函数自给自足:调用方不传 t 时回退内置中文。此前依赖 props.t,
      // 而三个调用点都没传——确认弹层一渲染就崩,把整个入口槽位拖垮。
      const translate = props.t ?? fallbackText
      // danger:危险操作(如恢复会覆盖整个密钥池)的确认按钮用红色区分,
      // 避免与"纳入池"等良性确认在视觉上无法区分。
      return h(Popover, { minWidth: 190, anchorRef: props.anchorRef, narrow, onClose: props.onCancel },
        h('div', null, props.message),
        h('div', { style: { display: 'flex', gap: 6, justifyContent: 'flex-end' } },
          h(IconButton, {
            icon: 'check',
            title: props.confirmLabel,
            primary: true,
            danger: props.danger === true,
            disabled: props.busy,
            onClick: props.onConfirm,
          }),
          h(IconButton, { icon: 'close', title: translate('cancel'), onClick: props.onCancel })))
    }

    /** 小型文本输入行。窄屏加大内边距,保证手机上的触控目标高度。 */
    function TextField(props) {
      const narrow = useContext(NarrowContext)
      return h('input', {
        type: props.type ?? 'text',
        value: props.value,
        placeholder: props.placeholder,
        onChange: event => props.onChange(event.target.value),
        onBlur: props.onBlur,
        onKeyDown: event => {
          if (event.key === 'Enter' && props.onEnter) props.onEnter()
        },
        style: {
          flex: '1',
          minWidth: 0,
          padding: narrow ? '8px 10px' : '4px 8px',
          fontSize: 12,
          borderRadius: 6,
          ...FIELD_SKIN,
          outline: 'none',
        },
      })
    }

    /**
     * 自定义供应商下拉:非原生 select;每个已纳管供应商条目右侧带
     * 取消纳管图标(点击弹 tooltip 确认)。
     */
    function ProviderDropdown(props) {
      const [open, setOpen] = useState(false)
      const [confirming, setConfirming] = useState(null)
      const wrapRef = useRef(null)
      /** provider → 取消纳管按钮的 ref:确认弹层的定位锚点,按供应商名缓存保证身份稳定。 */
      const unlinkAnchorRefs = useRef({})
      useOutside(open, wrapRef, () => { setOpen(false); setConfirming(null) })
      const current = props.providers.find(entry => entry.provider === props.value)
      return h('div', { ref: wrapRef, style: { position: 'relative' } },
        h('button', {
          onClick: () => setOpen(value => !value),
          style: {
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '5px 8px',
            fontSize: 12,
            borderRadius: 6,
            ...FIELD_SKIN,
            cursor: 'pointer',
          },
        },
        h(Icon, { name: 'key', size: 12 }),
        h('span', { style: { flex: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis' } },
          current ? `${current.displayName}(${current.keyCount})` : '-'),
        h(Icon, { name: 'chevron', size: 12 })),
        // 展开式内联列表:撑开布局,不覆盖下方内容。
        // 窄屏才钳宽截断;桌面保持原有溢出可见行为,不做视觉变化。
        open ? h('div', {
          style: {
            marginTop: 6,
            padding: 4,
            borderRadius: 8,
            border: HAIRLINE_L2,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            ...(useContext(NarrowContext)
              ? { maxWidth: '100%', overflow: 'hidden', boxSizing: 'border-box' }
              : null),
          },
        },
        props.providers.map(entry => {
          // 先取局部变量再用:两处引用必须指向同一个 ref 对象,
          // 分开写 ??= 会把"同一键"变成隐式约定,改键表达式就静默错位。
          const unlinkAnchor = unlinkAnchorRefs.current[entry.provider] ??= React.createRef()
          return h('div', {
          key: entry.provider,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 6px',
            borderRadius: 6,
            background: entry.provider === props.value
              ? 'var(--dsw-alias-interactive-bg-active)'
              : 'transparent',
          },
        },
        h('button', {
          onClick: () => { props.onSelect(entry.provider); setOpen(false) },
          style: {
            flex: 1, textAlign: 'left', border: 'none', background: 'transparent',
            color: 'inherit', cursor: 'pointer', fontSize: 12, padding: 0,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          },
        }, `${entry.displayName}(${entry.keyCount})`),
        // 限流中是否继续参与探测调度(渠道级开关)。
        // 余额型渠道默认开:它的冷却没有重置时间可等,探测是唯一恢复通道;
        // 其余默认关:探测请求自己会继续吃 429,把退避越拉越长。
        // 不支持探测(解析不到适配器)的渠道不显示这个开关。
        entry.quotaSupported === false ? null : h(ProbeToggle, {
          checked: entry.probeWhileLimited === true,
          busy: props.busy,
          title: props.t('probeWhileLimitedTip'),
          onToggle: () => props.onToggleProbeLimited(entry.provider, entry.probeWhileLimited !== true),
        }),
        h(IconButton, {
          icon: 'unlink',
          title: props.t('removeProvider'),
          danger: true,
          disabled: props.busy,
          buttonRef: unlinkAnchor,
          // 保留 mousedown 冒泡阻断:Popover 已把锚点算作内部,不再需要它防抖,
          // 但它是触发按钮的既有契约,删除属于无关重构。
          onMouseDown: event => event.stopPropagation(),
          onClick: () => setConfirming(confirming === entry.provider ? null : entry.provider),
        }),
        // 确认弹层以取消纳管按钮为锚点:portal 后不再依赖行内相对定位。
        confirming === entry.provider
          ? h(ConfirmPopover, {
            message: props.t('confirmRemove'),
            confirmLabel: props.t('removeProvider'),
            busy: props.busy,
            anchorRef: unlinkAnchor,
            onConfirm: () => props.onRemove(entry.provider),
            onCancel: () => setConfirming(null),
          })
          : null)
        })) : null,
      )
    }
    /** 同源 API 路径与统一调用;返回数据或抛出错误消息。 */
    const apiPath = '/dsh-key-managment/api'
    async function api(action, params = {}, options = {}) {
      const response = await fetch(apiPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...params }),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      })
      const payload = await response.json().catch(() => null)
      if (payload === null || payload.ok !== true) {
        throw new Error(payload?.error ?? `请求失败(${response.status})`)
      }
      return payload
    }

    /**
     * 模式选择器:触发按钮 + 内联展开列表,替代原生 select 的样式。
     * 列表绝对定位(小面板、浮在参数行上方),不挤占布局。
     */
    function ModePicker(props) {
      const [open, setOpen] = useState(false)
      const wrapRef = useRef(null)
      useOutside(open, wrapRef, () => setOpen(false))
      const current = props.options.find(option => option.value === props.value)
      return h('div', { ref: wrapRef, style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          onClick: () => setOpen(value => !value),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 8px',
            fontSize: 12,
            borderRadius: 6,
            ...FIELD_SKIN,
            cursor: 'pointer',
          },
        },
        current?.label ?? '-',
        h(Icon, { name: 'chevron', size: 11 })),
        open ? h('div', {
          onClick: event => event.stopPropagation(),
          style: {
            position: 'absolute',
            top: 'calc(100% + 4px)',
            left: 0,
            zIndex: 70,
            minWidth: 130,
            // 仅窄屏钳宽:桌面保持原有无上限宽度,长模式名可撑开。
            ...(useContext(NarrowContext)
              ? { maxWidth: 'min(180px, calc(100vw - 32px))' }
              : null),
            padding: 4,
            borderRadius: 8,
            border: HAIRLINE_L2,
            ...OPAQUE_SURFACE_STYLE,
            color: 'var(--dsw-alias-label-primary)',
            boxShadow: 'var(--dsw-shadow-lv3)',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          },
        },
        props.options.map(option => h('button', {
          key: option.value,
          onClick: () => { props.onChange(option.value); setOpen(false) },
          style: {
            textAlign: 'left',
            padding: '4px 8px',
            fontSize: 12,
            borderRadius: 6,
            border: 'none',
            background: option.value === props.value
              ? 'var(--dsw-alias-interactive-bg-active)'
              : 'transparent',
            color: 'var(--dsw-alias-label-primary)',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        }, option.label))) : null,
      )
    }

    /** 悬浮框主体。 */
    function PoolPanel() {
      // 手机布局:视口 ≤ 480px 时面板改为近全屏宽,子树通过上下文共享该状态。
      const narrow = useNarrowScreen()
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [provider, setProvider] = useState('')
      const [newValue, setNewValue] = useState('')
      const [newAlias, setNewAlias] = useState('')
      const [renaming, setRenaming] = useState(null)
      const [renameValue, setRenameValue] = useState('')
      const [confirmDelete, setConfirmDelete] = useState(null)
      /** 批量添加:展开状态、粘贴文本与导入结果。 */
      const [batchOpen, setBatchOpen] = useState(false)
      const [batchText, setBatchText] = useState('')
      const [batchResult, setBatchResult] = useState(null)
      /** 当前页签:'pool' 密钥池 / 'settings' 设置。弹窗关闭即卸载,重开默认回密钥池。 */
      const [tab, setTab] = useState('pool')
      /** keyId → 余额探测负载;undefined 表示尚未探测。 */
      const [quotas, setQuotas] = useState({})
      /** 正在刷新的密钥 id。 */
      const [refreshingKey, setRefreshingKey] = useState(null)
      /** 正在复制取值的密钥 id；同一时刻只允许一个复制任务。 */
      const [copyingKey, setCopyingKey] = useState(null)
      /** 复制结果反馈：{ keyId, ok }；只记录行与成败，不保存密钥值。 */
      const [copyFeedback, setCopyFeedback] = useState(null)
      const copyTimerRef = useRef(null)
      const copyInFlight = useRef(false)
      /** 密钥列表已渲染条数:分页展示,滚动触底时追加一页。 */
      const [visibleKeyCount, setVisibleKeyCount] = useState(KEY_PAGE_SIZE)
      /** 是否展开显示无效密钥。默认收起:失效密钥会把列表撑满。 */
      const [showInvalidKeys, setShowInvalidKeys] = useState(false)
      /** 密钥列表滚动容器:切换供应商时把滚动位置复位到顶部。 */
      const keyListRef = useRef(null)
      /**
       * keyId → 删除按钮的 ref。弹层 portal 到 body 后要靠锚点实测坐标定位,
       * 而密钥行是动态列表,每行都需要独立的 ref 对象;用 Map 缓存可保证
       * 重渲染时 ref 身份稳定(否则每次渲染新建 ref 会触发 measure 抖动)。
       * 键集合只增不减:密钥删除后条目会滞留到面板卸载为止,单个条目只有
       * 一个 { current: null },量级可忽略;不做按 listedKeys 同步清理,
       * 避免为此加 effect。
       */
      const deleteAnchorRefs = useRef({})
      /** 复制按钮锚点:失败提示必须 portal 到 body,不能挤进按钮组或随列表被裁切。 */
      const copyAnchorRefs = useRef({})
      const mounted = useRef(true)
      // 卸载守卫:挂载时复位为 true,卸载时置 false。
      // 只在 cleanup 里置 false 是不够的——React 18 StrictMode 会"挂载→卸载→再挂载",
      // 第二次挂载后 mounted.current 会一直停在 false,面板从此不再更新。
      useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
          if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current)
            copyTimerRef.current = null
          }
        }
      }, [])

      const run = useCallback(async (fn) => {
        setBusy(true)
        setError('')
        try {
          const next = await fn()
          // 视图字段兜底:响应缺 providers/available/quotas 时补空集合,
          // 避免渲染直接抛错把整块面板打白(不变量:响应必须含完整视图字段)。
          const normalized = {
            ...next,
            providers: Array.isArray(next?.providers) ? next.providers : [],
            available: Array.isArray(next?.available) ? next.available : [],
            quotas: next?.quotas ?? {},
          }
          if (mounted.current) setState(normalized)
          return true
        } catch (cause) {
          // 返回成功布尔:调用方的 .then 只有在真正成功时才做清空/关编辑器,
          // 失败时保留用户输入(审查 P1-3)。
          if (mounted.current) setError(cause?.message ?? String(cause))
          return false
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [])

      const act = (action, params) => run(async () => {
        const next = await api(action, { provider, ...params })
        if (next.focus) setProvider(next.focus)
        return next
      })

      const clearCopyFeedback = useCallback(() => {
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current)
          copyTimerRef.current = null
        }
        setCopyFeedback(null)
      }, [])

      const copyKeyValue = async (key) => {
        if (copyInFlight.current || busy || key.valueMissing) return
        copyInFlight.current = true
        setCopyingKey(key.id)
        clearCopyFeedback()
        let feedback = { keyId: key.id, ok: false }
        try {
          const copied = await copyFetchedTextToClipboard(() => (
            api('copyKey', { provider, keyId: key.id }).then(payload => {
              if (typeof payload.value !== 'string' || payload.value.length === 0) {
                throw new Error('密钥值缺失')
              }
              return payload.value
            })
          ))
          feedback = { keyId: key.id, ok: copied }
        } catch {
          // 兜底保持失败反馈；不记录或回显可能携带原文的异常。
          feedback = { keyId: key.id, ok: false }
        } finally {
          copyInFlight.current = false
          if (mounted.current) setCopyingKey(current => current === key.id ? null : current)
        }
        if (!mounted.current) return
        setCopyFeedback(feedback)
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null
          if (mounted.current) setCopyFeedback(null)
        }, feedback.ok ? 1500 : 2000)
      }

      useEffect(() => {
        run(() => api('getState'))
      }, [run])

      // 视图返回后校正当前选中的供应商。
      useEffect(() => {
        if (state === null) return
        const names = state.providers.map(entry => entry.provider)
        if (names.length === 0) { setProvider(''); return }
        const wanted = state.focus ?? provider
        setProvider(names.includes(wanted) ? wanted : names[0])
      }, [state]) // eslint-disable-line react-hooks/exhaustive-deps

      // 切换供应商时回到第一页并滚回列表顶部。
      // 用 layout effect 在绘制前复位:普通 effect 会先按旧页数与旧滚动位置
      // 绘制一帧(从已展开多页的供应商切过来时会闪一下整份列表)。
      // 不复位页数与滚动位置的话,新列表一进来就贴着底部,轻滚即触发"下一页"。
      useLayoutEffect(() => {
        setVisibleKeyCount(KEY_PAGE_SIZE)
        // 展开状态也回到默认收起:切换渠道后重新面对一堆无效密钥没有意义。
        setShowInvalidKeys(false)
        if (keyListRef.current !== null) keyListRef.current.scrollTop = 0
      }, [provider])

      const current = state?.providers?.find(entry => entry.provider === provider) ?? null

      // 密钥清单派生:分页、折叠行、行内渲染都用这几份,必须在使用前算好。
      // 无效密钥默认不进入渲染清单:密钥多起来后,已失效的密钥会把列表撑满,
      // 真正在用的那把反而要翻很久。它们仍留在池里(不自动删除,避免误判丢
      // 密钥),由列表顶部的折叠行暴露数量,展开后照常可以手动删除。
      const allKeys = current ? current.keys : []
      const invalidKeys = allKeys.filter(key => key.health === 'invalid')
      const listedKeys = showInvalidKeys ? allKeys : allKeys.filter(key => key.health !== 'invalid')

      // 数据变化后若仍停在列表底部,补一页。
      // 典型场景:恰好加载完一整页(或全部)时停在底部新增密钥——已渲染行没变,
      // 容器不产生 scroll 事件,新密钥会一直卡在未渲染的下一页里,
      // 用户看到"添加成功"却找不到新密钥。这里与滚动处理共用同一触底判定兜底,
      // 顺带覆盖"一页内容不足一屏、容器不可滚"的参数组合。
      // tab 也进依赖:设置页签期间列表被 display:none(量不到布局)而跳过,
      // 切回密钥池页签时靠它重做一次判定,避免停留在"旧底部"的列表卡住不补页。
      useEffect(() => {
        // 同样按已渲染清单算:无效密钥隐藏时不参与分页,否则会多补出空页。
        const total = listedKeys.length
        if (visibleKeyCount >= total) return
        if (!isNearListBottom(keyListRef.current)) return
        setVisibleKeyCount(count => Math.min(count + KEY_PAGE_SIZE, total))
      }, [state, provider, tab, visibleKeyCount]) // eslint-disable-line react-hooks/exhaustive-deps

      // 余额来自 getState 下发的持久化快照(后台定时探测维护);
      // 打开弹窗/切换供应商零探测,避免触发厂商限流。
      // 全量重建而非合并:删除密钥/取消纳管后旧条目必须消失(审查 P2-8)。
      useEffect(() => {
        if (state === undefined || state === null) return
        if (state.quotas === undefined || state.quotas === null) return
        const map = {}
        for (const [cacheKey, payload] of Object.entries(state.quotas)) {
          // 服务端下发的是 `供应商/密钥 id`:按最后一个 '/' 切分,
          // 供应商名里若含 '/' 也不会取错段。
          const keyId = cacheKey.slice(cacheKey.lastIndexOf('/') + 1)
          if (keyId !== undefined && keyId.length > 0) map[keyId] = payload
        }
        setQuotas(map)
      }, [state]) // eslint-disable-line react-hooks/exhaustive-deps

      /** 立即刷新一把密钥的余额(force 绕过缓存)。 */
      const refreshQuota = (keyId) => {
        setRefreshingKey(keyId)
        api('quotaKey', { provider, keyId, force: true })
          .then((next) => {
            if (mounted.current && next.ok) {
              setQuotas(prev => ({ ...prev, [keyId]: next.payload }))
              setError('')
            }
          })
          .catch((cause) => {
            // 失败必须让用户看见:否则圆环停在旧值上,
            // 看起来像"余额没变",实际是探测请求挂了。
            if (mounted.current) setError(cause?.message ?? String(cause))
          })
          .finally(() => { if (mounted.current) setRefreshingKey(null) })
      }

      const valueNote = (key) => (key.valueMissing ? ` (${t('noValue')})` : '')

      /* ---------------- 区块(数组式构建,避免深层嵌套的括号歧义) ---------------- */

      const headerBlock = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('strong', { style: { fontSize: 13 } }, t('title')),
        h('div', { style: { flex: 1 } }),
        h(IconButton, { icon: 'refresh', title: t('refresh'), disabled: busy, onClick: () => act('refresh') }))

      // 错误提示:左侧色条标记 + 无底色。
      // 不用危险色做半透明底:那层红会把错误文字本身的对比度从 4.50/4.77
      // 拉低到 4.14/3.96,两个主题都跌破 AA;而且亮色下红底与白底的差异
      // 只有 1.09:1,用户根本看不出这里是一块提示。
      // 改用 2px 色条:提示块有明确标记,文字仍落在面板底色上,对比度不打折。
      const errorBlock = error
        ? h('div', {
          style: {
            padding: '4px 8px',
            borderRadius: 4,
            borderLeft: '2px solid var(--dsw-alias-state-error-primary)',
            color: STATUS_COLOR.error,
          },
        }, `${t('error')}: ${error}`)
        : null

      const dropdownBlock = state && state.providers.length > 0
        ? h(ProviderDropdown, {
          providers: state.providers,
          value: provider,
          busy,
          t,
          onSelect: setProvider,
          onRemove: (name) => act('removeProvider', { provider: name }),
          onToggleProbeLimited: (name, next) => act('setProbeWhileLimited', { provider: name, probeWhileLimited: next }),
        })
        : null

      // 当前生效密钥卡片
      let currentBlock = null
      if (current) {
        let content
        if (current.unknown !== null) {
          content = h(React.Fragment, null,
            h('span', null, `${t('unknownKey')}(…${current.unknown.tail})`),
            h('div', { style: { flex: 1 } }),
            h(IconButton, {
              icon: 'plus',
              title: t('adopt'),
              disabled: busy,
              onClick: () => act('adoptCurrentKey'),
            }))
        } else {
          const active = current.keys.find(key => key.id === current.activeKeyId)
          content = h('span', null, active ? active.alias + valueNote(active) : '-')
        }
        currentBlock = h('div', {
          style: {
            padding: '6px 8px',
            borderRadius: 8,
            background: 'var(--dsw-alias-interactive-bg-active)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          },
        },
        h('span', { style: { opacity: 0.7 } }, `${t('currentKey')}:`),
        content)
      }

      // 密钥列表:每行 = 名称 + 余额 + 生效中/限流标签 + 按钮组(圆环/使用/复制/改名/删除)
      // 分页:只把前 visibleKeyCount 条交给渲染。allKeys/invalidKeys/listedKeys
      // 在上面统一派生(分页与折叠行共用),这里只做切片。
      const visibleKeys = listedKeys.slice(0, visibleKeyCount)
      // 滚动触底后追加一页。纯前端切片:全量密钥已在 state 里,无需分页请求;
      // 到末页时函数式更新返回原值,React 会跳过重渲染,不会产生空页。
      const handleKeyListScroll = (event) => {
        if (!isNearListBottom(event.currentTarget)) return
        const total = listedKeys.length
        setVisibleKeyCount(count => (count >= total ? count : Math.min(count + KEY_PAGE_SIZE, total)))
      }
      const keyRows = current
        ? visibleKeys.map((key) => {
          const rowStyle = {
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '3px 4px',
            borderRadius: 8,
            // 当前生效行用业务蓝描边。
            // 不用 button-primary-fill:那是主按钮的填充色(亮色近黑、暗色近白),
            // 做 1px 整框会盖过行内主按钮,且与「使用」按钮同色互相稀释强调。
            // 也不用 border-selected(#adb2b8):它在亮色白底上只有 2.13:1,
            // 达不到非文字 3:1,细线在亮色面板上几乎看不见。
            // 业务蓝亮 #4176e6 对白底 4.23:1、暗 #7aaaff 对 layer-2 5.99:1,两主题都达标。
            border: key.id === current.activeKeyId && current.unknown === null
              ? '1px solid var(--dsw-alias-state-business-primary)'
              : '1px solid transparent',
          }
          if (renaming === key.id) {
            const input = h(TextField, {
              value: renameValue,
              onChange: setRenameValue,
              onEnter: () => act('renameKey', { keyId: key.id, alias: renameValue }).then(ok => { if (ok) setRenaming(null) }),
            })
            const okButton = h(IconButton, {
              icon: 'check',
              title: t('ok'),
              disabled: busy,
              onClick: () => act('renameKey', { keyId: key.id, alias: renameValue }).then(ok => { if (ok) setRenaming(null) }),
            })
            const cancelButton = h(IconButton, { icon: 'close', title: t('cancel'), onClick: () => setRenaming(null) })
            return h('div', { key: key.id, style: rowStyle }, input, okButton, cancelButton)
          }
          const nameLabel = h('span', {
            style: {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              // 名称可压缩、金额不可压缩:余额型渠道金额必须始终可见,
              // 名称过长时让名称自己出省略号(minWidth:0 是 flex 子项能收缩的前提)。
              flex: '0 1 auto',
              minWidth: 0,
            },
            title: key.alias,
          }, key.alias + valueNote(key))
          const activeChip = key.id === current.activeKeyId && current.unknown === null
            ? h(Chip, { label: t('active'), color: 'var(--dsw-alias-label-tertiary)' })
            : null
          // 健康状态徽章:有效(绿)/限流(黄,含冷却剩余)/无效(红)/未知(灰)。
          // 余额型窗口为 0 时显示"余额不足",避免把"账户没钱"误报成"限流"。
          const keyBalance = balanceWindowOf(quotas[key.id])
          const keyBalanceEmpty = isBalanceEmpty(keyBalance)
          // 余额金额直接显示在名称后面:余额型渠道不必点开圆环弹窗才能看到钱。
          // 复用上面已经算好的 keyBalance,不重复解析 payload。
          const balanceLabel = h(BalanceLabel, { balance: keyBalance, t })
          const healthInfo = {
            ok: { label: t('healthOk'), color: STATUS_COLOR.success },
            limited: {
              label: key.limited
                ? (keyBalanceEmpty ? t('quotaBalanceEmpty') : `${t('healthLimited')} ${formatReset(key.cooldownUntil)}`)
                : t('healthOk'),
              color: keyBalanceEmpty ? STATUS_COLOR.error : STATUS_COLOR.warn,
            },
            invalid: { label: t('healthInvalid'), color: STATUS_COLOR.error },
            unknown: { label: t('healthUnknown'), color: 'var(--dsw-alias-label-tertiary)' },
          }[key.health ?? 'unknown']
          const healthChip = key.limited || key.health === 'invalid' || key.health === 'unknown'
            ? h(Chip, { label: healthInfo.label, color: healthInfo.color })
            : null
          const ring = h(QuotaRing, {
            payload: quotas[key.id],
            alias: key.alias,
            refreshing: refreshingKey === key.id,
            t,
            disabled: quotas[key.id]?.status === 'unsupported',
            onRefresh: () => refreshQuota(key.id),
          })
          const useButton = h(IconButton, {
            icon: 'use',
            title: t('activate'),
            disabled: busy || key.valueMissing,
            primary: true,
            onClick: () => act('activateKey', { keyId: key.id }),
          })
          const copyState = copyFeedback?.keyId === key.id ? copyFeedback : null
          const copyAnchor = copyAnchorRefs.current[key.id] ??= React.createRef()
          const copyButton = h(IconButton, {
            icon: copyState === null ? 'copy' : (copyState.ok ? 'check' : 'close'),
            title: copyState === null
              ? t('copyKey')
              : (copyState.ok ? t('copySuccess') : t('copyFailed')),
            ariaLabel: t('copyKey'),
            danger: copyState?.ok === false,
            disabled: busy || key.valueMissing || (copyingKey !== null && copyingKey !== key.id),
            busy: copyingKey === key.id,
            buttonRef: copyAnchor,
            onClick: () => copyKeyValue(key),
          })
          const renameButton = h(IconButton, {
            icon: 'rename',
            title: t('rename'),
            onClick: () => { setRenaming(key.id); setRenameValue(key.alias) },
          })
          const copyFailure = copyState?.ok === false
            ? h(Popover, {
              anchorRef: copyAnchor,
              narrow,
              minWidth: 80,
              onClose: clearCopyFeedback,
            }, h('span', {
              style: { color: STATUS_COLOR.error, whiteSpace: 'nowrap' },
            }, t('copyFailed')))
            : null
          // 删除确认弹层的锚点:portal 后要靠它实测坐标,不能用行内相对定位。
          const deleteAnchor = deleteAnchorRefs.current[key.id] ??= React.createRef()
          const deleteConfirm = confirmDelete === key.id
            ? h(ConfirmPopover, {
              message: t('confirmDelete'),
              confirmLabel: t('delete'),
              busy,
              anchorRef: deleteAnchor,
              onConfirm: () => { setConfirmDelete(null); act('deleteKey', { keyId: key.id }) },
              onCancel: () => setConfirmDelete(null),
            })
            : null
          const deleteButton = h(IconButton, {
            icon: 'trash',
            title: t('delete'),
            danger: true,
            disabled: busy,
            buttonRef: deleteAnchor,
            // 保留 mousedown 冒泡阻断:Popover 已把锚点算作内部,不再需要它防抖,
            // 但它是触发按钮的既有契约,删除属于无关重构。
            onMouseDown: event => event.stopPropagation(),
            onClick: () => setConfirmDelete(confirmDelete === key.id ? null : key.id),
          })
          const buttons = h('div', {
            style: { display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' },
          }, ring, useButton, copyButton, renameButton, copyFailure, deleteConfirm, deleteButton)
          return h('div', { key: key.id, style: rowStyle },
            nameLabel,
            balanceLabel,
            activeChip,
            healthChip,
            h('div', { style: { flex: 1 } }),
            buttons)
        })
        : null

      // 无效密钥折叠行:默认收起时列表只剩可用密钥,这一行说明"还有 N 个
      // 失效密钥没显示",并给出一键展开。全部密钥都失效时 keyRows 为空,
      // 这一行就是唯一入口——没有它整张列表看起来是空的。
      const invalidToggle = invalidKeys.length > 0
        ? h('button', {
          type: 'button',
          onClick: () => setShowInvalidKeys(value => !value),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 4px',
            border: 'none',
            borderRadius: 8,
            background: 'transparent',
            color: 'var(--dsw-alias-label-tertiary)',
            fontSize: 11,
            cursor: 'pointer',
            textAlign: 'left',
          },
        },
        // 图标只有 chevron 一个(默认朝下):展开时旋转 180° 表示"可收起",
        // 不为一个折叠行新增图标路径。
        h('span', {
          style: {
            display: 'inline-flex',
            flex: 'none',
            transform: showInvalidKeys ? 'rotate(180deg)' : 'none',
            transition: 'transform 120ms ease',
          },
        }, h(Icon, { name: 'chevron', size: 11 })),
        h('span', null, showInvalidKeys
          ? t('hideInvalidKeys', { count: invalidKeys.length })
          : t('showInvalidKeys', { count: invalidKeys.length })))
        : null
      const keyListRows = h(React.Fragment, null, invalidToggle, keyRows)

      // 添加单条密钥:密钥 + 名称 + “添加密钥”按钮
      // 手机:密钥输入框独占一行,名称与按钮一行——单行三控件在窄屏会被挤到不可用。
      const addKeyButton = h('button', {
        onClick: () => act('addKey', { value: newValue, alias: newAlias })
          .then(ok => { if (ok) { setNewValue(''); setNewAlias('') } }),
        disabled: busy || newValue.trim().length === 0,
        title: t('addKey'),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          flex: 'none',
          padding: narrow ? '8px 12px' : '4px 10px',
          fontSize: 12,
          borderRadius: 6,
          border: 'none',
          background: 'var(--dsw-alias-button-primary-fill)',
          color: 'var(--dsw-alias-label-primary-foreground)',
          cursor: busy || newValue.trim().length === 0 ? 'default' : 'pointer',
          opacity: busy || newValue.trim().length === 0 ? 0.45 : 1,
          whiteSpace: 'nowrap',
        },
      }, h(Icon, { name: 'plus', size: 13 }), t('addKey'))
      const addKeyFields = h(React.Fragment, null,
        h(TextField, {
          value: newValue,
          placeholder: t('keyPlaceholder'),
          onChange: setNewValue,
          type: 'password',
        }),
        h(TextField, {
          value: newAlias,
          placeholder: t('aliasPlaceholder'),
          onChange: setNewAlias,
        }))
      const addKeyBlock = narrow
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          addKeyFields,
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('div', { style: { flex: 1 } }),
            addKeyButton))
        : h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
          addKeyFields,
          addKeyButton)

      // 批量添加:展开文本域,每行一个密钥
      const batchToggle = h('button', {
        onClick: () => setBatchOpen(value => !value),
        title: t('batchAdd'),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '3px 8px',
          fontSize: 12,
          borderRadius: 6,
          border: HAIRLINE_L2,
          background: 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          cursor: 'pointer',
        },
      }, h(Icon, { name: 'plus', size: 12 }), t('batchAdd'))

      const batchSummary = batchResult
        ? h('span', {
          style: { fontSize: 11, color: batchResult.failures.length > 0 ? STATUS_COLOR.warn : STATUS_COLOR.success },
        }, t('batchResult', { added: batchResult.added, failed: batchResult.failures.length }))
        : null

      const batchArea = batchOpen
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('textarea', {
            value: batchText,
            placeholder: t('batchPlaceholder'),
            onChange: event => setBatchText(event.target.value),
            rows: 4,
            style: {
              width: '100%',
              boxSizing: 'border-box',
              padding: '6px 8px',
              fontSize: 12,
              lineHeight: 1.5,
              borderRadius: 6,
              ...FIELD_SKIN,
              outline: 'none',
              resize: 'vertical',
              fontFamily: 'inherit',
            },
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('button', {
              onClick: () => {
                setBatchResult(null)
                // 走 run:与其它变更动作共用 busy 锁,防止飞行期间并发点击(审查 P1-4)。
                void run(async () => {
                  const next = await api('addKeys', { provider, text: batchText })
                  setBatchResult({ added: next.added ?? 0, failures: next.failures ?? [] })
                  if ((next.added ?? 0) > 0) setBatchText('')
                  return next
                })
              },
              disabled: busy || batchText.trim().length === 0,
              title: t('batchImport'),
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '3px 10px',
                fontSize: 12,
                borderRadius: 6,
                border: 'none',
                background: 'var(--dsw-alias-button-primary-fill)',
                color: 'var(--dsw-alias-label-primary-foreground)',
                cursor: 'pointer',
                opacity: batchText.trim().length === 0 ? 0.45 : 1,
              },
            }, t('batchImport')),
            h('div', { style: { flex: 1 } }),
            h(IconButton, {
              icon: 'close',
              title: t('batchClose'),
              onClick: () => { setBatchOpen(false); setBatchText(''); setBatchResult(null) },
            })),
          batchResult && batchResult.failures.length > 0
            ? h('div', {
              style: {
                maxHeight: 110,
                overflowY: 'auto',
                padding: '4px 6px',
                borderRadius: 6,
                background: 'var(--dsw-alias-interactive-bg-active)',
                fontSize: 11,
                opacity: 0.85,
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
              },
            }, batchResult.failures.map(failure => h('div', { key: failure.line },
              t('batchFailedLine', { line: failure.line, reason: failure.reason }))))
            : null)
        : null

      const batchBlock = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          batchToggle,
          h('div', { style: { flex: 1 } }),
          batchSummary),
        batchArea)

      // 可纳管供应商:常驻区
      const availableBlock = state && state.available.length > 0
        ? h('div', {
          style: {
            borderTop: HAIRLINE_L2,
            paddingTop: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          },
        },
        h('div', { style: { opacity: 0.8 } }, `${t('available')}:`),
        state.available.map(entry => {
          const manageButton = h(IconButton, {
            icon: 'manage',
            title: t('manage'),
            disabled: busy,
            onClick: () => run(async () => {
              const next = await api('adoptProvider', { provider: entry.provider })
              setProvider(entry.provider)
              return next
            }),
          })
          const label = h('span', {
            style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' },
          }, entry.displayName)
          const icon = h(Icon, { name: 'key', size: 13 })
          return h('div', {
            key: entry.provider,
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' },
          }, icon, label, manageButton)
        }))
        : null

      // 立即轮换:独立按钮,挂在密钥池 Tab(设置 Tab 只放自动轮换的模式与参数)。
      const rotateNowBlock = current
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h(IconButton, {
            icon: 'refresh',
            title: t('rotateNow'),
            disabled: busy,
            onClick: () => act('rotateNow'),
          }),
          h('span', { style: { opacity: 0.7 } }, t('rotateNow')))
        : null

      // 自动轮换设置(设置 Tab):模式选择 + 参数;行内标注当前选中的供应商。
      // 尚未纳管任何供应商时给出提示,而不是渲染一行空设置。
      const rotationBlock = state !== null && state.providers.length > 0 && current
        ? (() => {
          const rotation = current.rotation ?? { mode: 'off', intervalMs: 1_800_000, requests: 50 }
          const modes = [
            { value: 'off', label: t('rotationOff') },
            { value: 'interval', label: t('rotationInterval') },
            { value: 'calls', label: t('rotationCalls') },
          ]
          // 非受控输入(defaultValue):受控组件不配 onChange 会被 React 锁成只读。
          // key 绑定当前值:轮换配置被其它途径改动时输入框随之刷新。
          const numberInput = (value, onApply) => h('input', {
            key: `${value}`,
            type: 'number',
            min: 1,
            defaultValue: value,
            onBlur: event => {
              const parsed = Number(event.target.value)
              if (Number.isFinite(parsed) && parsed >= 1) onApply(parsed)
            },
            onKeyDown: event => {
              if (event.key === 'Enter') {
                const parsed = Number(event.target.value)
                if (Number.isFinite(parsed) && parsed >= 1) onApply(parsed)
              }
            },
            style: {
              width: 64,
              padding: '3px 6px',
              fontSize: 12,
              borderRadius: 6,
              ...FIELD_SKIN,
              outline: 'none',
            },
          })
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { opacity: 0.7 } }, `${t('rotation')}${t('rotationProviderSuffix', { name: current.displayName ?? current.provider })}:`),
              h(ModePicker, {
                value: rotation.mode,
                options: modes,
                t,
                onChange: value => act('setRotation', { mode: value }),
              }),
              rotation.mode === 'interval'
                ? h(React.Fragment, null,
                  numberInput(Math.round(rotation.intervalMs / 60_000), minutes => {
                    act('setRotation', { intervalMs: minutes * 60_000 })
                  }),
                  h('span', { style: { opacity: 0.6 } }, t('rotationMinutes')))
                : null,
              rotation.mode === 'calls'
                ? h(React.Fragment, null,
                  t('rotationEvery'),
                  numberInput(rotation.requests, count => {
                    act('setRotation', { requests: count })
                  }),
                  h('span', { style: { opacity: 0.6 } }, t('rotationCallsUnit')))
                : null))
        })()
        : state !== null && state.providers.length === 0
          ? h('div', { style: { opacity: 0.7 } }, t('rotationNoProvider'))
          : null

      /* ---------------- 组装面板 ---------------- */

      // 页签行:文字页签,选中态用高亮底色 + 底部主题色描边。
      const tabButton = (name, label) => h('button', {
        onClick: () => setTab(name),
        style: {
          padding: '4px 10px',
          fontSize: 12,
          borderRadius: 6,
          border: 'none',
          // 激活下划线跟宿主 tab 一致用业务蓝(见宿主 .tabActive::after 的用法)。
          // 不用 button-primary-fill:那是主按钮填充色,在亮色下是近黑、暗色下近白,
          // 做下划线既与行内「使用」按钮抢强调,也与上方"当前生效行"的判断相冲突。
          borderBottom: tab === name
            ? '2px solid var(--dsw-alias-state-business-primary)'
            : '2px solid transparent',
          background: tab === name
            ? 'var(--dsw-alias-interactive-bg-active)'
            : 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          cursor: 'pointer',
        },
      }, label)
      const tabBar = h('div', { style: { display: 'flex', gap: 4 } },
        tabButton('pool', t('tabPool')),
        tabButton('settings', t('tabSettings')))

      // 两个 Tab 的内容都常驻挂载,用 display 切换可见性:
      // 条件挂载会让"切走再切回"丢掉设置表单里未保存的输入。
      const children = []
      children.push(headerBlock)
      if (errorBlock) children.push(errorBlock)
      children.push(tabBar)
      // 读屏播报区必须常驻挂载:动态插入的空节点再填字,部分读屏器不会播报。
      children.push(h('span', {
        role: 'status',
        'aria-live': 'polite',
        style: {
          position: 'absolute',
          width: 1,
          height: 1,
          padding: 0,
          margin: -1,
          overflow: 'hidden',
          clip: 'rect(0, 0, 0, 0)',
          whiteSpace: 'nowrap',
          border: 0,
        },
      }, copyFeedback === null
        ? ''
        : (copyFeedback.ok ? t('copySuccess') : t('copyFailed'))))
      if (state === null) {
        children.push(h('div', { style: { opacity: 0.7 } }, t('loading')))
      } else {
        // 密钥池 Tab:供应商下拉、当前生效、密钥列表、添加、批量、可纳管、立即轮换。
        const poolChildren = []
        if (state.providers.length > 0) {
          poolChildren.push(dropdownBlock)
          if (currentBlock) poolChildren.push(currentBlock)
          // 密钥列表:固定高度区域,超出在内部滚动但不显示滚动条;
          // 分页渲染,滚动触底自动追加下一页。
          // 判据用 keyListRows 而不是 keyRows:全部密钥都失效时正常行是空的,
          // 但折叠行仍要显示,否则列表区整块消失、无从展开。
          if (keyListRows) {
            // WebKit 不认 scrollbarWidth,需注入 ::-webkit-scrollbar 规则隐藏滚动条。
            poolChildren.push(h('style', null, '.dkm-key-list::-webkit-scrollbar{display:none}'))
            poolChildren.push(h('div', {
              ref: keyListRef,
              className: 'dkm-key-list',
              onScroll: handleKeyListScroll,
              style: {
                maxHeight: 320,
                overflowY: 'auto',
                // Firefox:隐藏滚动条仍可滚;WebKit 走上方注入的 ::-webkit-scrollbar 规则。
                scrollbarWidth: 'none',
                msOverflowStyle: 'none',
                display: 'flex',
                flexDirection: 'column',
                // 行间距与面板原有 gap 保持一致:行本身不带外边距。
                gap: 8,
              },
            }, keyListRows))
          }
          poolChildren.push(addKeyBlock)
          poolChildren.push(batchBlock)
          if (rotateNowBlock) poolChildren.push(rotateNowBlock)
        }
        if (availableBlock) poolChildren.push(availableBlock)
        children.push(h('div', {
          style: { display: tab === 'pool' ? 'flex' : 'none', flexDirection: 'column', gap: 8 },
        }, poolChildren))

        // 设置 Tab:自动轮换 → 探测与兜底 → WebDAV 备份,展开平铺。
        const settingsChildren = []
        if (rotationBlock) settingsChildren.push(rotationBlock)
        settingsChildren.push(h(ProbeConfigSection))
        // onPoolChanged:恢复整体覆盖密钥池后,让面板重拉状态刷新列表。
        settingsChildren.push(h(BackupSection, { onPoolChanged: () => run(() => api('getState')) }))
        children.push(h('div', {
          style: { display: tab === 'settings' ? 'flex' : 'none', flexDirection: 'column', gap: 8 },
        }, settingsChildren))
      }

      return h(NarrowContext.Provider, { value: narrow }, h('div', {
        style: {
          // 桌面:绝对定位贴按钮右缘,固定 390px。
          // 手机:面板的定位基准是入口按钮的小容器,绝对定位会被它钳宽/算错偏移,
          // 改为 fixed 相对视口:left/right 双向 8px,顶部取按钮底缘实测值。
          ...(narrow
            ? {
              position: 'fixed',
              // 手机:相对可视界面垂直居中,不再贴按钮下方(按钮测量在滚动/
              // 旋转后会漂移);transform 只作用在面板自身,不影响内部弹层。
              top: '50%',
              left: 8,
              right: 8,
              width: 'auto',
              transform: 'translateY(-50%)',
              // 在居中基础上整体下移:顶部多留出空间,不遮住应用的顶部栏
              // (顶部间隙≈15vh,底部仍剩≈5vh 可点外部关闭)。
              marginTop: '5vh',
              // 高度上限 80vh:满屏面板会把视口占满,四周没有可点击的
              // "外部区域",手机上就无法点外部关闭了(与弹层保持同一上限)。
              maxHeight: '80vh',
            }
            : {
              position: 'absolute',
              top: 'calc(100% + 6px)',
              right: 0,
              width: 390,
              maxHeight: 540,
            }),
          overflowY: 'auto',
          // 兜底:overflowY auto 会把横向也变成可滚,一旦子元素超宽就出现
          // 内部横向滚动条、左侧标签被滚出可视区;禁掉横向滚动,超宽裁切。
          overflowX: 'hidden',
          zIndex: 60,
          padding: 12,
          borderRadius: 10,
          border: HAIRLINE_L2,
          ...OPAQUE_SURFACE_STYLE,
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: 'var(--dsw-shadow-lv3)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          fontSize: 12,
        },
        onClick: event => event.stopPropagation(),
      }, children))
    }

    /** 头部工具按钮 + 悬浮框容器。 */
    function PoolButton() {
      const [open, setOpen] = useState(false)
      const containerRef = useRef(null)
      useOutside(open, containerRef, () => {
        // 上有 portal 弹层时把 Esc 让给它:一次只关一层,
        // 否则关掉一个余额明细会把整个面板连页签/滚动位置一起带走。
        if (document.querySelector(`[${POPOVER_ATTR}]`) !== null) return
        setOpen(false)
      })
      return h('div', { ref: containerRef, style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          onClick: () => setOpen(value => !value),
          title: t('buttonLabel'),
          'aria-label': t('buttonLabel'),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 28,
            height: 28,
            borderRadius: 8,
            border: 'none',
            background: 'transparent',
            color: 'var(--dsw-alias-label-primary)',
            cursor: 'pointer',
          },
        },
        h(Icon, { name: 'key', size: 16 })),
        // 错误边界下沉到面板层:面板渲染崩溃只藏面板,入口图标保留——
        // 否则一次崩溃后连面板都打不开,只能刷新整个页面。
        open ? h(SafeSlot, null, h(PoolPanel)) : null,
      )
    }

    /**
     * 设置页供应商卡片内的"已纳入管理"徽标。
     * props.provider.provider 是该卡片的供应商路由键(由宿主派发)。
     */
    function ManagedBadge(props) {
      const providerId = props?.provider?.provider
      const [state, setState] = useState(null)
      useEffect(() => {
        let cancelled = false
        api('getState')
          .then(next => { if (!cancelled) setState(next) })
          .catch(() => { /* 徽标静默 */ })
        return () => { cancelled = true }
      }, [])
      if (providerId === undefined || state === null) return null
      const managed = state.providers?.find(entry => entry.provider === providerId)
      if (managed === undefined) return null
      return h('div', {
        role: 'note',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '2px 8px',
          borderRadius: 999,
          fontSize: 11,
          // 文字用宿主专为「蓝底上的正文」准备的 label-primary-bluish:
          // DSH 默认主题下亮色 #0e3074 于浅蓝底 10.53:1、暗色 #f9fafb 于深蓝底 9.79:1。
          // 各皮肤会把紫/青底换成自己的色,实测 9.62~12.12,均达标。
          // 直接用 state-business-primary 当文字色只有 3.60/4.39,11px 不够。
          border: '1px solid var(--dsw-alias-state-business-primary)',
          color: 'var(--dsw-alias-label-primary-bluish)',
          background: 'var(--dsw-alias-state-business-tertiary)',
        },
        title: t('managedHint'),
      },
      h(Icon, { name: 'key', size: 11 }),
      h('span', null, `${t('managedBadge')} · ${managed.keyCount}`))
    }

    /**
     * 后台探测设置(设置 Tab 内,展开平铺):探测开关 + 单供应商探测间隔(秒)。
     * 挂载即拉取配置并开始状态行轮询——该组件只在设置 Tab 激活时才挂载。
     */
    function ProbeConfigSection() {
      const [values, setValues] = useState(null)
      const [error, setError] = useState('')
      const [saved, setSaved] = useState(false)
      /** probeStatus 动作的回包:正在探测的密钥、下一把待调度密钥与倒计时基准。 */
      const [probeNow, setProbeNow] = useState(null)
      /** 回包到达的本机时刻:与回包里的服务端时刻相减,抵消时钟偏差。 */
      const fetchedAtRef = useRef(0)
      /** 状态轮询请求序号:只接受最后发出的请求回包,避免乱序旧回包覆盖新状态。 */
      const pollSeq = useRef(0)
      /** 每秒自增的时钟:驱动倒计时文案重算,而不依赖轮询节奏。 */
      const [, setTickClock] = useState(0)
      const mounted = useRef(true)
      // 已落盘确认过的值:与它相同的补丁不再下发——
      // 每次 setConfig 都会写 profile patch 并触发 Loader 复核,徒增重载。
      const confirmed = useRef(null)
      // 是否有保存请求在途:在途时不按"值没变"跳过,
      // 否则连点两次开关时第二次会被误判成重复提交而丢掉。
      const saving = useRef(false)
      // 保存请求的序号:回包乱序时只认最后一次请求的结果,
      // 避免旧回包把新值覆盖回去。
      const seq = useRef(0)
      // 卸载守卫:挂载时复位为 true,卸载时置 false(StrictMode 下会重新挂载)。
      useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])
      // 挂载时拉取配置。
      useEffect(() => {
        let cancelled = false
        api('getConfig')
          .then(next => {
            if (cancelled) return
            confirmed.current = {
              quotaProbe: next.quotaProbe === true,
              fairProbeIntervalSec: secOr10(next.fairProbeIntervalSec),
              fallbackOnFailure: next.fallbackOnFailure !== false,
            }
            setValues({
              quotaProbe: next.quotaProbe,
              fairProbeIntervalSec: secOr10(next.fairProbeIntervalSec),
              fallbackOnFailure: next.fallbackOnFailure !== false,
            })
          })
          .catch(cause => { if (!cancelled) setError(cause?.message ?? String(cause)) })
        return () => { cancelled = true }
      }, [])
      // 状态行轮询:探测节奏是秒级,挂载期间每 3 秒拉一次 probeStatus,
      // 卸载即停,不给本地服务增加常驻请求。
      useEffect(() => {
        let cancelled = false
        const tick = () => {
          const ticket = ++pollSeq.current
          api('probeStatus')
            .then(next => {
              if (cancelled || ticket !== pollSeq.current) return
              fetchedAtRef.current = Date.now()
              setProbeNow(next)
            })
            .catch(() => { /* 状态行是辅助信息,拉取失败保持上一次内容 */ })
        }
        tick()
        const pollTimer = setInterval(tick, 3000)
        // 倒计时每秒走一格:重渲染由本定时器驱动,与 3 秒轮询解耦。
        const clockTimer = setInterval(() => setTickClock(value => value + 1), 1000)
        return () => {
          cancelled = true
          clearInterval(pollTimer)
          clearInterval(clockTimer)
        }
      }, [])
      // 缺字段兜底:回包里没有 fairProbeIntervalSec(如后端尚是旧版本、
      // 版本重载的错窗期)时回落默认 10 秒,避免 NaN 让受控输入框渲染成空白。
      const secOr10 = value => {
        const number = Number(value)
        return Number.isFinite(number) && number >= 1 ? number : 10
      }
      const save = async (patch) => {
        // 值没变就不写盘:避免无意义的 profile patch 写入与插件重载。
        if (!saving.current && confirmed.current !== null) {
          const changed = Object.entries(patch).some(([key, value]) => confirmed.current[key] !== value)
          if (!changed) return
        }
        setError('')
        setSaved(false)
        saving.current = true
        const ticket = ++seq.current
        try {
          const next = await api('setConfig', patch)
          if (!mounted.current) return
          // 已有更新的请求在途:这次回包作废,避免用旧值覆盖新值。
          if (ticket !== seq.current) return
          confirmed.current = {
            quotaProbe: next.quotaProbe === true,
            fairProbeIntervalSec: secOr10(next.fairProbeIntervalSec),
            fallbackOnFailure: next.fallbackOnFailure !== false,
          }
          setValues({
            quotaProbe: next.quotaProbe,
            fairProbeIntervalSec: secOr10(next.fairProbeIntervalSec),
            fallbackOnFailure: next.fallbackOnFailure !== false,
          })
          setSaved(true)
        } catch (cause) {
          if (mounted.current) {
            setError(cause?.message ?? String(cause))
            // 保存失败:回滚到最后一次确认过的值,界面不与服务端状态分叉。
            if (ticket === seq.current && confirmed.current !== null) setValues({ ...confirmed.current })
          }
        } finally {
          saving.current = false
        }
      }
      const numberStyle = {
        width: 78,
        padding: '3px 6px',
        fontSize: 12,
        borderRadius: 6,
        ...FIELD_SKIN,
        outline: 'none',
      }
      // 区块标题行:展开平铺,不再折叠,只做静态标题。
      const header = h('div', {
        title: t('probeSettings'),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 12,
          opacity: 0.8,
        },
      },
      h(Icon, { name: 'tune', size: 12 }),
      h('span', null, t('probeSettings')))

      // 数组式构建:避免深层嵌套的括号错位。
      const children = [header]
      {
        if (error) {
          children.push(h('div', { style: { color: STATUS_COLOR.error } }, error))
        }
        if (values === null) {
          // 拉取失败时不再并排显示"加载中…":两者同时出现会让人以为还在等。
          if (error === '') children.push(h('div', { style: { opacity: 0.7 } }, t('loading')))
        } else {
          // 开关:余额探测。先本地翻转再下发,否则受控开关要等回包才动,
          // 连点两次还会因为中间态被 React 复位而"关不掉"。
          children.push(h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: values.quotaProbe === true,
              onChange: event => {
                const checked = event.target.checked
                setValues(prev => ({ ...prev, quotaProbe: checked }))
                // 开关切换后旧状态回包立即作废:关掉时不能继续展示上一轮探测行,
                // 打开时也先等新一次状态回包,避免把旧快照当作当前排程。
                pollSeq.current += 1
                setProbeNow(null)
                save({ quotaProbe: checked })
              },
            }),
            h('span', null, t('configQuotaProbe'))))
          // 开关:调用失败自动换钥。与探测开关独立——探测关了兜底照样该工作。
          children.push(h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: values.fallbackOnFailure === true,
              onChange: event => {
                const checked = event.target.checked
                setValues(prev => ({ ...prev, fallbackOnFailure: checked }))
                save({ fallbackOnFailure: checked })
              },
            }),
            h('span', null, t('configFallback'))))
          // 数字:单个供应商的探测间隔(秒);清空/非法时钳回服务端下限 1 秒。
          children.push(h('label', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { flex: 1 } }, t('configInterval')),
            h('input', {
              type: 'number',
              min: 1,
              max: 3600,
              step: 1,
              value: Math.max(1, Math.round(Number(values.fairProbeIntervalSec) || 10)),
              disabled: values.quotaProbe !== true,
              // 输入过程中钳制在 1–3600,避免非法值发到服务端被拒;
              // 清空时回落 1,失焦时下发。
              onChange: event => setValues(prev => ({
                ...prev,
                fairProbeIntervalSec: Math.min(3600, Math.max(1, Math.round(Number(event.target.value) || 1))),
              })),
              onBlur: () => save({ fairProbeIntervalSec: values.fairProbeIntervalSec }),
              style: numberStyle,
            }),
            h('span', { style: { opacity: 0.6 } }, 's')))
          // 每个供应商独立排程,可能同时有多个在探目标:按供应商各显示一行。
          // 只列出正在探测或已有下一把排程的供应商;倒计时用回包里的服务端时刻
          // 抵消本机时钟偏差,剩余秒数由每秒的自增时钟驱动重算。
          {
            const data = probeNow
            // 开关可能由本页或其它入口切换:有最新状态回包时以服务端开关为准,
            // 本页刚切换、回包尚未到达时先用本地值,避免旧回包覆盖关闭语义。
            const probeEnabled = data !== null ? data?.enabled === true : values?.quotaProbe === true
            const skew = data ? Number(data.now) - fetchedAtRef.current : 0
            const estNow = Date.now() + (Number.isFinite(skew) ? skew : 0)
            // 兼容旧版 Host 未下发 providers 数组的短暂窗口,只展示它的汇总字段。
            const entries = !probeEnabled ? [] : Array.isArray(data?.providers)
              ? data.providers
              : (data?.probing || data?.next
                  ? [{ provider: data.probing?.provider ?? data.next?.provider, probing: data.probing ?? null, next: data.next ?? null, nextAt: data.nextAt }]
                  : [])
            const rows = []
            for (const entry of entries) {
              const probing = entry?.probing ?? null
              const next = entry?.next ?? null
              const nextAt = Number(entry?.nextAt ?? 0)
              const remainSec = nextAt > 0 ? Math.max(0, Math.ceil((nextAt - estNow) / 1000)) : null
              if (probing !== null) {
                rows.push({ provider: entry.provider, active: true, text: `${t('probeNow')}${probing.displayName} / ${probing.alias}` })
              } else if (next !== null && remainSec !== null) {
                rows.push({ provider: entry.provider, active: false, text: `${t('probeNext')}${next.displayName} / ${next.alias} · ${remainSec}${t('probeCountdownUnit')}` })
              }
            }
            if (rows.length > 0) {
              for (const row of rows) {
                children.push(h('div', {
                  key: row.provider,
                  style: { fontSize: 12, opacity: row.active ? 0.9 : 0.55 },
                }, row.text))
              }
            } else {
              const statusText = probeEnabled ? t('probeIdle') : t('probeOff')
              children.push(h('div', { style: { fontSize: 12, opacity: 0.55 } }, statusText))
            }
          }
          if (saved) children.push(h('span', { style: { color: STATUS_COLOR.success } }, t('configSaved')))
        }
      }
      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          borderTop: HAIRLINE_L2,
          paddingTop: 8,
        },
      }, children)
    }

    /**
     * WebDAV 备份面板(设置 Tab 内,展开平铺):配置 + 手动备份 + 云端备份列表与恢复。
     * 挂载即拉取状态与备份列表——该组件只在设置 Tab 激活时才挂载。
     *
     * @param props.onPoolChanged 恢复会整体覆盖本地密钥池,成功后必须通知
     *   父面板重新拉取状态,否则上方展示的还是恢复前的旧数据。
     */
    function BackupSection(props) {
      /** 来自 getConfig 的配置;文本输入的受控值。 */
      const [values, setValues] = useState(null)
      /** 来自 backupStatus 的最近一次备份结果。 */
      const [status, setStatus] = useState(null)
      /** 来自 backupList 的云端备份列表(新到旧)。 */
      const [backups, setBackups] = useState(null)
      const [error, setError] = useState('')
      // 忙碌计数器:并发操作(如恢复进行中又点保存)共用一个布尔会互相
      // 提前解锁,危险操作可能在其完成前重新可点。
      const [busyCount, setBusyCount] = useState(0)
      const busy = busyCount > 0
      const beginTask = () => setBusyCount(count => count + 1)
      const endTask = () => setBusyCount(count => Math.max(0, count - 1))
      const [saved, setSaved] = useState(false)
      /** 恢复成功的独立反馈(与"配置已保存"区分,恢复是覆盖性大事件)。 */
      const [restored, setRestored] = useState(false)
      /** 待确认恢复的备份文件名;null 表示无待确认项。 */
      const [confirmRestore, setConfirmRestore] = useState(null)
      /** 备份文件名 → 恢复按钮的 ref:确认弹层 portal 后的定位锚点。 */
      const restoreAnchorRefs = useRef({})
      /** 服务端已确认的配置值:失焦时值没变就不发请求,避免路过焦点
       *  也把密码/加密密钥原样上报一次。 */
      const confirmed = useRef(null)
      const mounted = useRef(true)
      useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])

      /** 拉取备份状态与云端列表;备份未配置时列表请求会报错,静默保留空列表。 */
      const refresh = useCallback(async () => {
        const next = await api('backupStatus')
        if (!mounted.current) return
        setStatus(next.status ?? null)
        try {
          const list = await api('backupList')
          if (mounted.current) setBackups(Array.isArray(list.backups) ? list.backups : [])
        } catch {
          if (mounted.current) setBackups([])
        }
        return next
      }, [])

      useEffect(() => {
        let cancelled = false
        // 先拉配置并校验宿主版本,再决定要不要请求备份状态/列表:
        // 旧宿主会把这些请求报成"未知动作",不能让它覆盖版本提示。
        ;(async () => {
          try {
            const next = await api('getConfig')
            if (cancelled) return
            // 旧版宿主不认识备份配置字段:明确提示需要重载插件,
            // 而不是渲染一个永远保存失败、重开就"丢配置"的表单。
            if (next.webdavUrl === undefined) {
              setError(t('backupVersionMismatch'))
              return
            }
            const loaded = {
              webdavEnabled: next.webdavEnabled === true,
              webdavUrl: next.webdavUrl ?? '',
              webdavUsername: next.webdavUsername ?? '',
              webdavPassword: next.webdavPassword ?? '',
              webdavDir: next.webdavDir ?? '',
              webdavEncryptKey: next.webdavEncryptKey ?? '',
              webdavDevice: next.webdavDevice ?? '',
              webdavIntervalMin: next.webdavIntervalMin ?? 60,
              webdavKeep: next.webdavKeep ?? 5,
            }
            confirmed.current = { ...loaded }
            setValues(loaded)
            await refresh()
          } catch (cause) {
            if (!cancelled) setError(cause?.message ?? String(cause))
          }
        })()
        return () => { cancelled = true }
      }, [refresh])

      /** 保存一个配置补丁;成功后以服务端确认值为准回填全部字段。 */
      const save = async (patch) => {
        setError('')
        setSaved(false)
        beginTask()
        try {
          const next = await api('setConfig', patch)
          if (!mounted.current) return
          const merged = {
            webdavEnabled: next.webdavEnabled === true,
            webdavUrl: next.webdavUrl ?? '',
            webdavUsername: next.webdavUsername ?? '',
            webdavPassword: next.webdavPassword ?? '',
            webdavDir: next.webdavDir ?? '',
            webdavEncryptKey: next.webdavEncryptKey ?? '',
            webdavDevice: next.webdavDevice ?? '',
            webdavIntervalMin: next.webdavIntervalMin,
            webdavKeep: next.webdavKeep,
          }
          confirmed.current = { ...merged }
          setValues(merged)
          setSaved(true)
        } catch (cause) {
          if (mounted.current) setError(cause?.message ?? String(cause))
        } finally {
          if (mounted.current) endTask()
        }
      }

      /** 手动备份:完成后刷新状态与列表。 */
      const backupNow = async () => {
        setError('')
        beginTask()
        try {
          await api('backupNow')
          await refresh()
        } catch (cause) {
          if (mounted.current) setError(cause?.message ?? String(cause))
        } finally {
          if (mounted.current) endTask()
        }
      }

      /** 恢复指定备份:覆盖本地密钥池,成功后刷新状态并通知父面板重拉池数据。 */
      const restore = async (name) => {
        setConfirmRestore(null)
        setError('')
        setSaved(false)
        beginTask()
        try {
          await api('backupRestore', { file: name })
          // 池数据已被整体覆盖:刷新备份状态与云端列表,并让父面板重拉,
          // 否则上方供应商/密钥列表仍显示恢复前的旧数据(审查 P1-1)。
          await refresh()
          props.onPoolChanged?.()
          if (mounted.current) setRestored(true)
        } catch (cause) {
          if (mounted.current) setError(cause?.message ?? String(cause))
        } finally {
          if (mounted.current) endTask()
        }
      }

      const numberInput = (field, min, max) => h('input', {
        type: 'number',
        min,
        max,
        step: 1,
        value: values[field],
        disabled: busy,
        // 受控组件必须绑 onChange:漏了它输入框打不进任何字符,
        // 失焦时 Number(旧值)||min 会把值钳回下限,表现为"一改就变 5/1"。
        onChange: event => setValues(prev => ({ ...prev, [field]: event.target.value })),
        onBlur: () => {
          const parsed = Math.min(max, Math.max(min, Math.round(Number(values[field]) || min)))
          setValues(prev => ({ ...prev, [field]: parsed }))
          // 值没变(含未编辑过)就不下发:与 textRow 同口径。
          if (confirmed.current?.[field] !== parsed) save({ [field]: parsed })
        },
        style: {
          width: 64,
          padding: '3px 6px',
          fontSize: 12,
          borderRadius: 6,
          ...FIELD_SKIN,
          outline: 'none',
        },
      })

      const textRow = (label, field, options = {}) => h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 8 },
      },
      h('span', { style: { flex: 'none', width: 76, opacity: 0.8 } }, label),
      h(TextField, {
        value: values[field],
        placeholder: options.placeholder,
        type: options.secret ? 'password' : 'text',
        autoComplete: options.secret ? 'off' : undefined,
        disabled: busy,
        onChange: value => setValues(prev => ({ ...prev, [field]: value })),
        // 失焦时只有相对服务端确认值真正变更过才保存:
        // 否则每次路过焦点都会把密码/加密密钥原样上报一次。
        onBlur: () => {
          const current = values[field]
          if (current !== null && current !== undefined && current !== confirmed.current?.[field]) {
            save({ [field]: current })
          }
        },
      }))

      // 最近一次备份的结果行:成功(绿)/失败(红)/从未(灰)。
      const statusLine = status === null || (status.lastRunAt ?? 0) === 0
        ? h('div', { style: { opacity: 0.6 } }, t('backupNever'))
        : status.ok === true
          ? h('div', { style: { color: STATUS_COLOR.success } },
            `${t('backupLastOk')} ${new Date(status.lastRunAt).toLocaleString()}`
            + ((status.deletedFailures?.length ?? 0) > 0 ? ` · ${t('backupCleanupWarn')}` : ''))
          : h('div', { style: { color: STATUS_COLOR.error } },
            `${t('backupLastFail')}: ${status.error ?? t('unknownError')}`)

      // 区块标题行:展开平铺,不再折叠,只做静态标题。
      const header = h('div', {
        title: t('backupSettings'),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 12,
          opacity: 0.8,
        },
      },
      h(Icon, { name: 'manage', size: 12 }),
      h('span', null, t('backupSettings')))

      const children = [header, statusLine]
      {
        if (error) {
          children.push(h('div', { role: 'alert', style: { color: STATUS_COLOR.error } }, `${t('error')}: ${error}`))
        }
        if (restored) {
          children.push(h('div', { role: 'status', style: { color: STATUS_COLOR.success } }, t('backupRestoredOk')))
        }
        if (values === null) {
          if (error === '') children.push(h('div', { style: { opacity: 0.7 } }, t('loading')))
        } else {
          // 开关:定时备份。进行中的操作(尤其恢复)期间禁用,防并发互踩。
          children.push(h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: busy ? 'default' : 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: values.webdavEnabled === true,
              disabled: busy,
              onChange: event => {
                const checked = event.target.checked
                setValues(prev => ({ ...prev, webdavEnabled: checked }))
                save({ webdavEnabled: checked })
              },
            }),
            h('span', null, t('backupEnabled'))))
          children.push(textRow(t('backupUrl'), 'webdavUrl', { placeholder: 'https://dav.example.com/dav/' }))
          children.push(textRow(t('backupUsername'), 'webdavUsername'))
          children.push(textRow(t('backupPassword'), 'webdavPassword', { secret: true }))
          children.push(textRow(t('backupDir'), 'webdavDir'))
          children.push(textRow(t('backupEncryptKey'), 'webdavEncryptKey', { secret: true }))
          children.push(textRow(t('backupDevice'), 'webdavDevice', { placeholder: t('backupDeviceAuto') }))
          children.push(h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { flex: 1, opacity: 0.8 } }, t('backupInterval')),
            numberInput('webdavIntervalMin', 5, 1440),
            h('span', { style: { opacity: 0.6 } }, t('backupMinutes'))))
          children.push(h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { flex: 1, opacity: 0.8 } }, t('backupKeep')),
            numberInput('webdavKeep', 1, 50)))
          children.push(h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('button', {
              onClick: backupNow,
              disabled: busy,
              title: t('backupNowBtn'),
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 10px',
                fontSize: 12,
                borderRadius: 6,
                border: 'none',
                background: 'var(--dsw-alias-button-primary-fill)',
                color: 'var(--dsw-alias-label-primary-foreground)',
                cursor: busy ? 'default' : 'pointer',
                opacity: busy ? 0.45 : 1,
              },
            }, t('backupNowBtn')),
            restored ? null : (saved ? h('span', { style: { color: STATUS_COLOR.success } }, t('configSaved')) : null)))
          // 云端备份列表:每行 = 设备 + 时间 + 恢复按钮。
          children.push(h('div', { style: { borderTop: HAIRLINE_L2, paddingTop: 6 } },
            h('div', { style: { opacity: 0.8, marginBottom: 4 } }, `${t('backupListTitle')}:`),
            backups === null
              ? h('div', { style: { opacity: 0.7 } }, t('loading'))
              : backups.length === 0
                ? h('div', { style: { opacity: 0.6 } }, t('backupListEmpty'))
                : backups.map(entry => {
                  // 先取局部变量再用:两处引用必须指向同一个 ref 对象,
                  // 分开写 ??= 会把"同一键"变成隐式约定,改键表达式就静默错位。
                  const restoreAnchor = restoreAnchorRefs.current[entry.name] ??= React.createRef()
                  return h('div', {
                  key: entry.name,
                  style: {
                    position: 'relative',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '3px 0',
                  },
                },
                h('span', {
                  style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  title: entry.name,
                }, `${entry.device} · ${new Date(entry.time).toLocaleString()}`),
                h('div', { style: { flex: 1 } }),
                confirmRestore === entry.name
                  ? h(ConfirmPopover, {
                    message: t('confirmRestore'),
                    confirmLabel: t('backupRestoreBtn'),
                    danger: true,
                    busy,
                    anchorRef: restoreAnchor,
                    onConfirm: () => restore(entry.name),
                    onCancel: () => setConfirmRestore(null),
                  })
                  : null,
                h(IconButton, {
                  icon: 'use',
                  title: t('backupRestoreBtn'),
                  disabled: busy,
                  buttonRef: restoreAnchor,
                  // 保留 mousedown 冒泡阻断:Popover 已把锚点算作内部,不再需要它防抖,
                  // 但它是触发按钮的既有契约,删除属于无关重构。
                  onMouseDown: event => event.stopPropagation(),
                  onClick: () => setConfirmRestore(confirmRestore === entry.name ? null : entry.name),
                })
                  // 依次收:行 div → map 回调 → map → 备份列表 div → children.push
                  )
                })
                ))
        }
      }
      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          borderTop: HAIRLINE_L2,
          paddingTop: 8,
        },
      }, children)
    }

    /** 设置页 models footer 的入口提示行。 */
    function SettingsHint() {
      return h('div', {
        style: {
          padding: '8px 12px',
          fontSize: 12,
          opacity: 0.75,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        },
      },
      h(Icon, { name: 'key', size: 13 }),
      t('settingsHint'))
    }

    // 中英文字典;apply 时注册到 locale 服务。
    const DICTS = {
      zh: {
        buttonLabel: '密钥池',
        title: '密钥池',
        tabPool: '密钥池',
        tabSettings: '设置',
        refresh: '刷新扫描',
        currentKey: '当前生效',
        unknownKey: '未纳入管理的密钥',
        adopt: '纳入池',
        addKey: '添加密钥',
        keyPlaceholder: '粘贴 API 密钥',
        batchAdd: '批量添加',
        batchPlaceholder: '每行一个密钥;可用「名称|密钥」指定名称',
        batchImport: '导入',
        batchClose: '关闭',
        batchResult: '成功 {added} 把,失败 {failed} 行',
        batchFailedLine: '第 {line} 行:{reason}',
        aliasPlaceholder: '名称',
        activate: '使用',
        copyKey: '复制密钥',
        copySuccess: '已复制',
        copyFailed: '复制失败',
        rename: '改名',
        delete: '删除',
        removeProvider: '取消纳管',
        showInvalidKeys: '显示 {count} 个无效密钥',
        hideInvalidKeys: '收起 {count} 个无效密钥',
        probeWhileLimitedTip: '限流中仍参与探测：开启后该渠道的限流密钥继续被后台探测，充值或冷却结束后自动恢复；关闭则等到冷却到期',
        empty: '还没有纳管的供应商,点击右上角刷新扫描',
        noValue: '未保存密钥值',
        active: '生效中',
        error: '操作失败',
        settingsHint: '点击会话右上角的钥匙按钮管理密钥池',
        loading: '加载中…',
        confirmDelete: '确认删除这把密钥?',
        confirmRemove: '确认取消纳管?池内记录将被移除,当前生效密钥不受影响',
        available: '可纳管的供应商',
        manage: '纳管',
        managedBadge: '已纳入管理',
        managedHint: '密钥由密钥池统一管理,切换请用会话右上角的钥匙按钮',
        quota: '余额',
        quotaUnsupported: '该供应商暂不支持余额探测',
        quotaError: '探测失败',
        quotaLoading: '正在探测余额…',
        quotaBalanceEmpty: '余额不足',
        quotaRemaining: '剩余',
        quotaRefresh: '立即刷新',
        quotaFetchedAt: '探测于',
        probeSettings: '探测与兜底',
        configQuotaProbe: '启用密钥余额探测',
        configFallback: '密钥失效或额度不足时自动切换',
        configInterval: '单供应商探测间隔(秒)',
        probeNow: '正在探测：',
        probeNext: '下一把：',
        probeCountdownUnit: ' 秒后探测',
        probeIdle: '探测空闲(等待下一轮)',
        probeOff: '余额探测已关闭',
        configSaved: '已保存',
        rotation: '自动轮换',
        rotationProviderSuffix: '（当前供应商：{name}）',
        rotationNoProvider: '尚未纳管供应商，先在密钥池 Tab 纳管',
        rotationOff: '关闭',
        rotationInterval: '定时轮换',
        rotationCalls: '按调用次数',
        rotationMinutes: '分钟',
        rotationEvery: '每',
        rotationCallsUnit: '次调用后轮换',
        rotateNow: '立即轮换',
        healthOk: '有效',
        healthLimited: '限流',
        healthInvalid: '无效',
        healthUnknown: '未知',
        cancel: '取消',
        ok: '确定',
        resetSuffix: '后重置',
        unknownError: '未知错误',
        backupSettings: 'WebDAV 备份',
        backupEnabled: '启用定时备份',
        backupUrl: '服务地址',
        backupUsername: '账号',
        backupPassword: '密码',
        backupDir: '远程目录',
        backupEncryptKey: '加密密钥',
        backupDevice: '设备名',
        backupDeviceAuto: '留空则取主机名',
        backupInterval: '备份间隔(分钟)',
        backupKeep: '每设备保留份数',
        backupNowBtn: '立即备份',
        backupLastOk: '上次备份成功',
        backupLastFail: '上次备份失败',
        backupNever: '尚未备份',
        backupListTitle: '云端备份',
        backupListEmpty: '云端还没有备份',
        backupRestoreBtn: '恢复此版本',
        confirmRestore: '恢复将覆盖本地全部密钥池,确认继续?',
        backupCleanupWarn: '部分旧备份清理失败',
        backupVersionMismatch: '插件宿主半区仍是旧版本,请重载/重装插件后再使用备份功能',
        backupRestoredOk: '已恢复,上方密钥池已刷新',
        backupMinutes: '分钟',
      },
      en: {
        buttonLabel: 'Key pool',
        title: 'Key pool',
        tabPool: 'Key pool',
        tabSettings: 'Settings',
        refresh: 'Refresh scan',
        currentKey: 'Active key',
        unknownKey: 'Unmanaged key',
        adopt: 'Add to pool',
        addKey: 'Add key',
        keyPlaceholder: 'Paste an API key',
        batchAdd: 'Batch add',
        batchPlaceholder: 'One key per line; "name|key" sets the alias',
        batchImport: 'Import',
        batchClose: 'Close',
        batchResult: '{added} added, {failed} failed',
        batchFailedLine: 'Line {line}: {reason}',
        aliasPlaceholder: 'Name',
        activate: 'Use',
        copyKey: 'Copy key',
        copySuccess: 'Copied',
        copyFailed: 'Copy failed',
        rename: 'Rename',
        delete: 'Delete',
        removeProvider: 'Unmanage',
        probeWhileLimitedTip: 'Probe while limited: keep probing this channel keys that are rate-limited, so they recover once topped up or cooled down; off means wait for the cooldown to expire',
        showInvalidKeys: 'Show {count} invalid keys',
        hideInvalidKeys: 'Hide {count} invalid keys',
        empty: 'No managed providers yet; click refresh to scan',
        noValue: 'No key saved',
        active: 'Active',
        error: 'Operation failed',
        settingsHint: 'Use the key button at the top-right of a conversation to manage the key pool',
        loading: 'Loading…',
        confirmDelete: 'Delete this key?',
        confirmRemove: 'Unmanage this provider? Pool records are removed; the live key is untouched',
        available: 'Manageable providers',
        manage: 'Manage',
        managedBadge: 'Managed',
        managedHint: 'Keys are managed by the key pool; switch via the key button in a conversation header',
        quota: 'Quota',
        quotaUnsupported: 'Quota probing is not supported for this provider',
        quotaError: 'Probe failed',
        quotaLoading: 'Probing quota…',
        quotaBalanceEmpty: 'Insufficient balance',
        quotaRemaining: 'remaining',
        quotaRefresh: 'Refresh now',
        quotaFetchedAt: 'Probed at',
        probeSettings: 'Probing & fallback',
        configQuotaProbe: 'Enable key quota probing',
        configFallback: 'Auto-switch on invalid key or quota exhaustion',
        configInterval: 'Per-provider probe interval (seconds)',
        probeNow: 'Probing: ',
        probeNext: 'Next: ',
        probeCountdownUnit: 's to probe',
        probeIdle: 'Idle (waiting next round)',
        probeOff: 'Quota probing disabled',
        configSaved: 'Saved',
        rotation: 'Auto-rotate',
        rotationProviderSuffix: ' (provider: {name})',
        rotationNoProvider: 'No managed providers yet; manage one in the Key pool tab',
        rotationOff: 'Off',
        rotationInterval: 'By interval',
        rotationCalls: 'By call count',
        rotationMinutes: 'min',
        rotationEvery: 'Every',
        rotationCallsUnit: 'calls',
        rotateNow: 'Rotate now',
        healthOk: 'OK',
        healthLimited: 'Limited',
        healthInvalid: 'Invalid',
        healthUnknown: 'Unknown',
        cancel: 'Cancel',
        ok: 'OK',
        resetSuffix: 'until reset',
        unknownError: 'Unknown error',
        backupSettings: 'WebDAV backup',
        backupEnabled: 'Enable scheduled backup',
        backupUrl: 'Server URL',
        backupUsername: 'Username',
        backupPassword: 'Password',
        backupDir: 'Remote directory',
        backupEncryptKey: 'Encryption key',
        backupDevice: 'Device name',
        backupDeviceAuto: 'Defaults to hostname',
        backupInterval: 'Backup interval (minutes)',
        backupKeep: 'Versions kept per device',
        backupNowBtn: 'Back up now',
        backupLastOk: 'Last backup succeeded',
        backupLastFail: 'Last backup failed',
        backupNever: 'Never backed up',
        backupListTitle: 'Cloud backups',
        backupListEmpty: 'No cloud backups yet',
        backupRestoreBtn: 'Restore this version',
        confirmRestore: 'Restoring overwrites the local key pool. Continue?',
        backupCleanupWarn: 'Some old backups failed to clean up',
        backupVersionMismatch: 'Plugin host half is outdated; reload or reinstall the plugin to use backup',
        backupRestoredOk: 'Restored; the key pool above has been refreshed',
        backupMinutes: 'min',
      },
    }

    /** 内置中文兜底:locale 不可用或返回键名时用它,保证文案永远是中文。 */
    function fallbackText(key, params) {
      const template = DICTS.zh[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
    }

    /** 翻译函数;locale 服务不可用时退回字典直查(默认中文)。 */
    let t = (key, params) => fallbackText(key, params)

    /**
     * slot 错误边界:内部组件崩溃时只吞掉自己并留日志,
     * 不让单个组件的异常把整个 slot 打白(slot entry crashed)。
     * children 变化时自动复位:否则崩溃一次入口就永久消失(审查 P1-1)。
     */
    class SafeSlot extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        console.error('[dsh-key-managment] slot 子组件崩溃:', error)
      }

      componentDidUpdate(prevProps) {
        if (this.state.failed && prevProps.children !== this.props.children) {
          this.setState({ failed: false })
        }
      }

      render() {
        return this.state.failed ? null : this.props.children
      }
    }

    /** 包一层 SafeSlot 的便捷函数。 */
    function safe(component) {
      return function SafeWrapper(props) {
        return h(SafeSlot, null, h(component, props))
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 构建标记:控制台可确认页面加载的是哪一代客户端代码。
        console.info('[dsh-key-managment] client build 2026-11-27.1 (theme-token-fix + opaque-panel-3x-stack)')

        // 全局错误捕获:任何未捕获异常/拒绝都打上插件标记,便于定位崩溃点。
        ctx.effect(() => {
          const onError = (event) => {
            console.error('[dsh-key-managment] window error:', event.message, `${event.filename}:${event.lineno}:${event.colno}`, event.error)
          }
          const onRejection = (event) => {
            console.error('[dsh-key-managment] unhandled rejection:', event.reason)
          }
          window.addEventListener('error', onError)
          window.addEventListener('unhandledrejection', onRejection)
          return () => {
            window.removeEventListener('error', onError)
            window.removeEventListener('unhandledrejection', onRejection)
          }
        }, 'dsh-key-managment: 全局错误捕获')

        try {
          ctx.locale.register('dsh-key-managment', 'zh', DICTS.zh)
          ctx.locale.register('dsh-key-managment', 'en', DICTS.en)
        } catch {
          // locale 服务缺字典时保持回退。
        }
        try {
          const translate = ctx.locale.bind('dsh-key-managment')
          t = (key, params) => {
            let served
            try {
              served = translate(key, params)
            } catch {
              // locale 服务自身抛错(缺键/未初始化)也不能让整个面板崩。
              return fallbackText(key, params)
            }
            // locale 服务可能缓存了旧版字典:对新增键它会原样返回键名。
            // 结果为空或等于键名时,回退到内置中文,保证永远是中文文案。
            if (served === undefined || served === null || served === key) {
              return fallbackText(key, params)
            }
            return served
          }
        } catch {
          // 保持回退。
        }

        // 会话页右上角工具区:悬浮框入口(仅已创建的会话显示)。
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dsh-key-managment',
          order: 50,
        }, safe(PoolButton)))

        // 输入栏右侧(模型芯片左边):当前会话所选供应商的额度圆环按钮。
        // modelDirectories 走可选注入并挂到句柄;服务缺失时组件自门控隐藏,
        // 晚到/释放时通过句柄通知已挂载组件重渲染。
        ctx.inject(['modelDirectories'], (scope) => {
          const service = scope.modelDirectories
          setModelDirectoryService(service)
          scope.effect(() => () => {
            if (modelDirectory.service === service) setModelDirectoryService(undefined)
          }, 'dsh-key-managment: model directory seam')
        })
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-key-managment-quota',
          order: 10,
          locale: 'dsh-key-managment',
        }, safe(InputQuotaButton)))

        // 设置页供应商卡片:逐命名空间注册"已纳入管理"徽标。
        ctx.slots.inject('settings.models.provider-card', () => {
          const disposers = [
            'llm-pi-ai',
            'llm-deepseek-api-key',
            'llm-deepseek',
            'llm-deepseek-account',
          ].map(ns => ctx.slots.register(
            { name: 'settings.models.provider-card', key: ns },
            safe(ManagedBadge),
          ))
          return () => {
            for (const dispose of disposers) dispose()
          }
        })

        // 设置页 models footer:入口提示。
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'dsh-key-managment-hint',
          order: 90,
        }, safe(SettingsHint)))
      },
    }
  },
})
