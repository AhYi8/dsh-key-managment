/**
 * 验证:弹层必须挂到 body 下,不能被任何容器裁剪。
 *
 * 这条守护的是一个真实缺陷:余额明细弹层用 position:absolute 挂在密钥行内,
 * 而密钥列表容器是 maxHeight:320 + overflowY:auto,外层面板也是 overflowY:auto。
 * overflow 容器必然裁剪其绝对定位后代,zIndex 再高也突破不了,于是弹层下半截
 * 被列表容器切掉,删除确认弹层同理。
 *
 * 结构断言(portal/fixed/测量)之外,核心定位数学用 vm 沙箱把 popoverPlacement
 * 纯函数取出来**直接执行**做行为断言:纯字面量断言拦不住"position 改回
 * absolute""方向恒向下""钳制被删"这类会让功能实际坏掉的回归(变异实测)。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(here, 'client.js')

/**
 * 去掉注释,但用等长空白占位而不是直接删除。
 * 删除会让报号整体前移,报错指向错误位置;等长占位保持行列与原始文件一致。
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(
      /(^|[^:])\/\/[^\n]*/g,
      (match, prefix) => prefix + ' '.repeat(match.length - prefix.length),
    )
}

/**
 * 自检:剥离注释后仍必须是合法 JS。
 * 正则剥离若吞掉了字符串里的内容,括号仍可能配平,只有 V8 解析器能判定。
 */
function assertStrippedSourceIsSane(rawSource) {
  try {
    new vm.Script(stripComments(rawSource), { filename: 'client.stripped.js' })
  } catch (error) {
    assert.fail(`剥离注释后源码无法解析,注释剥离可能吞掉了代码:${error.message}`)
  }
}

async function loadClientSource() {
  const raw = await readFile(CLIENT_PATH, 'utf8')
  assertStrippedSourceIsSane(raw)
  return stripComments(raw)
}

/**
 * 从 `{` 起配平读取一个完整块,返回块的内外边界(含花括号)。
 * 逐字符前进并跳过字符串字面量,避免属性值里的花括号干扰配平。
 */
function readBalancedBlock(source, openIndex) {
  let depth = 0
  let index = openIndex
  while (index < source.length) {
    const char = source[index]
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2
          continue
        }
        if (source[index] === quote) {
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '{') {
      depth += 1
      index += 1
      continue
    }
    if (char === '}') {
      depth -= 1
      index += 1
      if (depth === 0) return { start: openIndex, end: index }
      continue
    }
    index += 1
  }
  return null
}

/**
 * 取出 `function name(` 的完整源码(含 `function name` 前缀)。
 * 保留前缀是为了能在 vm 里直接执行;只取花括号块会语法错误。
 * 用花括号配平而不是固定字符窗口:函数体会随注释增长,定长窗口会越界。
 */
function functionSource(source, name) {
  const marker = `function ${name}(`
  const at = source.indexOf(marker)
  assert.notEqual(at, -1, `client.js 里找不到 ${name}`)
  const braceStart = source.indexOf('{', at)
  assert.notEqual(braceStart, -1, `${name} 缺少函数体`)
  const block = readBalancedBlock(source, braceStart)
  assert.notEqual(block, null, `${name} 的花括号不配平`)
  return source.slice(at, block.end)
}

/** 取出 `const NAME = ...;` 声明(等长占位后仍在同一行,取到行尾即可)。 */
function constDeclaration(source, name) {
  const matched = new RegExp(`const ${name} = [^\\n]+`).exec(source)
  assert.notEqual(matched, null, `client.js 里找不到常量 ${name}`)
  return matched[0]
}

/**
 * 把 popoverPlacement 与它依赖的常量装进 vm 沙箱执行,返回可调用的纯函数。
 * 它只读 window.innerWidth/innerHeight,不碰 DOM,沙箱给两个数即可。
 */
