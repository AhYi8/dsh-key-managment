/**
 * index.js 编排层的单测(node --test)。
 *
 * 为什么需要它:core.js 是纯逻辑,测起来轻松;但真正会出 bug 的地方
 * 在编排层——"定时同步整体替换 state.providers"让跨 await 持有的
 * record/key 引用变成孤儿,写在上面的字段随落盘丢失。本文件用一套
 * mock 宿主(ctx)把插件跑起来,验证写回落在活对象上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, API_PATH } from './index.js'

/**
 * 插件的状态文件路径取自 DSH_PROFILE_DIR / DSH_HOME,默认会落到真实
 * profile 目录——测试若直接跑,会用 mock 的凭据把真实状态文件冲掉
 * (曾把 62 把密钥的 health 全写成 invalid)。因此每个用例先切到临时目录。
 *
 * 临时目录由用例自己创建,只含测试产物,结束后按回收站语义清理。
 */
async function withTempProfile(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-key-test-'))
  const previous = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = dir
  const disposers = []
  try {
    return await fn(dir, disposers)
  } finally {
    // 插件注册了定时器与监听器:不清理的话进程不会退出,
    // 定时器还会往临时目录里写文件,导致目录删不掉。
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 尽力清理 */ }
    }
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
    // 定时器可能刚写完文件,重试几次再放弃。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    }
  }
}

/**
 * 造一套最小可用的宿主 ctx。
 * 插件用到:credentials / llm / webServer / settings / effect / inject / on。
 */
function mockCtx(disposers) {
  const credentials = new Map()
  const warnings = []
  /** llm/stream 的处理器:测试里手动触发瀑布的第二段。 */
  const handlers = new Map()
  const ctx = {
    credentials: {
      async resolve(ref) {
        return credentials.has(ref) ? { value: credentials.get(ref), source: 'file' } : undefined
      },
      async set(ref, value) { credentials.set(ref, value) },
      async unset(ref) { credentials.delete(ref) },
    },
    llm: {
      async listConfigurableProviders() { return [] },
    },
    webServer: { register() { /* 宿主 API 路由 */ } },
    settings: { describe() { return [] } },
    configEditor: undefined,
    /** effect:执行回调并登记清理函数(插件用它注册定时器与监听器)。 */
    effect(fn) {
      const dispose = fn()
      disposers.push(() => { if (typeof dispose === 'function') dispose() })
      return () => { if (typeof dispose === 'function') dispose() }
    },
    /**
     * inject:复刻 Cordis 的真实语义——只有请求的每个服务都存在时才回调,
     * 否则返回空清理函数。若无视 names 一律回调,就测不出"少注入一个服务
     * 会让路由挂不出去"这类事故。
     */
    inject(names, callback) {
      const scope = {
        settings: ctx.settings,
        configEditor: undefined,
        webServer: ctx.webServer,
        effect: ctx.effect,
      }
      const missing = names.filter(name => scope[name] === undefined)
      if (missing.length > 0) return () => {}
      return callback(scope)
    },
    /** on:捕获 llm/stream 处理器,供兜底用例手动驱动瀑布。 */
    on(event, handler) {
      handlers.set(event, handler)
      return () => { handlers.delete(event) }
    },
    /** 宿主内置日志器:插件必须走 ctx.logger,不能直接取 ctx.warn。 */
    logger: {
      warn(message) { warnings.push(message) },
    },
  }
  // 复刻宿主真实行为:读取未声明的 ctx 属性会直接抛错。
  // 保留这个陷阱,防止再写出 ctx.warn?.(...) 这类"可选链挡不住 getter"的代码。
  Object.defineProperty(ctx, 'warn', {
    get() { throw new Error('cannot get property "warn" without inject') },
  })
  return { ctx, credentials, warnings, handlers }
}

/**
 * 启动插件并返回一个可直接调用的 API 函数。
 * 插件把 HTTP 路由注册在 ctx.webServer.register 上,这里捕获其 handler,
 * 再用模拟的 req/res 把 JSON 动作喂进去。
 */
