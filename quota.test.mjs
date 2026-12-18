/**
 * quota/ 适配器的单测(node --test)。
 *
 * 适配器是额度判定的上游:它把厂商响应翻译成统一的窗口数组,
 * 形状猜错就会静默画错图——MiniMax 的"剩余百分比"若忘了取反,
 * 用尽的密钥会报成 0% 已用,症状与"额度用尽却不改状态"完全一致。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { healthFromQuota } from './core.js'
import { probeKey, queryTimeoutOf } from './quota-bridge.js'
import { deepseekBalanceAdapter } from './quota/adapters/deepseek-balance.js'
import { minimaxAdapter } from './quota/adapters/minimax.js'
import { zhipuAdapter } from './quota/adapters/zhipu.js'
import { magpieAdapter } from './quota/adapters/magpie.js'
import { kimiAdapter } from './quota/adapters/kimi.js'

/** 构造一个可控的 fetch:返回指定 JSON,并记录请求参数。 */
function stubFetch(body, { status = 200 } = {}) {
  const calls = []
  const fetchFn = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }
  }
  return { fetchFn, calls }
}

/** MiniMax 的一条 general 记录。 */
function generalLane(overrides = {}) {
  return {
    model_name: 'general',
    current_interval_status: 1,
    current_interval_remaining_percent: 82,
    end_time: 1_800_000_000,
    current_weekly_status: 1,
    current_weekly_remaining_percent: 90,
    weekly_end_time: 1_800_000_000,
    ...overrides,
  }
}

