/**
 * 验证密钥复制能力:后台原文保真与界面剪贴板降级。
 *
 * 剪贴板辅助函数不放进组件,直接用 vm 提取执行;这样可以验证
 * Clipboard API 被拒绝时的旧式降级、临时节点清理与返回值,不依赖浏览器。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(here, 'client.js')

/** 去注释但保留等长空白,避免注释里的引号或花括号干扰函数提取。 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(
      /(^|[^:])\/\/[^\n]*/g,
      (match, prefix) => prefix + ' '.repeat(match.length - prefix.length),
    )
}

/** 从函数起始位置配平读取完整函数体,跳过字符串中的花括号。 */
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

function functionSource(source, name) {
  const start = [`async function ${name}(`, `function ${name}(`]
    .map(marker => source.indexOf(marker))
    .find(index => index >= 0)
  assert.notEqual(start, undefined, `client.js 里找不到 ${name}`)
  const braceStart = source.indexOf('{', start)
  const block = readBalancedBlock(source, braceStart)
  assert.notEqual(block, null, `${name} 的花括号不配平`)
  return source.slice(start, block.end)
}

async function loadCopyFunctions() {
  const raw = await readFile(CLIENT_PATH, 'utf8')
  const source = stripComments(raw)
  new vm.Script(source, { filename: 'client.js' })
  const names = ['copyTextToClipboard', 'writeTextPromiseToClipboard', 'copyFetchedTextToClipboard']
  const code = `${names.map(name => functionSource(source, name)).join('\n')}
module.exports = { ${names.join(', ')} }`
  return (sandbox) => {
    sandbox.module = { exports: {} }
    vm.runInNewContext(code, sandbox)
    return sandbox.module.exports
  }
}

async function loadClipboardHelper() {
  const load = await loadCopyFunctions()
  return sandbox => load(sandbox).copyTextToClipboard
}

function fakeDocument(options = {}) {
  const calls = {
    append: 0,
    exec: 0,
    focus: 0,
    select: 0,
    remove: 0,
    restoreFocus: 0,
  }
  const textarea = {
    value: '',
    style: {},
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value },
    focus() { calls.focus += 1 },
    select() {
      calls.select += 1
      calls.selectedText = this.value
    },
    remove() { calls.remove += 1 },
  }
  const activeElement = {
    isConnected: true,
    focus() {
      calls.restoreFocus += 1
      if (options.restoreFocusThrows) throw new Error('restore focus failed')
    },
  }
  const document = {
    activeElement,
    body: {
      appendChild(node) {
        assert.equal(node, textarea)
        calls.append += 1
        if (options.appendThrows) throw new Error('append failed')
      },
    },
    createElement(tag) {
      assert.equal(tag, 'textarea')
      return textarea
    },
    execCommand(command) {
      assert.equal(command, 'copy')
      calls.exec += 1
      if (options.execThrows) throw new Error('execCommand failed')
      return options.execResult !== false
    },
  }
  if (options.execMissing) delete document.execCommand
  return { document, calls, textarea }
}

test('copy:Clipboard API 成功时原样写入且不走旧式降级', async () => {
  const load = await loadClipboardHelper()
  const written = []
  const { document, calls } = fakeDocument()
  const copy = load({
    navigator: { clipboard: { async writeText(text) { written.push(text) } } },
    document,
  })

  assert.equal(await copy('  sk-copy-exact  '), true)
  assert.deepEqual(written, ['  sk-copy-exact  '])
  assert.equal(calls.append, 0)
  assert.equal(calls.exec, 0)
})

test('copy:Clipboard API 被拒绝时降级一次并清理临时节点', async () => {
  const load = await loadClipboardHelper()
  const attempted = []
  const { document, calls, textarea } = fakeDocument({ execResult: true })
  const copy = load({
    navigator: {
      clipboard: {
        async writeText(text) {
          attempted.push(text)
          throw new Error('permission denied')
        },
      },
    },
    document,
  })

  assert.equal(await copy('sk-fallback-exact'), true)
  assert.deepEqual(attempted, ['sk-fallback-exact'])
  assert.equal(calls.append, 1)
  assert.equal(calls.exec, 1)
  assert.equal(calls.focus, 1)
  assert.equal(calls.select, 1)
  assert.equal(calls.selectedText, 'sk-fallback-exact')
  assert.equal(textarea.attrs.readonly, '')
  assert.equal(textarea.attrs.spellcheck, 'false')
  assert.equal(textarea.attrs.autocomplete, 'off')
  assert.equal(textarea.attrs.autocapitalize, 'off')
  assert.equal(textarea.tabIndex, -1)
  assert.equal(textarea.value, '')
  assert.equal(calls.remove, 1)
  assert.equal(calls.restoreFocus, 1)
})

test('copy:两种写入方式都失败时返回失败且仍清理临时节点', async () => {
  const load = await loadClipboardHelper()
  const { document, calls, textarea } = fakeDocument({ execResult: false })
  const copy = load({
    navigator: { clipboard: { async writeText() { throw new Error('denied') } } },
    document,
  })

  assert.equal(await copy('sk-fallback-failed'), false)
  assert.equal(calls.exec, 1)
  assert.equal(calls.remove, 1)
  assert.equal(calls.restoreFocus, 1)
  assert.equal(textarea.value, '')
})