function apiOf(ctx, disposers, config = {}) {
  let route
  const original = ctx.webServer.register
  // 捕获整条路由声明,而不只是 handler:auth 契约本身也要能被断言。
  ctx.webServer.register = (entry) => { route = entry }
  // quotaProbe:false —— 后台公平调度不探测,免得测试真的去请求厂商接口。
  // 测试跑在 node --test --test-force-exit 下:探测循环的清理函数会取消
  // 挂起的定时器,这里关掉探测只是避免假凭据打出真实网络请求。
  apply(ctx, { quotaProbe: false, fairProbeIntervalSec: 3600, ...config })
  ctx.webServer.register = original
  const handler = route.handler

  /**
   * 原样返回状态码与载荷,供路由相关用例断言。
   *
   * req/res 的 mock 补齐了实现用到的全部成员:pause/destroy(请求体超限时
   * 调用)、res.end 的第二参回调(413 分支靠它保证客户端收到响应)。
   * 缺任一个都会让实现抛错,测出来的就不是真实行为。
   *
   * 第三个参数复刻宿主的调用约定:通过 auth: 'required' 认证的路由,由
   * WebServer 把选中的 Peer 传进 handler。想模拟"没有 Peer"的兜底分支,
   * 显式传 `peer: undefined`——所以判断用 'peer' in init,而不是值是否为空。
   */
  const callRaw = async (body, init = {}) => {
    let payload
    let status
    let headers
    await handler({
      method: init.method ?? 'POST',
      on(event, cb) {
        if (event === 'data') cb(Buffer.from(init.rawBody ?? JSON.stringify(body)))
        if (event === 'end') cb()
      },
      headers: init.headers ?? {},
      pause() { /* 超限后暂停读取 */ },
      destroy() { /* 响应写完再断开连接 */ },
    }, {
      writeHead(code, responseHeaders) { status = code; headers = responseHeaders },
      end(data, cb) {
        if (data !== undefined) payload = JSON.parse(data)
        if (typeof cb === 'function') cb()
      },
    }, 'peer' in init ? init.peer : { id: 'test-peer' })
    return { status, payload, headers }
  }

  /** 绝大多数用例只关心 JSON 结果,这里只要载荷。 */
  const call = async body => (await callRaw(body)).payload
  call.raw = callRaw
  call.route = route
  return call
}

/** 让目录里有一个可纳管的供应商(带 API Key 类型凭据)。 */
function withAdoptableProvider(ctx, credentials) {
  credentials.set('MINIMAX_CN_API_KEY', 'sk-original')
  ctx.llm.listConfigurableProviders = async () => [{
    provider: 'minimax-cn',
    displayName: 'MiniMax CN',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'minimax-cn'],
  }]
  ctx.settings.describe = () => [{
    ns: 'llm-pi-ai',
    value: { providers: { 'minimax-cn': { apiKeyEnv: 'MINIMAX_CN_API_KEY' } } },
  }]
}

test('index.js:纳管后可添加密钥,切换后原引用值随之替换', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    const adopted = await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    assert.equal(adopted.ok, true)
    assert.equal(adopted.providers.length, 1)
    assert.equal(adopted.providers[0].keyCount, 1)

    const added = await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-second' })
    assert.equal(added.ok, true)
    assert.equal(added.providers[0].keyCount, 2)

    // 切到第二把:原引用值应被字面替换成新密钥。
    const second = added.providers[0].keys.find(k => k.alias === 'Key_2')
    const switched = await api({ action: 'activateKey', provider: 'minimax-cn', keyId: second.id })
    assert.equal(switched.ok, true)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    assert.equal(switched.providers[0].activeKeyId, second.id)
  })
})

test('index.js:probeStatus 返回空闲与队列剩余数(探测关闭时无在探目标)', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    // apiOf 默认 quotaProbe:false:后台调度不跑,probeStatus 必然是空闲。
    const api = apiOf(ctx, disposers)
    await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-second' })

    const status = await api({ action: 'probeStatus' })
    assert.equal(status.ok, true)
    assert.equal(status.probing, null)
    // 探测关闭时队列仍随状态保留:池内两把 → 剩余 2。
    assert.equal(status.queued, 2)
    // 探测关闭:下一把未排程(空),倒计时基准为 0;now 供客户端抵消时钟偏差。
    assert.equal(status.next, null)
    assert.equal(status.nextAt, 0)
    assert.equal(status.enabled, false)
    assert.equal(typeof status.now, 'number')
  })
})