test('minimax 适配器把剩余百分比取反成已用百分比', async () => {
  const body = {
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [generalLane()],
  }
  const { fetchFn, calls } = stubFetch(body)
  const result = await minimaxAdapter.query({
    provider: 'minimax-cn',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  // 国内站走 api.minimaxi.com。
  assert.equal(calls[0].url, 'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  const fiveHour = result.windows.find(w => w.tier === 'five_hour')
  const weekly = result.windows.find(w => w.tier === 'weekly')
  // 剩余 82% → 已用 18%;剩余 90% → 已用 10%。
  assert.equal(fiveHour.usedPercent, 18)
  assert.equal(weekly.usedPercent, 10)
})

test('minimax 适配器:额度用尽即已用 100%,健康判定为限流', async () => {
  // 真实响应用尽的形状:status 2 + 剩余 0%。
  const body = {
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [generalLane({
      current_interval_status: 2,
      current_interval_remaining_percent: 0,
    })],
  }
  const { fetchFn } = stubFetch(body)
  const result = await minimaxAdapter.query({
    provider: 'minimax-cn',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  const fiveHour = result.windows.find(w => w.tier === 'five_hour')
  // 剩余 0% → 已用 100%。这是整个判定的关键一步。
  assert.equal(fiveHour.usedPercent, 100)
  // 端到端:这个形状必须判成限流,否则就是"额度用尽却不改状态"。
  assert.equal(healthFromQuota({ status: 'ok', windows: result.windows }, 'ok', 0, 1_000_000).health, 'limited')
})

test('minimax 适配器:status 3 的占位 lane 不画窗口', async () => {
  const body = {
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [
      // general 的周窗口是占位(status 3 + 100% 剩余)→ 不该画出来,
      // 只剩 5 小时窗口这一个。
      generalLane({
        current_interval_remaining_percent: 50,
        current_weekly_status: 3,
        current_weekly_remaining_percent: 100,
      }),
      // 非 general 的计费口(视频)不参与。
      { model_name: 'video', current_interval_status: 3, current_interval_remaining_percent: 100 },
    ],
  }
  const { fetchFn } = stubFetch(body)
  const result = await minimaxAdapter.query({
    provider: 'minimax-cn',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  // 占位的周窗口不画,只剩 5 小时窗口。
  assert.equal(result.windows.length, 1)
  assert.equal(result.windows[0].tier, 'five_hour')
  assert.equal(result.windows[0].usedPercent, 50)
})

test('minimax 适配器:业务错误 status_code 非 0 时报错', async () => {
  const body = { base_resp: { status_code: 1004, status_msg: 'invalid api key' } }
  const { fetchFn } = stubFetch(body)
  await assert.rejects(
    () => minimaxAdapter.query({
      provider: 'minimax-cn',
      baseUrl: 'https://api.minimaxi.com/v1',
      apiKey: 'sk-test',
      fetchFn,
    }),
    /invalid api key/)
})

test('minimax 适配器:国际站走 api.minimax.io', async () => {
  const body = {
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [generalLane()],
  }
  const { fetchFn, calls } = stubFetch(body)
  await minimaxAdapter.query({
    provider: 'minimax',
    baseUrl: 'https://api.minimax.io/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(calls[0].url, 'https://api.minimax.io/v1/api/openplatform/coding_plan/remains')
})

test('minimax 适配器:status 3 但百分比非 100 的 lane 要保留', async () => {
  const body = {
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [
      // status 3 搭配真实百分比(非占位形状):这档是真的有额度,
      // 不能当成"服务端无权益占位"抹掉——抹掉就少画一个窗口。
      generalLane({
        current_interval_status: 3,
        current_interval_remaining_percent: 40,
      }),
    ],
  }
  const { fetchFn } = stubFetch(body)
  const result = await minimaxAdapter.query({
    provider: 'minimax-cn',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(result.windows.length, 2)
  const fiveHour = result.windows.find(w => w.tier === 'five_hour')
  // 剩余 40% → 已用 60%。
  assert.equal(fiveHour.usedPercent, 60)
})

test('适配器遇到 HTTP 401 时归为 auth,健康判定为无效', async () => {
  const { healthFromQuota } = await import('./core.js')
  // fetchJson 把 401/403 归为 kind:'auth' —— healthFromQuota 据此判 invalid。
  const quotaError = new (await import('./quota/types.js')).QuotaQueryError('auth', 'HTTP 401')
  const verdict = healthFromQuota(
    { status: 'error', error: { kind: quotaError.kind, message: quotaError.message } },
    'ok', 0, 1_000_000)
  assert.equal(verdict.health, 'invalid')
})

test('zhipu 适配器:用量比例按额度算术得出,用尽即为 100%', async () => {
  const body = {
    success: true,
    data: {
      // data.level 是订阅套餐等级(lite/pro),适配器要原样透传给弹层展示。
      level: 'lite',
      limits: [
        {
          type: 'CREDIT_LIMIT',
          unit: 3,
          number: 5,
          usage: 1000,
          remaining: 0,
          currentValue: 1000,
          nextResetTime: 1_800_000_000_000,
        },
      ],
    },
  }
  const { fetchFn, calls } = stubFetch(body)
  const result = await zhipuAdapter.query({
    provider: 'zai-coding-cn',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKey: 'sk-test',
    fetchFn,
  })
  // 智谱的 Authorization 不带 Bearer 前缀。
  assert.equal(calls[0].init.headers.authorization, 'sk-test')
  assert.equal(calls[0].url, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit')
  // 用尽 → 已用 100% → 限流。
  assert.equal(result.windows[0].usedPercent, 100)
  assert.equal(healthFromQuota({ status: 'ok', windows: result.windows }, 'ok', 0, 1_000_000).health, 'limited')
  // 订阅等级随结果透传,供客户端弹层标题展示。
  assert.equal(result.planTier, 'lite')
})

/* ---------------------- DeepSeek 官方余额(/user/balance) ---------------------- */

test('deepseek-balance 适配器:走官方 /user/balance,CNY 优先并带上 is_available', async () => {
  const body = {
    is_available: true,
    balance_infos: [
      { currency: 'USD', total_balance: '5.00' },
      { currency: 'CNY', total_balance: '110.00' },
    ],
  }
  const { fetchFn, calls } = stubFetch(body)
  const result = await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(calls[0].url, 'https://api.deepseek.com/user/balance')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  // 余额随响应带出,供健康判定采信官方结论。
  assert.deepEqual(result.windows[0], {
    tier: 'balance',
    remainingValue: 110,
    unit: 'cny',
    available: true,
  })
})

test('deepseek-balance 适配器:baseURL 末尾的 /v1 要剥掉', async () => {
  const body = { balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] }
  const { fetchFn, calls } = stubFetch(body)
  await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(calls[0].url, 'https://api.deepseek.com/user/balance')
})

test('deepseek-balance 适配器:Messages 根(/anthropic)也要回到平台根', async () => {
  // DSH 的 deepseek-official 推理根是 https://api.deepseek.com/anthropic;
  // 显式配置 baseURL 时不能把 /anthropic 带进余额端点,否则会 404。
  const body = { balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] }
  const { fetchFn, calls } = stubFetch(body)
  await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(calls[0].url, 'https://api.deepseek.com/user/balance')
})

test('deepseek-balance 适配器:透支余额保留负号,健康判定为限流', async () => {
  const body = {
    is_available: false,
    balance_infos: [{ currency: 'CNY', total_balance: '-0.01' }],
  }
  const { fetchFn } = stubFetch(body)
  const result = await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    apiKey: 'sk-test',
    fetchFn,
  })
  // 金额在响应里是字符串;负数是透支的真实形状,不能被截成 0。
  assert.equal(result.windows[0].remainingValue, -0.01)
  assert.equal(result.windows[0].available, false)
  assert.equal(healthFromQuota({ status: 'ok', windows: result.windows }, 'ok', 0, 1_000_000).health, 'limited')
})

test('deepseek-balance 适配器:没有 CNY 时回退到 USD', async () => {
  const body = { balance_infos: [{ currency: 'USD', total_balance: '8.50' }] }
  const { fetchFn } = stubFetch(body)
  const result = await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.deepEqual(result.windows[0], {
    tier: 'balance',
    remainingValue: 8.5,
    unit: 'usd',
  })
})

test('deepseek-balance 适配器:响应形状不对时归为 parse 错误', async () => {
  const malformed = [
    null,
    {},
    { balance_infos: [] },
    { balance_infos: [{ currency: 'CNY', total_balance: 'abc' }] },
  ]
  for (const body of malformed) {
    const { fetchFn } = stubFetch(body)
    await assert.rejects(
      () => deepseekBalanceAdapter.query({
        provider: 'deepseek-official',
        apiKey: 'sk-test',
        fetchFn,
      }),
      error => error?.kind === 'parse')
  }
})

test('deepseek-balance 适配器:401 归为 auth,健康判定为无效', async () => {
  const { fetchFn } = stubFetch({}, { status: 401 })
  await assert.rejects(
    () => deepseekBalanceAdapter.query({
      provider: 'deepseek-official',
      apiKey: 'sk-test',
      fetchFn,
    }),
    error => error?.kind === 'auth')
})

/* ---------------------- Kimi Coding(无套餐账号) ---------------------- */

test('kimi 适配器:完全无额度结构的响应按"无套餐"报错', async () => {
  // Kimi 对没订阅 coding 套餐的账号,usages 端点答 200 但没有任何额度结构;
  // 报"no coding plan"措辞,healthFromQuota 会归到"限流一天"。
  const emptyBodies = [{}, { limits: [] }, { usages: null }]
  for (const body of emptyBodies) {
    const { fetchFn } = stubFetch(body)
    await assert.rejects(
      () => kimiAdapter.query({
        provider: 'kimi-coding',
        apiKey: 'sk-test',
        fetchFn,
      }),
      error => error?.kind === 'parse' && /no coding plan/.test(error.message))
  }
})

test('kimi 适配器:有额度结构但不可识别时报通用 parse 错误', async () => {
  // 有 limits/usages 结构但内容认不出:响应形状又变了,探测自身问题不改判,
  // 不能误当"无套餐"把有效密钥限流一天。
  const body = { limits: [{ detail: {} }], usages: { limit_5h: 'not-a-shape' } }
  const { fetchFn } = stubFetch(body)
  await assert.rejects(
    () => kimiAdapter.query({
      provider: 'kimi-coding',
      apiKey: 'sk-test',
      fetchFn,
    }),
    error => error?.kind === 'parse' && /no usable limit buckets/.test(error.message))
})

/* ---------------------- Magpie 网关(pool 额度池) ---------------------- */

/** magpie 报告里的一张配额卡片:zcode 供应商的一个账号。 */
function magpieCard(overrides = {}) {
  return {
    provider: 'zcode',
    name: 'ZCode',
    kind: 'plan',
    plan: 'lite',
    user: 'acct-1',
    windows: [{ name: '5 hours', used: 40 }, { name: 'Weekly', used: 20 }],
    ...overrides,
  }
}

test('magpie 适配器:窗口按 provider::name 写入 pool,同供应商多账号共池', async () => {
  // 同一供应商两个账号、两个套餐:网关会在它们之间调度流量,
  // 预算可互换,所以池 id 必须一致;套餐(lite/pro)与账号不参与分池。
  const body = {
    data: [
      magpieCard(),
      magpieCard({ plan: 'pro', user: 'acct-2', windows: [{ name: '5 hours', used: 80 }] }),
    ],
  }
  const { fetchFn } = stubFetch(body)
  const result = await magpieAdapter.query({
    provider: 'magpie',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    fetchFn,
  })
  const pools = result.windows.filter(w => w.tier === 'five_hour').map(w => w.pool)
  assert.deepEqual(pools, ['zcode::ZCode', 'zcode::ZCode'])
})

test('magpie 适配器:不同供应商的池互不相同', async () => {
  // 不同供应商的同名窗口是不相关的预算,绝不能均到一起。
  const body = {
    data: [
      magpieCard(),
      magpieCard({ provider: 'zme', name: 'ZMe' }),
    ],
  }
  const { fetchFn } = stubFetch(body)
  const result = await magpieAdapter.query({
    provider: 'magpie',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    fetchFn,
  })
  const pools = [...new Set(result.windows.map(w => w.pool))]
  assert.deepEqual(pools.sort(), ['zcode::ZCode', 'zme::ZMe'])
})

test('magpie 适配器:余额窗口也携带 pool', async () => {
  const body = {
    data: [magpieCard({ kind: 'balance', balance: '¥356.81', windows: [] })],
  }
  const { fetchFn } = stubFetch(body)
  const result = await magpieAdapter.query({
    provider: 'magpie',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    fetchFn,
  })
  assert.equal(result.windows[0].tier, 'balance')
  assert.equal(result.windows[0].remainingValue, 356.81)
  assert.equal(result.windows[0].pool, 'zcode::ZCode')
})

// ---------------------------------------------------------------------------
// 查询超时预算
//
// 适配器可以声明 queryTimeoutMs 抬高自己的死线——中转型网关要扇出到多个
// 上游,12 秒的正常响应在 10 秒死线里会被误判成探测失败,进而可能把一把
// 好密钥标成异常。这里保证声明被尊重,脏值不会把超时变成"立刻超时"。
// ---------------------------------------------------------------------------

test('queryTimeoutOf:适配器声明的超时被采信', () => {
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 15_000 }), 15_000)
})

test('queryTimeoutOf:未声明时用默认值', () => {
  assert.equal(queryTimeoutOf({}), 10_000)
  assert.equal(queryTimeoutOf(undefined), 10_000)
})

test('queryTimeoutOf:脏值一律回落默认值', () => {
  // 这些值都不能构成有效超时:0 与负数让 AbortSignal.timeout 立刻超时,
  // NaN/Infinity 无法比较,字符串与 Symbol 连 typeof 都过不了。
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 0 }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: -1 }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: Number.NaN }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: Number.POSITIVE_INFINITY }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: '15000' }), 10_000)
})