test('copy:旧式复制抛错与完全没有剪贴板能力时返回失败', async () => {
  const load = await loadClipboardHelper()
  const throwing = load({ document: fakeDocument({ execThrows: true }).document })
  assert.equal(await throwing('sk-exec-throws'), false)

  const unavailable = load({})
  assert.equal(await unavailable('sk-unavailable'), false)
})

test('copy:没有 Clipboard API 时仍可走旧式复制,复制接口缺失时直接失败', async () => {
  const load = await loadClipboardHelper()
  for (const navigatorValue of [undefined, { clipboard: null }]) {
    const { document, calls } = fakeDocument({ execResult: true })
    const copy = load(navigatorValue === undefined ? { document } : { navigator: navigatorValue, document })
    assert.equal(await copy('sk-legacy-only'), true)
    assert.equal(calls.exec, 1)
    assert.equal(calls.remove, 1)
  }
  const { document, calls } = fakeDocument({ execMissing: true })
  const copy = load({ document })
  assert.equal(await copy('sk-no-exec'), false)
  assert.equal(calls.append, 0)
})

test('copy:临时节点挂载或焦点恢复抛错时仍完成清理并返回正确结果', async () => {
  const load = await loadClipboardHelper()
  const appendFailure = fakeDocument({ appendThrows: true })
  const copyFailed = load({ document: appendFailure.document })
  assert.equal(await copyFailed('sk-append-failed'), false)
  assert.equal(appendFailure.calls.remove, 1)
  assert.equal(appendFailure.textarea.value, '')

  const focusFailure = fakeDocument({ execResult: true, restoreFocusThrows: true })
  const copySucceeded = load({ document: focusFailure.document })
  assert.equal(await copySucceeded('sk-focus-failed'), true)
  assert.equal(focusFailure.calls.remove, 1)
  assert.equal(focusFailure.textarea.value, '')
})

test('copy:支持 Promise 的 ClipboardItem 在点击同步栈内启动写入', async () => {
  const load = await loadCopyFunctions()
  let resolveValue
  let writeCalls = 0
  let written = ''
  const pending = new Promise(resolve => { resolveValue = resolve })
  class FakeClipboardItem {
    constructor(items) { this.items = items }
  }
  const { document } = fakeDocument()
  const functions = load({
    Blob,
    ClipboardItem: FakeClipboardItem,
    document,
    navigator: {
      clipboard: {
        write(items) {
          writeCalls += 1
          return Promise.all(items.map(async item => {
            written = await (await item.items['text/plain']).text()
          }))
        },
      },
    },
  })

  const result = functions.copyFetchedTextToClipboard(() => pending)
  assert.equal(writeCalls, 1, '写剪贴板必须在点击的同步调用栈内启动')
  resolveValue('sk-gesture')
  assert.equal(await result, true)
  assert.equal(written, 'sk-gesture')
})

test('copy:手势写入失败后复用同一取值降级,不重复请求', async () => {
  const load = await loadCopyFunctions()
  let fetches = 0
  let writeCalls = 0
  let writeTextCalls = 0
  class FakeClipboardItem {
    constructor(items) { this.items = items }
  }
  const { document } = fakeDocument()
  const functions = load({
    Blob,
    ClipboardItem: FakeClipboardItem,
    document,
    navigator: {
      clipboard: {
        async write() {
          writeCalls += 1
          throw new Error('gesture write denied')
        },
        async writeText(value) {
          writeTextCalls += 1
          assert.equal(value, 'sk-reuse')
        },
      },
    },
  })

  const result = await functions.copyFetchedTextToClipboard(() => {
    fetches += 1
    return Promise.resolve('sk-reuse')
  })
  assert.equal(result, true)
  assert.equal(fetches, 1)
  assert.equal(writeCalls, 1)
  assert.equal(writeTextCalls, 1)
})

test('copy:取值函数同步抛错或异步拒绝时返回失败', async () => {
  const load = await loadCopyFunctions()
  const functions = load(fakeDocument())
  assert.equal(await functions.copyFetchedTextToClipboard(() => { throw new Error('sync') }), false)
  assert.equal(await functions.copyFetchedTextToClipboard(() => Promise.reject(new Error('async'))), false)
})

test('copy:复制按钮紧邻改名左侧并具备完整的成功/失败接线', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  assert.match(source, /copy:\s*'M9 9h10v10H9z/)
  assert.match(source, /\}, ring, useButton, copyButton, renameButton, copyFailure, deleteConfirm, deleteButton\)/)
  assert.match(source, /disabled: busy \|\| key\.valueMissing \|\| \(copyingKey !== null && copyingKey !== key\.id\)/)
  assert.match(source, /ariaLabel: t\('copyKey'\)/)
  assert.match(source, /buttonRef: copyAnchor/)
  assert.match(source, /anchorRef: copyAnchor/)
  assert.match(source, /'aria-live': 'polite'/)
  assert.match(source, /onClick: \(\) => copyKeyValue\(key\)/)
  assert.match(source, /api\('copyKey', \{ provider, keyId: key\.id \}\)/)
  assert.match(source, /feedback\.ok \? 1500 : 2000/)
  assert.match(source, /copyKey: '复制密钥',\s*copySuccess: '已复制',\s*copyFailed: '复制失败'/)
})