test('index.js:重启后从持久化的探测队列继续,不回到供应商密钥顺序', async () => {
  await withTempProfile(async (dir, disposers) => {
    // 虚构一个没有余额适配器的供应商:探测立即返回 unsupported,不会发起网络请求。
    const provider = 'test-unsupported-probe'
    const originalRef = 'TEST_UNSUPPORTED_PROBE_API_KEY'
    const configureProvider = (ctx, credentials) => {
      credentials.set(originalRef, 'sk-original')
      ctx.llm.listConfigurableProviders = async () => [{
        provider,
        displayName: '测试供应商',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', provider],
      }]
      ctx.settings.describe = () => [{
        ns: 'llm-pi-ai',
        value: { providers: { [provider]: { apiKeyEnv: originalRef } } },
      }]
    }
    const statePath = join(dir, 'key-managment-state.json')
    const readQueue = async () => JSON.parse(await readFile(statePath, 'utf8')).probeQueue
    const waitForQueue = async (expected) => {
      const wanted = JSON.stringify(expected)
      const deadline = Date.now() + 5_000
      let actual
      while (Date.now() < deadline) {
        try {
          actual = await readQueue()
          if (JSON.stringify(actual) === wanted) return
        } catch {
          // 状态文件原子改名期间可能短暂读不到,继续重试。
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.fail(`探测队列未按预期前进:${JSON.stringify(actual)}`)
    }
    const stopAll = () => {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    }

    // 第一个实例只负责建池:新密钥依次插到队首,得到的持久化顺序与供应商存储顺序不同。
    const first = mockCtx(disposers)
    configureProvider(first.ctx, first.credentials)
    const firstApi = apiOf(first.ctx, disposers)
    await firstApi({ action: 'adoptProvider', provider })
    await firstApi({ action: 'addKey', provider, value: 'sk-second' })
    await firstApi({ action: 'addKey', provider, value: 'sk-third' })
    const initial = await readQueue()
    assert.equal(initial.length, 3)
    assert.notDeepEqual(initial, [
      { provider, keyId: initial[2].keyId },
      { provider, keyId: initial[1].keyId },
      { provider, keyId: initial[0].keyId },
    ])
    const savedCredentials = new Map(first.credentials)
    stopAll()

    const startProbing = () => {
      const instance = mockCtx(disposers)
      for (const [ref, value] of savedCredentials) instance.credentials.set(ref, value)
      configureProvider(instance.ctx, instance.credentials)
      apiOf(instance.ctx, disposers, { quotaProbe: true, fairProbeIntervalSec: 3600 })
    }

    // 第二次启动:应从 initial[0] 继续,探完回队尾,而不是按状态文件顺序从 initial[2] 重来。
    startProbing()
    await waitForQueue([initial[1], initial[2], initial[0]])
    stopAll()

    // 再重启一次:上次的队首已经前进到 initial[1],这次应探它并继续后移。
    startProbing()
    await waitForQueue([initial[2], initial[0], initial[1]])
  })
})

test('index.js:写盘等待期间卸载不会重新挂起探测等待定时器', { skip: process.platform !== 'win32' }, async () => {
  await withTempProfile(async (dir, disposers) => {
    const statePath = join(dir, 'key-managment-state.json')
    const pendingTimers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length
    const baselineTimers = pendingTimers()
    await writeFile(statePath, JSON.stringify({
      version: 1,
      providers: {
        'minimax-cn': {
          provider: 'minimax-cn',
          displayName: 'MiniMax CN',
          settingsNs: 'llm-pi-ai',
          keyRef: 'MINIMAX_CN_API_KEY',
          activeKeyId: 'k1',
          keys: [{
            id: 'k1',
            alias: 'Key_1',
            ref: 'KEYMGR_TEST_POOL',
            createdAt: 1,
            lastUsedAt: 0,
            health: 'unknown',
            cooldownUntil: 0,
            cooldownLevel: 0,
            cooldownReason: '',
          }],
        },
      },
      probeQueue: [{ provider: 'minimax-cn', keyId: 'k1' }],
    }), 'utf8')

    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    credentials.set('KEYMGR_TEST_POOL', 'sk-pool')

    // 卡住一次余额请求:先确认探测已在途,再把状态文件位置换成目录。
    // Windows 上 rename 文件到已存在目录会以 EPERM 等瞬时错误失败并重试,
    // 从而稳定地把卸载时机落在状态写盘的 await 里。
    let releaseFetch
    let markFetchStarted
    const fetchStarted = new Promise(resolve => { markFetchStarted = resolve })
    const realFetch = globalThis.fetch
    globalThis.fetch = () => {
      markFetchStarted()
      return new Promise(resolve => {
        releaseFetch = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({
            base_resp: { status_code: 0 },
            model_remains: [{ model_name: 'general', current_interval_remaining_percent: 50 }],
          }),
        })
      })
    }
    try {
      apiOf(ctx, disposers, { quotaProbe: true, fairProbeIntervalSec: 3600 })
      await fetchStarted
      await rename(statePath, `${statePath}.bak`)
      await mkdir(statePath)
      releaseFetch()

      const deadline = Date.now() + 5_000
      let writeInProgress = false
      while (Date.now() < deadline) {
        const entries = await readdir(dir)
        if (entries.some(name => name.startsWith('key-managment-state.json.') && name.endsWith('.tmp'))) {
          writeInProgress = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(writeInProgress, true, '探测结束后应进入状态写盘重试')

      // 写盘重试还在等待时卸载插件;清理函数此时尚未看到新的探测定时器。
      for (const dispose of disposers.splice(0).reverse()) dispose()
      // 等重试全部失败、循环回到写盘之后的位置,若无停止复查会再挂一枚 3600 秒定时器。
      await new Promise(resolve => setTimeout(resolve, 1_000))
      assert.ok(pendingTimers() <= baselineTimers, `卸载后不应残留新的等待定时器:基线 ${baselineTimers} 个,当前 ${pendingTimers()} 个`)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('index.js:setProbeWhileLimited 写入视图并落盘,类型校验失败不改状态', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)
    await api({ action: 'adoptProvider', provider: 'minimax-cn' })

    // 缺省值来自适配器推导:minimax 是套餐型,默认关闭。
    const before = await api({ action: 'getState' })
    assert.equal(before.providers[0].probeWhileLimited, false)
    assert.equal(before.providers[0].quotaSupported, true)

    const on = await api({ action: 'setProbeWhileLimited', provider: 'minimax-cn', probeWhileLimited: true })
    assert.equal(on.ok, true)
    assert.equal(on.providers[0].probeWhileLimited, true)
    // 落盘后再读一次:不能只在内存里生效。
    const reread = await api({ action: 'getState' })
    assert.equal(reread.providers[0].probeWhileLimited, true)

    // 类型校验分支:必须是布尔值;被拒后设置保持原值。
    const rejected = await api({ action: 'setProbeWhileLimited', provider: 'minimax-cn', probeWhileLimited: 'yes' })
    assert.notEqual(rejected.ok, true)
    assert.match(String(rejected.error), /probeWhileLimited 必须是布尔值/)
    const after = await api({ action: 'getState' })
    assert.equal(after.providers[0].probeWhileLimited, true)
  })
})

test('index.js:手动使用后游标同步,轮换从生效密钥的下一把开始', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    // 桩掉 fetch:未知健康状态的候选会触发一次余额探测,不能真连 MiniMax;
    // 固定回一个可解析的余额响应,探测结论为 ok,候选保持可选。
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        base_resp: { status_code: 0 },
        model_remains: [{ model_name: 'general', current_interval_remaining_percent: 50 }],
      }),
    })
    try {
      await api({ action: 'adoptProvider', provider: 'minimax-cn' })
      await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-second' })
      const added = await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-third' })
      const keys = added.providers[0].keys
      assert.equal(keys.length, 3)

      // 手动使用 Key_3(池尾):游标必须跟上生效密钥。
      const third = keys.find(k => k.alias === 'Key_3')
      const switched = await api({ action: 'activateKey', provider: 'minimax-cn', keyId: third.id })
      assert.equal(switched.ok, true)
      assert.equal(switched.providers[0].activeKeyId, third.id)

      // 立即轮换:应从 Key_3 的下一把(Key_1)开始,而不是从旧游标(Key_2 之后)开始。
      const rotated = await api({ action: 'rotateNow', provider: 'minimax-cn' })
      assert.equal(rotated.ok, true)
      assert.equal(rotated.providers[0].activeKeyId, keys.find(k => k.alias === 'Key_1').id)
      // 再次轮换:按游标顺序推进到 Key_2。
      const rotatedAgain = await api({ action: 'rotateNow', provider: 'minimax-cn' })
      assert.equal(rotatedAgain.ok, true)
      assert.equal(rotatedAgain.providers[0].activeKeyId, keys.find(k => k.alias === 'Key_2').id)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('index.js:删除密钥后池子里不再有它', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    // 先纳管,再添加第二把:待删的是第二把(第一把是生效中的,不能删)。
    const adopted = await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    const first = adopted.providers[0].keys.find(k => k.alias === 'Key_1')
    const added = await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-second' })
    assert.equal(added.ok, true)
    const second = added.providers[0].keys.find(k => k.alias === 'Key_2')
    assert.notEqual(second, undefined)

    const deleted = await api({ action: 'deleteKey', provider: 'minimax-cn', keyId: second.id })
    assert.equal(deleted.ok, true)
    // 池子里只剩一把,被删的那把不在了。
    assert.equal(deleted.providers[0].keyCount, 1)
    assert.equal(deleted.providers[0].keys.some(k => k.id === second.id), false)
    // 持久化队列也不能留着已删除目标,否则重启后会为一个不存在的密钥保留调度空位。
    const disk = JSON.parse(await readFile(join(dir, 'key-managment-state.json'), 'utf8'))
    assert.deepEqual(disk.probeQueue, [{ provider: 'minimax-cn', keyId: first.id }])
  })
})