test('queryTimeoutOf:小数与装箱数字同样回落', () => {
  // 小数会让 Node 抛 ERR_OUT_OF_RANGE;Number 对象与 Symbol 比不过 typeof。
  // 这些值若漏过去,探测会在 try 里被兜成 parse 错误,整池密钥被误判。
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 1.5 }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: new Number(15_000) }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: Symbol('x') }), 10_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 15_000n }), 10_000)
})

test('queryTimeoutOf:超过 2^31-1 的值被夹到上界', () => {
  // 关键回归:Node 对超时上界不抛错,只静默截成 1 毫秒并 warn。
  // 若把这种值直接传给 AbortSignal.timeout,每把好密钥都会立刻 abort。
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 2 ** 31 }), 2 ** 31 - 1)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 1e12 }), 2 ** 31 - 1)
})

test('queryTimeoutOf:回落值本身非法时仍用内置默认', () => {
  // fallback 是调用方可传的入参,同样要挡:否则"回落"会把非法值原样传下去。
  assert.equal(queryTimeoutOf({}, -1), 10_000)
  assert.equal(queryTimeoutOf({}, 0), 10_000)
  assert.equal(queryTimeoutOf({}, 2.5), 10_000)
  assert.equal(queryTimeoutOf({}, '5000'), 10_000)
  assert.equal(queryTimeoutOf({}, new Number(5_000)), 10_000)
})