function loadPlacement(source) {
  const consts = ['POPOVER_VIEWPORT_GAP', 'POPOVER_ANCHOR_GAP', 'POPOVER_MIN_SPACE', 'POPOVER_MAX_HEIGHT']
    .map(name => constDeclaration(source, name))
    .join('\n')
  const code = `${consts}\n${functionSource(source, 'popoverPlacement')}\nmodule.exports = popoverPlacement`
  const sandbox = { window: { innerWidth: 1440, innerHeight: 900 }, module: { exports: {} } }
  vm.runInNewContext(code, sandbox)
  assert.equal(typeof sandbox.module.exports, 'function', 'popoverPlacement 必须可直接执行(无 DOM 依赖)')
  return {
    place: sandbox.module.exports,
    resize: (width, height) => { sandbox.window.innerWidth = width; sandbox.window.innerHeight = height },
  }
}

test('popover:弹层必须 portal 到 document.body', async () => {
  const source = await loadClientSource()
  // 宿主 staticModules 已注册 react-dom,官方插件同样在 factory 内直接 require。
  assert.match(
    source,
    /const \{ createPortal \} = require\('react-dom'\)/,
    '必须从 react-dom 取 createPortal:这是弹层跳出容器裁剪的唯一途径',
  )
  const body = functionSource(source, 'Popover')
  // 目标容器必须是 document.body,不能是面板内某个容器(那等于没跳出裁剪)。
  assert.match(
    body,
    /return createPortal\(node, document\.body\)/,
    'Popover 必须以 document.body 为 portal 容器,挂到面板内仍会被 overflow 裁剪',
  )
  // 非浏览器环境(纯 Node 单测)不能抛错,否则测试与 SSR 都会崩;
  // 且判定必须先于 popoverPlacement 调用(后者读 window.innerWidth)。
  assert.match(body, /if \(typeof document === 'undefined'\) return null/)
  assert.ok(
    body.indexOf("typeof document === 'undefined'") < body.indexOf('popoverPlacement('),
    'document 兜底判定必须先于 popoverPlacement 调用',
  )
})

test('popover:弹层不得再使用会被容器裁剪的绝对定位', async () => {
  const source = await loadClientSource()
  const body = functionSource(source, 'Popover')
  // 旧实现是 position:absolute + 锚点 relative 父容器,这正是被裁剪的根因。
  assert.doesNotMatch(
    body,
    /position: 'absolute'/,
    'Popover 不得回退到 absolute:overflow 容器必然裁剪其绝对定位后代',
  )
  // 桌面路径的 fixed 来自 popoverPlacement,centered 分支自带 fixed;
  // 这里的职责断言在下面的行为测试里做真实执行验证,这里只防 Popover 自身回退。
  assert.match(body, /position: 'fixed'/, '窄屏居中分支必须 fixed 定位')
})