test('index.js:生效中的密钥不允许删除', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    const adopted = await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    const active = adopted.providers[0].keys[0]
    const rejected = await api({ action: 'deleteKey', provider: 'minimax-cn', keyId: active.id })
    // 删除生效中的密钥必须被拒绝:它还在为实际请求服务。
    assert.notEqual(rejected.ok, true)
    assert.match(rejected.error, /生效中的密钥不能删除/)
  })
})

test('index.js:重复的密钥值被拒绝', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    // 再加一把与原引用相同的值:应被判定为已在池内。
    const dup = await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-original' })
    assert.notEqual(dup.ok, true)
    assert.match(dup.error, /已在池内/)
  })
})

test('index.js:测试不会写进真实 profile 目录', async () => {
  // 回归护栏:状态文件路径必须落在临时目录,否则会用 mock 凭据
  // 冲掉真实 profile 里的密钥健康状态。
  const realProfile = process.env.DSH_PROFILE_DIR
  await withTempProfile(async (dir, disposers) => {
    assert.equal(process.env.DSH_PROFILE_DIR, dir)
    assert.notEqual(dir, realProfile)
  })
})

/* ---------------------- 调用失败自动换钥兜底 ---------------------- */

/** 把一串块包成上游迭代器;每次调用模拟一次新的模型请求。 */
function streamOf(chunks) {
  return (async function* () {
    for (const chunk of chunks) yield chunk
  })()
}