test('queryTimeoutOf:可以显式指定回落值', () => {
  assert.equal(queryTimeoutOf({}, 5_000), 5_000)
  assert.equal(queryTimeoutOf({ queryTimeoutMs: 2_000 }, 5_000), 2_000)
})

test('queryTimeoutOf:magpie 适配器确实声明了更长的预算', () => {
  // 这条是回归护栏:适配器若丢掉该字段,上面的纯函数测试仍会通过,
  // 但真实链路会退回 10 秒——所以直接对适配器对象断言。
  // 只断言"等于自己声明的值"而不写死 15000:适配器合法调整预算时,
  // 这条不会误红,而"必须高于默认值"这层语义仍然守住。
  assert.equal(queryTimeoutOf(magpieAdapter), magpieAdapter.queryTimeoutMs)
  assert.ok(
    magpieAdapter.queryTimeoutMs > 10_000,
    '中转网关要扇出到多个上游,预算必须高于默认 10 秒,否则声明无意义',
  )
})

test('probeKey 把适配器声明的预算真正交给 AbortSignal.timeout', async () => {
  // 上面八条都是纯函数/属性测试,证明不了桥接层真的用了这个值。
  // 若 quota-bridge.js 退回写死 QUERY_TIMEOUT_MS(正是本次修的 bug),
  // 八条加护栏全部照样通过——所以直接在真实链路里抓到实际超时值。
  const realTimeout = AbortSignal.timeout
  const realFetch = globalThis.fetch
  let seen
  AbortSignal.timeout = (ms) => { seen = ms; return realTimeout.call(AbortSignal, ms) }
  const { fetchFn } = stubFetch({ data: [magpieCard()] })
  globalThis.fetch = fetchFn
  try {
    const ctx = { credentials: { async resolve() { return { value: 'sk-test' } } } }
    const cache = new Map()
    const payload = await probeKey(
      ctx,
      { provider: 'magpie' },
      { id: 'k1', ref: 'R' },
      { baseURL: 'http://127.0.0.1:3425/v1' },
      cache,
      new Map(),
      true,
    )
    assert.equal(payload.status, 'ok')
    // 网络查询不再直接写缓存:提交权归调用方,取消后的迟到结果才不会被偷偷落盘。
    assert.equal(cache.size, 0)
    assert.equal(seen, magpieAdapter.queryTimeoutMs, '真实链路必须用适配器声明的预算')
  } finally {
    AbortSignal.timeout = realTimeout
    globalThis.fetch = realFetch
  }
})