test('popover:定位数学在边界情况下不得溢出视口(行为断言)', async () => {
  const source = await loadClientSource()
  const { place, resize } = loadPlacement(source)
  const GAP = 8

  // 锚点已失效:两种"不能用来算坐标"的输入都必须返回 null。
  assert.equal(place(null, 190), null)
  assert.equal(place(undefined, 190), null)

  // 桌面下方空间充裕:向下、fixed、高度取上限、横向贴锚点右缘。
  const down = place({ top: 100, bottom: 126, left: 1300, right: 1326 }, 190)
  assert.equal(down.position, 'fixed', '桌面弹层必须 fixed:absolute 会被回退到容器裁切')
  assert.equal(down.top, 132, '向下弹时顶部 = 锚点底缘 + 间隙')
  assert.equal(down.maxHeight, 320, '空间充裕时高度取上限')
  assert.equal(down.left + down.minWidth, 1326, '默认贴锚点右缘向左展开')

  // 底部行:向上弹,且顶缘不得为负(方向恒向下或钳制被删时此处必挂)。
  const up = place({ top: 820, bottom: 846, left: 1300, right: 1326 }, 190)
  assert.equal(up.top, 820 - 6 - up.maxHeight, '向上弹时顶部贴锚点上缘减间隙')
  assert.ok(up.top >= GAP - 1e-9, `向上弹不得顶出视口,实际 top=${up.top}`)

  // 视口极矮(手机横屏/分屏):弹层必须整体可见,靠内部滚动兜底。
  // maxHeight 被兜底抬高或偏移量未钳回视口时,这里必挂。
  for (const height of [900, 400, 320, 240, 160]) {
    resize(360, height)
    const rect = { top: Math.round(height / 2) - 13, bottom: Math.round(height / 2) + 13, left: 300, right: 326 }
    const placed = place(rect, 230)
    assert.ok(placed.top >= GAP - 1e-9, `视口高 ${height} 时顶部溢出:top=${placed.top}`)
    assert.ok(
      placed.top + placed.maxHeight <= height - GAP + 1e-9,
      `视口高 ${height} 时底部溢出:bottom=${placed.top + placed.maxHeight}`,
    )
    assert.ok(placed.left >= GAP - 1e-9, `视口高 ${height} 时左侧溢出:left=${placed.left}`)
  }

  // 锚点贴着视口顶部且几乎占满视口:向上弹的 rawTop 会算出负值,
  // 钳制被删时弹层顶部越出视口(该场景不触发锚点失效检查,是可达路径)。
  resize(360, 200)
  const edge = place({ top: 5, bottom: 199, left: 300, right: 326 }, 230)
  assert.ok(edge.top >= GAP - 1e-9, `贴顶锚点时顶部溢出:top=${edge.top}`)
  assert.ok(
    edge.top + edge.maxHeight <= 200 - GAP + 1e-9,
    `贴顶锚点时底部溢出:bottom=${edge.top + edge.maxHeight}`,
  )

  // 横向:minWidth 超过视口宽时必须与 maxWidth 一起收,否则 min-width 优先级
  // 更高会把弹层顶回溢出状态(CSS 规范里 min-width 优先于 max-width)。
  resize(800, 900)
  const wide = place({ top: 400, bottom: 426, left: 780, right: 806 }, 960)
  assert.ok(wide.left >= GAP - 1e-9, `横向左侧越界:left=${wide.left}`)
  assert.ok(
    wide.left + wide.minWidth <= 800 - GAP + 1e-9,
    `横向右侧越界:right=${wide.left + wide.minWidth}`,
  )
  assert.ok(wide.maxWidth <= 800, '必须给出 maxWidth 钳制')
})

test('popover:outside-close 必须能把 portal 弹层之外的点判为外部(行为断言)', async () => {
  const source = await loadClientSource()
  const code = `${constDeclaration(source, 'POPOVER_ATTR')}\n${functionSource(source, 'isInsidePopover')}\nmodule.exports = isInsidePopover`
  const sandbox = { module: { exports: {} } }
  vm.runInNewContext(code, sandbox)
  const isInside = sandbox.module.exports
  // closest 命中弹层标记:算内部(点弹层内不关闭)。
  assert.equal(isInside({ closest: () => ({}) }), true, '弹层内元素必须算内部')
  // closest 返回 null:算外部(否则面板永远点不掉)。
  assert.equal(isInside({ closest: () => null }), false, '弹层外元素必须算外部,否则面板永远点不掉')
  // 目标非元素(文本节点/undefined):不抛错且按外部处理。
  assert.equal(isInside(null), false)
  assert.equal(isInside(undefined), false)
  assert.equal(isInside({}), false, '无 closest 方法的目标必须安全返回 false')
})

test('popover:useOutside 支持多 ref 并把 portal 弹层算作内部', async () => {
  const source = await loadClientSource()
  const body = functionSource(source, 'useOutside')
  // 弹层在 body 下,不在锚点子树内:只认锚点会把"点弹层内部"误判成外部。
  assert.match(body, /Array\.isArray\(latestRefs\.current\)/, '必须支持 ref 数组')
  assert.match(
    body,
    /\.some\(item => item\?\.current\?\.contains\(event\.target\) === true\)/,
    '命中任一 ref 都算内部',
  )
  // portal 弹层还要靠属性豁免:面板/下拉这类外层容器拿不到弹层内部的 ref。
  assert.match(body, /isInsidePopover\(event\.target\)/, 'portal 弹层必须整体豁免,否则外层容器会误关')
  // 引用要存进 ref,依赖仍只留 open:否则每次渲染都重绑 document 监听。
  assert.match(body, /\}, \[open\]\)/, 'effect 依赖必须只留 open')
})