/** 构造 DSH 的终止失败块(适配器失败不会被抛出,而是以块下发)。 */
function failureChunk(failure) {
  return { type: 'finish', reason: { kind: 'error', failure } }
}

/** 建一个两把密钥的池子,并把常用句柄交给用例。 */
async function withTwoKeys(fn, config) {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials, warnings, handlers } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers, config)
    await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    const added = await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-second' })
    const first = added.providers[0].keys.find(key => key.alias === 'Key_1')
    await fn({ api, credentials, warnings, handlers, first, dir })
  })
}

/** 跑一次 llm/stream 观察者,返回下游看到的块。 */
async function observe(listener, provider, signal, chunks) {
  const seen = []
  for await (const chunk of listener({ provider, signal }, () => streamOf(chunks))) seen.push(chunk)
  return seen
}

/** 恢复点的 next 用哨兵值证明「没有拦下这次失败」。 */
const NEXT = Symbol('next')
async function recoverAt(handler, payload) {
  let nextCalled = 0
  const action = await handler(payload, () => {
    nextCalled += 1
    return Promise.resolve(NEXT)
  })
  return { action, nextCalled }
}

test('index.js:密钥失效在恢复点换钥并要求重试', async () => {
  await withTwoKeys(async ({ api, credentials, warnings, handlers, first }) => {
    const signal = { aborted: false }
    const failure = { code: 'AUTH', message: '401: {"error":{"message":"Incorrect API key provided"}}' }
    // ① llm/stream 只观察:失败块原样透传(cordis 的 next() 单次守卫不允许在这里重放)。
    const seen = await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    assert.deepEqual(seen, [failureChunk(failure)])
    // ② 恢复点:换钥并回答 retry,agent loop 会用新凭据重新 prepareRequest 再派发。
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal, turn: 1, step: 0 })
    assert.deepEqual(action, { kind: 'retry' })
    assert.equal(nextCalled, 0)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    // ③ 兜底必须留痕(走 ctx.logger;历史上这里误用 ctx.warn 把整个 turn 打断了)。
    assert.equal(warnings.some(line => line.includes('已自动换到下一把密钥')), true)
    const state = await api({ action: 'getState' })
    assert.equal(state.providers[0].keys.find(key => key.id === first.id).health, 'invalid')
  })
})

test('index.js:额度/欠费失败标 limited 并冷却,不拉黑密钥', async () => {
  await withTwoKeys(async ({ api, credentials, handlers, first }) => {
    const signal = { aborted: false }
    // DashScope 欠费在 DSH 里被归一化成 AUTH:这里验证兜底不会误标 invalid。
    const failure = { code: 'AUTH', message: '403: {"code":"Arrearage","message":"Access denied"}' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.deepEqual(action, { kind: 'retry' })
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    const state = await api({ action: 'getState' })
    const failed = state.providers[0].keys.find(key => key.id === first.id)
    assert.equal(failed.health, 'limited')
    assert.equal(failed.limited, true)
    assert.ok(failed.cooldownUntil > Date.now())
    // 兜底欠费不带 balance 标记:它不属于探测判定的余额不足,
    // 标记只用于展示限流原因,不参与探测调度的放行判断。
    assert.equal(failed.cooldownReason ?? '', '')
  })
})

test('index.js:改判 invalid 时清空 balance 原因标记', async () => {
  await withTwoKeys(async ({ api, credentials, handlers, first }) => {
    const signal = { aborted: false }
    // 先触发真实的失效改判,验证 invalid 路径会把 cooldownUntil 与
    // cooldownReason 一并清空,不留脏状态。
    const failure = { code: 'AUTH', message: '401: {"error":{"message":"Incorrect API key provided"}}' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.deepEqual(action, { kind: 'retry' })
    const state = await api({ action: 'getState' })
    const failed = state.providers[0].keys.find(key => key.id === first.id)
    assert.equal(failed.health, 'invalid')
    assert.equal(failed.cooldownUntil ?? 0, 0)
    assert.equal(failed.cooldownReason ?? '', '')
  })
})

test('index.js:已经产出内容后失败不重试', async () => {
  await withTwoKeys(async ({ credentials, handlers }) => {
    const signal = { aborted: false }
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    const seen = await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [
      { type: 'text-delta', index: 0, text: 'partial' },
      failureChunk(failure),
    ])
    assert.deepEqual(seen.map(chunk => chunk.type), ['text-delta', 'finish'])
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    // 重发会让调用方看到重复文本,所以放行原失败。
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-original')
  })
})

test('index.js:池内没有可换的密钥时放行原失败', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials, handlers } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)
    await api({ action: 'adoptProvider', provider: 'minimax-cn' })
    const signal = { aborted: false }
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
    const state = await api({ action: 'getState' })
    // 单钥池:标记之后确实没有可选钥,不能虚空轮换。
    assert.equal(state.providers[0].keys[0].health, 'invalid')
  })
})

test('index.js:关闭兜底后不重试、不改健康状态', async () => {
  await withTwoKeys(async ({ api, credentials, handlers }) => {
    const signal = { aborted: false }
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-original')
    const state = await api({ action: 'getState' })
    assert.equal(state.providers[0].keys.every(key => key.health !== 'invalid'), true)
  }, { fallbackOnFailure: false })
})

test('index.js:调用已中断时不重试', async () => {
  await withTwoKeys(async ({ credentials, handlers }) => {
    const signal = { aborted: true }
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.equal(action, NEXT)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-original')
  })
})

test('index.js:兜底重发不重复计入调用次数', async () => {
  await withTwoKeys(async ({ api, handlers }) => {
    const listener = handlers.get('llm/stream')
    const signal = { aborted: false }
    const success = [{ type: 'finish', reason: { kind: 'stop' } }]
    await observe(listener, 'minimax-cn', signal, success)
    let state = await api({ action: 'getState' })
    assert.equal(state.providers[0].requestCount, 1)
    // 失败一次(计数 +1),恢复点换钥会把计数清零。
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    await observe(listener, 'minimax-cn', signal, [failureChunk(failure)])
    const { action } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.deepEqual(action, { kind: 'retry' })
    state = await api({ action: 'getState' })
    assert.equal(state.providers[0].requestCount, 0)
    // 同一 signal 上的兜底重发不再计数。
    await observe(listener, 'minimax-cn', signal, success)
    state = await api({ action: 'getState' })
    assert.equal(state.providers[0].requestCount, 0)
    // 同一 signal 上的下一次普通请求恢复计数。
    await observe(listener, 'minimax-cn', signal, success)
    state = await api({ action: 'getState' })
    assert.equal(state.providers[0].requestCount, 1)
  })
})

test('index.js:外部改过生效密钥时不做兜底', async () => {
  // 请求途中用户可能在设置页把密钥改了:这时 activeKeyId 与实际在用的值对不上,
  // 按 activeKeyId 标记会把失败记到没参与请求的密钥头上,只能放弃兜底。
  await withTwoKeys(async ({ credentials, handlers, first, api }) => {
    credentials.set('MINIMAX_CN_API_KEY', 'sk-typed-by-user')
    const signal = { aborted: false }
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
    const state = await api({ action: 'getState' })
    const failed = state.providers[0].keys.find(key => key.id === first.id)
    // 没有证据表明是这把钥失效,不能动它的健康状态。
    assert.equal(failed.health, 'unknown')
  })
})