test('popover:锚点测量必须实测、跟随滚动并在锚点失效时上报 null', async () => {
  const source = await loadClientSource()
  const body = functionSource(source, 'useAnchorRect')
  // 坐标只能来自锚点实测:portal 后弹层与锚点不再共享坐标系。
  assert.match(body, /getBoundingClientRect\(\)/, '必须实测锚点矩形')
  assert.match(body, /element\.isConnected/, '锚点脱离文档时必须能识别')
  // 滚动来源不止列表一个(面板、页面都会滚),捕获阶段才能全覆盖。
  assert.match(
    body,
    /addEventListener\('scroll', measure, true\)/,
    '必须用捕获阶段监听 scroll,否则列表内滚动时弹层会与锚点脱节',
  )
  assert.match(body, /addEventListener\('resize', measure\)/, '视口变化必须重新测量')
  // 卸载时清理监听,否则面板关闭后仍在跑测量。
  assert.match(body, /removeEventListener\('scroll', measure, true\)/)
  assert.match(body, /removeEventListener\('resize', measure\)/)
  // 锚点整体滚出视口时按"锚点不可用"上报:继续按旧坐标画会留下贴边残影。
  assert.match(
    body,
    /box\.bottom <= 0 \|\| box\.top >= window\.innerHeight/,
    '锚点滚出视口必须判为不可用,否则弹层会跟着跑到视口外',
  )
  // 亚像素浅比较:任意容器滚动都会触发 measure,不做比较会让弹层整棵树重渲。
  assert.match(body, /Math\.abs\(prev\.top - next\.top\)/, '矩形必须浅比较后再提交,避免滚动期间全量重渲染')
})

test('popover:余额弹层必须把锚点 ref 交给 Popover 且不再自行判外部', async () => {
  const source = await loadClientSource()
  const body = functionSource(source, 'QuotaRing')
  // 弹层已 portal 到 body,QuotaRing 自己再挂 outside 监听会把点弹层内部当成外部。
  assert.doesNotMatch(
    body,
    /useOutside\(open, wrapRef/,
    'QuotaRing 不得自行挂 outside 监听:弹层已不在 wrapRef 子树内',
  )
  // 锚点必须传下去,否则 Popover 无从计算坐标。
  assert.match(body, /anchorRef: wrapRef/, 'QuotaRing 必须把 wrapRef 作为 anchorRef 传给 Popover')
})

test('popover:每个 ConfirmPopover 调用点都必须传 anchorRef', async () => {
  const source = await loadClientSource()
  // 逐个检查调用点而不是数总数:数总数对纯重命名误报、对新增调用点漏报;
  // 逐点检查后,将来新增第四个调用点忘传 anchorRef 也会被抓到。
  const callSites = []
  const marker = /h\(ConfirmPopover, \{/g
  let matched
  while ((matched = marker.exec(source)) !== null) {
    // 从调用点起点取到下一个 `})` 收尾:属性表规模有限,这里不需要完整配平。
    const end = source.indexOf('})', matched.index)
    callSites.push(source.slice(matched.index, end === -1 ? undefined : end))
  }
  assert.ok(
    callSites.length >= 3,
    `ConfirmPopover 调用点少于预期(删除密钥/取消纳管/恢复备份):${callSites.length}`,
  )
  for (const [index, call] of callSites.entries()) {
    assert.match(
      call,
      /anchorRef: /,
      `第 ${index + 1} 个 ConfirmPopover 调用点缺少 anchorRef:${call.slice(0, 80)}`,
    )
  }
})

test('popover:窄屏居中分支不被自愈逻辑误关', async () => {
  const source = await loadClientSource()
  const body = functionSource(source, 'Popover')
  // centered 分支不依赖锚点坐标,锚点量不到也照常显示;
  // 自愈关闭必须带 !centered 守卫,否则窄屏下弹层会被自己关掉。
  assert.match(
    body,
    /if \(rect === null && !centered\) props\.onClose\(\)/,
    '自愈关闭必须排除 centered 分支:它不依赖锚点坐标',
  )
})

test('popover:弹层方向不再用行序号近似', async () => {
  const source = await loadClientSource()
  // 弹层挂到 body 后与行序号无关:滚动后同一行可能出现在视口任意位置,
  // 用"是否过半"判定会让方向与实际可用空间脱节。
  assert.doesNotMatch(
    source,
    /const flip = keyIndex >= Math\.ceil\(listedKeys\.length \/ 2\)/,
    '不得回退到按行序号决定弹出方向',
  )
})