test('index.js:未纳管的供应商不参与兜底', async () => {
  await withTwoKeys(async ({ handlers }) => {
    const signal = { aborted: false }
    const seen = await observe(handlers.get('llm/stream'), 'not-managed', signal,
      [failureChunk({ code: 'AUTH', message: '401 Incorrect API key' })])
    assert.equal(seen.length, 1)
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'not-managed', failure: { code: 'AUTH' }, signal })
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
  })
})

test('index.js:恢复点没有对应请求快照时直接放行', async () => {
  await withTwoKeys(async ({ handlers }) => {
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure: { code: 'AUTH' }, signal: { aborted: false } })
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
  })
})

test('index.js:pi-ai 的 usage 元数据块不影响兜底判定', async () => {
  // 回归护栏:pi-ai 适配器在 error 事件时固定先发 usage 再发失败 finish。
  // 曾经把 usage 当"已产出内容",导致除 DeepSeek 官方外的供应商兜底永不触发。
  await withTwoKeys(async ({ api, credentials, handlers, first }) => {
    const signal = { aborted: false }
    const failure = { code: 'AUTH', message: '401: {"error":{"message":"Incorrect API key provided"}}' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
      failureChunk(failure),
    ])
    const { action } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.deepEqual(action, { kind: 'retry' })
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    const state = await api({ action: 'getState' })
    assert.equal(state.providers[0].keys.find(key => key.id === first.id).health, 'invalid')
  })
})

test('index.js:403 权限类失败不换钥也不拉黑密钥', async () => {
  // Anthropic 的 permission_error 表示"这把钥无权使用该模型",与钥是否有效无关。
  // 曾经会把它判成 invalid,一次权限 403 就能逐把打空整池。
  await withTwoKeys(async ({ api, credentials, handlers, first }) => {
    const signal = { aborted: false }
    const failure = {
      code: 'AUTH',
      message: '403: {"type":"error","error":{"type":"permission_error","message":"Your API key does not have permission to use the specified model"}}',
    }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const { action, nextCalled } = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.equal(action, NEXT)
    assert.equal(nextCalled, 1)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-original')
    const state = await api({ action: 'getState' })
    assert.equal(state.providers[0].keys.find(key => key.id === first.id).health, 'unknown')
  })
})

test('index.js:同一 turn 的额度失败只换一次钥', async () => {
  // 额度是账户级状态:同 turn 连续两把都欠费时,继续逐把试只是放大请求量。
  // 用三把钥,才能把「按 turn 收敛」与「池子恰好耗尽」区分开。
  await withTwoKeys(async ({ api, credentials, handlers }) => {
    await api({ action: 'addKey', provider: 'minimax-cn', value: 'sk-third' })
    const signal = { aborted: false }
    const failure = { code: 'QUOTA', message: '402: Insufficient Balance' }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [failureChunk(failure)])
    const firstAttempt = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.deepEqual(firstAttempt.action, { kind: 'retry' })
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    // 重发又因欠费失败:这次应按 turn 上限放行,不再换第三把。
    await observe(handlers.get('llm/stream'), 'minimax-cn', signal, [
      { type: 'usage', usage: {} },
      failureChunk(failure),
    ])
    const secondAttempt = await recoverAt(handlers.get('agent/request-error'),
      { provider: 'minimax-cn', failure, signal })
    assert.equal(secondAttempt.action, NEXT)
    assert.equal(secondAttempt.nextCalled, 1)
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    const state = await api({ action: 'getState' })
    const third = state.providers[0].keys.find(key => key.alias === 'Key_3')
    assert.equal(third.health, 'unknown')
  })
})

test('index.js:并发请求撞同一把密钥只换一次', async () => {
  await withTwoKeys(async ({ api, credentials, handlers, first }) => {
    const failure = { code: 'AUTH', message: '401 Incorrect API key' }
    const signalA = { aborted: false }
    const signalB = { aborted: false }
    await observe(handlers.get('llm/stream'), 'minimax-cn', signalA, [failureChunk(failure)])
    await observe(handlers.get('llm/stream'), 'minimax-cn', signalB, [failureChunk(failure)])
    const [a, b] = await Promise.all([
      recoverAt(handlers.get('agent/request-error'), { provider: 'minimax-cn', failure, signal: signalA }),
      recoverAt(handlers.get('agent/request-error'), { provider: 'minimax-cn', failure, signal: signalB }),
    ])
    // 两个请求都允许重发,但池子只往前走了把,没有连跳两把。
    assert.deepEqual(a.action, { kind: 'retry' })
    assert.deepEqual(b.action, { kind: 'retry' })
    assert.equal(credentials.get('MINIMAX_CN_API_KEY'), 'sk-second')
    const state = await api({ action: 'getState' })
    const keys = state.providers[0].keys
    assert.equal(keys.find(key => key.id === first.id).health, 'invalid')
    assert.equal(keys.find(key => key.id !== first.id).health, 'unknown')
  })
})

// ---------------------------------------------------------------------------
// API 路由的访问控制
//
// 这条路由能加密钥、删密钥、恢复备份、改配置,但访问控制交给宿主:路由声明
// auth: 'required',WebServer 在进入 handler 前完成 Host/Origin 围栏与凭据
// 校验,并把通过校验的 Peer 作为第三个参数传进来。插件不再自行复检——把
// 原始 Node 请求喂给 connection.admit 在当前宿主上判不出结果,只会把已经
// 认证过的请求误拒成 503。
// 用例覆盖:契约声明、有 Peer 才执行、无 Peer fail-closed(含 OPTIONS)、
// 以及请求体与方法的边界。
// ---------------------------------------------------------------------------

test('index.js:路由向宿主声明 auth: required', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    assert.equal(api.route.kind, 'exact')
    assert.equal(api.route.path, API_PATH)
    // 认证必须由宿主在进入 handler 前完成;写成 anonymous 等于把后门开着。
    assert.equal(api.route.auth, 'required')
  })
})

test('index.js:宿主传入 Peer 后动作正常执行', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    const { status, payload } = await api.raw({ action: 'adoptProvider', provider: 'minimax-cn' })
    assert.equal(status, 200)
    assert.equal(payload.ok, true)
  })
})

test('index.js:没有 Peer 时 fail-closed 回 403 且动作不执行', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx, credentials } = mockCtx(disposers)
    withAdoptableProvider(ctx, credentials)
    const api = apiOf(ctx, disposers)

    const denied = await api.raw({ action: 'adoptProvider', provider: 'minimax-cn' }, { peer: undefined })
    assert.equal(denied.status, 403)
    assert.equal(denied.payload.ok, false)
    // 只看内存视图不够:纳管会先写凭据再落盘,若实现改成"先执行后回滚",
    // 光看 getState 是查不出来的。这里直接查最靠前的副作用——凭据库里
    // 有没有留下池内引用。
    assert.equal(
      [...credentials.keys()].some(ref => ref.startsWith('KEYMGR_')),
      false,
      '被拒请求不该在凭据库留下池内引用',
    )
    // 落盘文件同样不能有供应商记录。文件在"从未落过盘"时本就不存在,
    // 那正好说明没有写入——按空状态处理,而不是当成测试失败。
    const diskText = await readFile(join(dir, 'key-managment-state.json'), 'utf8').catch(() => null)
    if (diskText !== null) {
      assert.deepEqual(JSON.parse(diskText).providers, {})
    }
  })
})

test('index.js:没有 Peer 时 OPTIONS 也不能无条件放行', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    // 跨域页面用简单请求绕过预检的前提是预检无条件 204。
    const { status } = await api.raw({}, { method: 'OPTIONS', peer: undefined })
    assert.equal(status, 403)
  })
})

test('index.js:有 Peer 时 OPTIONS 正常回 204', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    const { status } = await api.raw({}, { method: 'OPTIONS' })
    assert.equal(status, 204)
  })
})

test('index.js:method 既非 POST 也非 OPTIONS 时回 405 且不派发', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    const { status, payload } = await api.raw({ action: 'getState' }, { method: 'GET' })
    assert.equal(status, 405)
    assert.match(String(payload.error), /仅支持 POST/)
  })
})

test('index.js:请求体不是合法 JSON 时回 400', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    // rawBody 直接给一段坏 JSON:同一份数据既是 data 块也是 end 的载荷。
    const { status, payload } = await api.raw({}, { rawBody: '{"action":' })
    assert.equal(status, 400)
    assert.match(String(payload.error), /合法 JSON/)
  })
})

test('index.js:请求体超过 1 MiB 时回 413', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    // 上限是 1 MiB(见实现里的 MAX_BODY_BYTES),多给 1 字节即可越界。
    const oversized = 'x'.repeat(1024 * 1024 + 1)
    const { status, payload } = await api.raw({}, { rawBody: oversized })
    assert.equal(status, 413)
    assert.match(String(payload.error), /请求体过大/)
  })
})

test('index.js:拒绝响应带 no-store,不被任何中间层缓存', async () => {
  await withTempProfile(async (dir, disposers) => {
    const { ctx } = mockCtx(disposers)
    const api = apiOf(ctx, disposers)

    const { headers } = await api.raw({ action: 'getState' }, { peer: undefined })
    assert.equal(headers['cache-control'], 'no-store')
  })
})
