/**
 * quota/ 适配器的单测(node --test)。
 *
 * 适配器是额度判定的上游:它把厂商响应翻译成统一的窗口数组,
 * 形状猜错就会静默画错图——MiniMax 的"剩余百分比"若忘了取反,
 * 用尽的密钥会报成 0% 已用,症状与"额度用尽却不改状态"完全一致。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { healthFromQuota } from './core.js'
import { probeKey, queryTimeoutOf } from './quota-bridge.js'
import { deepseekBalanceAdapter } from './quota/adapters/deepseek-balance.js'
import { minimaxAdapter } from './quota/adapters/minimax.js'
import { zhipuAdapter } from './quota/adapters/zhipu.js'
import { magpieAdapter } from './quota/adapters/magpie.js'
import { kimiAdapter } from './quota/adapters/kimi.js'
import { commandCodeAdapter } from './quota/adapters/command-code.js'
import { clinePassAdapter } from './quota/adapters/cline-pass.js'
import { mimoAdapter } from './quota/adapters/mimo.js'
import { moonshotBalanceAdapter } from './quota/adapters/moonshot-balance.js'
import { newApiAdapter } from './quota/adapters/new-api.js'
import { ollamaCloudAdapter } from './quota/adapters/ollama-cloud.js'
import { openKodoAdapter } from './quota/adapters/openkodo.js'
import { siliconFlowAdapter } from './quota/adapters/siliconflow.js'
import { stepfunAdapter } from './quota/adapters/stepfun.js'
import { sub2apiAdapter } from './quota/adapters/sub2api.js'
import { zhipuBalanceAdapter } from './quota/adapters/zhipu-balance.js'
import { resolveQuotaAdapter } from './quota/registry.js'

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

/* ---------------------- 2026-12 移植声明式新增适配器 ---------------------- */

test('registry:新增适配器按路由键或主机命中,套餐型优先于余额型', () => {
  assert.equal(resolveQuotaAdapter({ provider: 'stepfun' }).id, 'stepfun')
  assert.equal(resolveQuotaAdapter({ provider: 'moonshot' }).id, 'moonshot-balance')
  assert.equal(resolveQuotaAdapter({ provider: 'kimi-coding' }).id, 'kimi-coding-plan')
  assert.equal(resolveQuotaAdapter({ provider: 'mimo' }).id, 'mimo')
  assert.equal(resolveQuotaAdapter({ provider: 'sub2api' }).id, 'sub2api')
  assert.equal(resolveQuotaAdapter({ provider: 'newapi' }).id, 'new-api')
  assert.equal(resolveQuotaAdapter({ provider: 'zhipu' }).id, 'zhipu-balance')
  assert.equal(resolveQuotaAdapter({ provider: 'zai-coding-cn' }).id, 'zhipu-coding-plan')
  // 智谱同域名下 Coding Plan 与按量 API 共存:标准 /api/paas/v4 必须落到余额适配器,
  // 只有明确 /coding 路径或 coding 路由键才归 Coding Plan。
  assert.equal(
    resolveQuotaAdapter({ provider: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }).id,
    'zhipu-balance')
  assert.equal(
    resolveQuotaAdapter({ provider: 'bigmodel', baseUrl: 'https://open.bigmodel.cn/v1' }).id,
    'zhipu-balance')
  assert.equal(
    resolveQuotaAdapter({ provider: 'zhipu', baseUrl: 'https://api.z.ai/api/paas/v4' }).id,
    'zhipu-balance')
  assert.equal(
    resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' }).id,
    'zhipu-coding-plan')
  assert.equal(
    resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://api.z.ai/api/coding/paas/v4' }).id,
    'zhipu-coding-plan')
  assert.equal(
    resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://api.siliconflow.cn/v1' }).id,
    'siliconflow-balance')
  assert.equal(
    resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://ollama.com/v1' }).id,
    'ollama-cloud')
  assert.equal(
    resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://api.openkodo.dev/v1' }).id,
    'openkodo-plan')
  assert.equal(
    resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://api.cline.bot/api/v1' }).id,
    'cline-pass')
  // 未知公网域名不能被任何适配器认领。
  assert.equal(resolveQuotaAdapter({ provider: 'relay', baseUrl: 'https://proxy.example.com/v1' }), undefined)
})

test('siliconflow 适配器:读取账户总额,国际站按美元计价', async () => {
  const { fetchFn, calls } = stubFetch({
    status: true,
    data: { totalBalance: '14.20', chargeBalance: '10.00', balance: '4.20' },
  })
  const result = await siliconFlowAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [{ tier: 'balance', remainingValue: 14.2, unit: 'cny' }])
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/user/info')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')

  const intl = stubFetch({ data: { chargeBalance: '9.5' } })
  const intlResult = await siliconFlowAdapter.query({
    provider: 'relay',
    baseUrl: 'https://api.siliconflow.com/v1',
    apiKey: 'sk-test',
    fetchFn: intl.fetchFn,
  })
  assert.deepEqual(intlResult.windows, [{ tier: 'balance', remainingValue: 9.5, unit: 'usd' }])
  assert.equal(intl.calls[0].url, 'https://api.siliconflow.com/v1/user/info')
})

test('siliconflow 适配器:业务失败抛 provider-error,只匹配两站主机', async () => {
  const { fetchFn } = stubFetch({ status: false, message: 'Token is invalid' })
  await assert.rejects(
    () => siliconFlowAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn }),
    error => error?.kind === 'http' && error?.reason === 'provider-error' && /Token is invalid/.test(error.message))
  assert.equal(siliconFlowAdapter.matches({ provider: 'relay', baseUrl: 'https://api.siliconflow.cn/v1' }), true)
  assert.equal(siliconFlowAdapter.matches({ provider: 'relay', baseUrl: 'https://api.siliconflow.com/v1' }), true)
  assert.equal(siliconFlowAdapter.matches({ provider: 'siliconflow' }), false)
  assert.equal(siliconFlowAdapter.matches({ provider: 'relay', baseUrl: 'https://notsiliconflow.cn/v1' }), false)
})

test('ollama-cloud 适配器:月度 allowance 用剩余/总额度,已购额度独立成余额窗口', async () => {
  const { fetchFn, calls } = stubFetch({
    included: {
      balance_usd: 72.5,
      allowance_usd: 100,
      period: { until: '2026-10-15T09:30:00Z' },
    },
    purchased: { balance_usd: 25 },
  })
  const result = await ollamaCloudAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [
    {
      tier: 'monthly',
      remainingValue: 72.5,
      maxValue: 100,
      unit: 'usd',
      resetAt: Date.parse('2026-10-15T09:30:00Z'),
    },
    { tier: 'balance', remainingValue: 25, unit: 'usd' },
  ])
  assert.equal(calls[0].url, 'https://ollama.com/api/balance')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
})

test('ollama-cloud 适配器:旧版 remaining_percent 不取反,归零判限流', async () => {
  const { fetchFn } = stubFetch({
    included: {
      session: { remaining_percent: 75, resets_at: '2026-10-01T07:00:00Z' },
      weekly: { remaining_percent: 0, resets_at: 1_800_000_000 },
    },
    purchased: { balance_usd: 25 },
  })
  const result = await ollamaCloudAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [
    { tier: 'five_hour', remainingPercent: 75, resetAt: Date.parse('2026-10-01T07:00:00Z') },
    { tier: 'weekly', remainingPercent: 0, resetAt: 1_800_000_000_000 },
    { tier: 'balance', remainingValue: 25, unit: 'usd' },
  ])
  const verdict = healthFromQuota({ status: 'ok', windows: result.windows }, 'ok', 0, 1_000_000)
  assert.equal(verdict.health, 'limited')
  assert.equal(verdict.cooldownUntil, 1_800_000_000_000)
})

test('ollama-cloud 适配器:月度 allowance 耗尽判限流并冷却到重置时间', async () => {
  const { fetchFn } = stubFetch({
    included: { balance_usd: 0, allowance_usd: 100, period: { until: 1_800_000_000 } },
    purchased: {},
  })
  const result = await ollamaCloudAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.equal(result.windows[0].tier, 'monthly')
  const verdict = healthFromQuota({ status: 'ok', windows: result.windows }, 'ok', 0, 1_000_000)
  assert.equal(verdict.health, 'limited')
  assert.equal(verdict.cooldownUntil, 1_800_000_000_000)
})

test('ollama-cloud 适配器:无 allowance 时降级为普通余额,空响应报 parse', async () => {
  const { fetchFn } = stubFetch({ included: { balance_usd: 3 }, purchased: {} })
  const result = await ollamaCloudAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [{ tier: 'balance', remainingValue: 3, unit: 'usd' }])
  const empty = stubFetch({ included: {}, purchased: {} })
  await assert.rejects(
    () => ollamaCloudAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn: empty.fetchFn }),
    error => error?.kind === 'parse')
  // 本地 Ollama daemon 不是云端余额端点,必须不匹配。
  assert.equal(ollamaCloudAdapter.matches({ provider: 'relay', baseUrl: 'http://localhost:11434/v1' }), false)
  assert.equal(ollamaCloudAdapter.matches({ provider: 'ollama' }), false)
})

test('openkodo 适配器:百分比按百分点原样映射,未知版本或空结构报 parse', async () => {
  const { fetchFn, calls } = stubFetch({
    api_version: 1,
    plan_used_pct: 1.06,
    window_5h_used_pct: 12.5,
    window_7d_used_pct: 3,
    resets_5h_at: '2026-12-09T20:00:00Z',
    resets_7d_at: '2026-12-14T00:00:00Z',
    period_end: '2027-01-01T00:00:00Z',
  })
  const result = await openKodoAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [
    { tier: 'five_hour', usedPercent: 12.5, resetAt: Date.parse('2026-12-09T20:00:00Z') },
    { tier: 'weekly', usedPercent: 3, resetAt: Date.parse('2026-12-14T00:00:00Z') },
    { tier: 'monthly', usedPercent: 1.06, resetAt: Date.parse('2027-01-01T00:00:00Z') },
  ])
  assert.equal(calls[0].url, 'https://api.openkodo.dev/api/plugin/usage')
  const versioned = stubFetch({ api_version: 2, window_5h_used_pct: 5 })
  await assert.rejects(
    () => openKodoAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn: versioned.fetchFn }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
  const empty = stubFetch({ api_version: 1, plan_used_pct: null, window_5h_used_pct: null })
  await assert.rejects(
    () => openKodoAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn: empty.fetchFn }),
    error => error?.kind === 'parse')
  assert.equal(openKodoAdapter.matches({ provider: 'openkodo' }), false)
  assert.equal(openKodoAdapter.matches({ provider: 'relay', baseUrl: 'https://api.openkodo.dev/v1' }), true)
})

test('cline-pass 适配器:percentUsed 已是百分比,跳过未知类型与不可用数值', async () => {
  const { fetchFn, calls } = stubFetch({
    success: true,
    data: {
      limits: [
        { type: 'five_hour', percentUsed: 42.5, resetsAt: '2026-12-09T20:00:00Z' },
        { type: 'weekly', percentUsed: 7, resetsAt: '2026-12-14T00:00:00Z' },
        { type: 'monthly', percentUsed: 0.5, resetsAt: '2027-01-01T00:00:00Z' },
      ],
    },
  })
  const result = await clinePassAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [
    { tier: 'five_hour', usedPercent: 42.5, resetAt: Date.parse('2026-12-09T20:00:00Z') },
    { tier: 'weekly', usedPercent: 7, resetAt: Date.parse('2026-12-14T00:00:00Z') },
    { tier: 'monthly', usedPercent: 0.5, resetAt: Date.parse('2027-01-01T00:00:00Z') },
  ])
  assert.equal(calls[0].url, 'https://api.cline.bot/api/v1/users/me/plan/usage-limits')
  const partial = stubFetch({
    success: true,
    data: {
      limits: [
        { type: 'daily', percentUsed: 99 },
        { type: 'weekly', percentUsed: null },
        { type: 'monthly', percentUsed: '' },
        { type: 'monthly', percentUsed: 12.5 },
      ],
    },
  })
  const partialRes = await clinePassAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn: partial.fetchFn })
  assert.deepEqual(partialRes.windows, [{ tier: 'monthly', usedPercent: 12.5 }])
  const missing = stubFetch({ success: true, data: {} })
  await assert.rejects(
    () => clinePassAdapter.query({ provider: 'relay', apiKey: 'sk-test', fetchFn: missing.fetchFn }),
    error => error?.kind === 'parse' && /missing "data\.limits" array/.test(error.message))
  assert.equal(clinePassAdapter.matches({ provider: 'clinepass' }), false)
  assert.equal(clinePassAdapter.matches({ provider: 'relay', baseUrl: 'https://api.cline.bot/api/v1' }), true)
})

test('moonshot-balance 适配器:国内 CNY / 国际 USD,代理前缀保留,排除 kimi coding', async () => {
  const cn = stubFetch({ code: 0, status: true, data: { available_balance: '88.50' } })
  const cnResult = await moonshotBalanceAdapter.query({ provider: 'moonshot', apiKey: 'sk-test', fetchFn: cn.fetchFn })
  assert.deepEqual(cnResult.windows, [{ tier: 'balance', remainingValue: 88.5, unit: 'cny' }])
  assert.equal(cn.calls[0].url, 'https://api.moonshot.cn/v1/users/me/balance')
  assert.equal(cn.calls[0].init.headers.authorization, 'Bearer sk-test')

  const intl = stubFetch({ data: { available_balance: 12.25 } })
  const intlResult = await moonshotBalanceAdapter.query({
    provider: 'moonshot',
    baseUrl: 'https://api.moonshot.ai/v1',
    apiKey: 'sk-test',
    fetchFn: intl.fetchFn,
  })
  assert.deepEqual(intlResult.windows, [{ tier: 'balance', remainingValue: 12.25, unit: 'usd' }])
  assert.equal(intl.calls[0].url, 'https://api.moonshot.ai/v1/users/me/balance')

  const proxy = stubFetch({ data: { available_balance: 5 } })
  await moonshotBalanceAdapter.query({
    provider: 'moonshot',
    baseUrl: 'https://proxy.example.com/moonshot/v1/',
    apiKey: 'sk-test',
    fetchFn: proxy.fetchFn,
  })
  assert.equal(proxy.calls[0].url, 'https://proxy.example.com/moonshot/v1/users/me/balance')
})

test('moonshot-balance 适配器:错误分类细化且回显密钥被脱敏', async () => {
  for (const [status, kind, reason] of [
    [401, 'auth', 'unauthorized'],
    [403, 'auth', 'forbidden'],
    [429, 'http', 'rate-limited'],
    [500, 'http', 'server-error'],
  ]) {
    const { fetchFn } = stubFetch({}, { status })
    await assert.rejects(
      () => moonshotBalanceAdapter.query({ provider: 'moonshot', apiKey: 'sk-test', fetchFn }),
      error => error?.kind === kind && error?.reason === reason && error?.httpStatus === status)
  }
  const leak = stubFetch({ status: false, message: 'invalid key sk-test' })
  await assert.rejects(
    () => moonshotBalanceAdapter.query({ provider: 'moonshot', apiKey: 'sk-test', fetchFn: leak.fetchFn }),
    error => error?.kind === 'http' && error?.reason === 'provider-error' && !error.message.includes('sk-test'))
  assert.equal(moonshotBalanceAdapter.matches({ provider: 'moonshot' }), true)
  assert.equal(moonshotBalanceAdapter.matches({ provider: 'moonshotai' }), true)
  assert.equal(moonshotBalanceAdapter.matches({ provider: 'kimi-coding' }), false)
  assert.equal(
    moonshotBalanceAdapter.matches({ provider: 'moonshot', baseUrl: 'https://api.kimi.com/coding' }),
    false)
})

test('zhipu-balance 适配器:国内 CNY / 国际 USD,排除 coding plan 路由与路径', async () => {
  const domestic = stubFetch({ data: { availableBalance: '120.75' } })
  const domesticResult = await zhipuBalanceAdapter.query({
    provider: 'zhipu',
    apiKey: 'sk-test',
    fetchFn: domestic.fetchFn,
  })
  assert.deepEqual(domesticResult.windows, [{ tier: 'balance', remainingValue: 120.75, unit: 'cny' }])
  assert.equal(domestic.calls[0].url, 'https://open.bigmodel.cn/api/paas/v4/billing/balance')
  assert.equal(domestic.calls[0].init.headers.authorization, 'Bearer sk-test')

  const intl = stubFetch({ total_balance: 9.5 })
  const intlResult = await zhipuBalanceAdapter.query({
    provider: 'test',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    apiKey: 'sk-test',
    fetchFn: intl.fetchFn,
  })
  assert.deepEqual(intlResult.windows, [{ tier: 'balance', remainingValue: 9.5, unit: 'usd' }])
  assert.equal(intl.calls[0].url, 'https://api.z.ai/api/paas/v4/billing/balance')

  assert.equal(zhipuBalanceAdapter.matches({ provider: 'zhipu' }), true)
  assert.equal(zhipuBalanceAdapter.matches({ provider: 'zai-coding-cn' }), false)
  assert.equal(
    zhipuBalanceAdapter.matches({ provider: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' }),
    false)
  const empty = stubFetch({ data: { level: 'free' } })
  await assert.rejects(
    () => zhipuBalanceAdapter.query({ provider: 'zhipu', apiKey: 'sk-test', fetchFn: empty.fetchFn }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
})

test('mimo 适配器:sk 密钥查余额,tp 密钥与 token-plan 路由查套餐,形状不混用', async () => {
  const balance = stubFetch({ data: { balance: '42.00', currency: 'CNY' } })
  const balanceResult = await mimoAdapter.query({
    provider: 'mimo',
    apiKey: 'sk-mimo-normal',
    fetchFn: balance.fetchFn,
  })
  assert.deepEqual(balanceResult.windows, [{ tier: 'balance', remainingValue: 42, unit: 'cny' }])
  assert.equal(balance.calls[0].url, 'https://api.xiaomimimo.com/v1/balance')

  const plan = stubFetch({
    data: {
      plan: 'Pro',
      limits: [
        { type: '5h', used_percent: 35, reset_at: 1_780_000_000 },
        { type: 'weekly', used_ratio: 0.5, reset_at: '2026-12-31T00:00:00Z' },
      ],
    },
  })
  const planResult = await mimoAdapter.query({
    provider: 'mimo',
    apiKey: 'tp-mimo-plan',
    fetchFn: plan.fetchFn,
  })
  assert.equal(plan.calls[0].url, 'https://token-plan-cn.xiaomimimo.com/v1/quota')
  assert.equal(planResult.planTier, 'Pro')
  assert.deepEqual(planResult.windows, [
    { tier: 'five_hour', usedPercent: 35, resetAt: 1_780_000_000_000 },
    { tier: 'weekly', usedPercent: 50, resetAt: Date.parse('2026-12-31T00:00:00Z') },
  ])

  const byHost = stubFetch({ data: { five_hour: { remainingPercent: 75 } } })
  const byHostResult = await mimoAdapter.query({
    provider: 'custom',
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    apiKey: 'other-key',
    fetchFn: byHost.fetchFn,
  })
  assert.equal(byHost.calls[0].url, 'https://token-plan-cn.xiaomimimo.com/v1/quota')
  assert.deepEqual(byHostResult.windows, [{ tier: 'five_hour', remainingPercent: 75 }])

  // 自定义代理必须保留路径前缀,只剥末尾 /v1。
  const proxy = stubFetch({ data: { balance: '9.00' } })
  const proxyResult = await mimoAdapter.query({
    provider: 'mimo',
    baseUrl: 'https://gw.example/proxy/v1',
    apiKey: 'sk-mimo-proxy',
    fetchFn: proxy.fetchFn,
  })
  assert.equal(proxy.calls[0].url, 'https://gw.example/proxy/v1/balance')
  assert.deepEqual(proxyResult.windows, [{ tier: 'balance', remainingValue: 9, unit: 'cny' }])

  const mixed = stubFetch({ data: { limits: [{ type: '5h', used_percent: 10 }] } })
  await assert.rejects(
    () => mimoAdapter.query({ provider: 'mimo', apiKey: 'sk-mimo', fetchFn: mixed.fetchFn }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
  assert.equal(mimoAdapter.matches({ provider: 'mimo-token-plan' }), true)
  assert.equal(mimoAdapter.matches({ provider: 'custom', baseUrl: 'https://api.xiaomimimo.com/v1' }), true)
})

test('stepfun 适配器:读取 CNY 余额并保留代理前缀,错误分类细化', async () => {
  const { fetchFn, calls } = stubFetch({ balance: '66.6' })
  const result = await stepfunAdapter.query({ provider: 'stepfun', apiKey: 'sk-test', fetchFn })
  assert.deepEqual(result.windows, [{ tier: 'balance', remainingValue: 66.6, unit: 'cny' }])
  assert.equal(calls[0].url, 'https://api.stepfun.com/v1/balance')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')

  const nested = stubFetch({ data: { available_balance: 15 } })
  const nestedResult = await stepfunAdapter.query({
    provider: 'custom',
    baseUrl: 'https://proxy.example.com/step/v1',
    apiKey: 'sk-test',
    fetchFn: nested.fetchFn,
  })
  assert.deepEqual(nestedResult.windows, [{ tier: 'balance', remainingValue: 15, unit: 'cny' }])
  assert.equal(nested.calls[0].url, 'https://proxy.example.com/step/v1/balance')

  const err = stubFetch({}, { status: 429 })
  await assert.rejects(
    () => stepfunAdapter.query({ provider: 'stepfun', apiKey: 'sk-test', fetchFn: err.fetchFn }),
    error => error?.kind === 'http' && error?.reason === 'rate-limited' && error?.httpStatus === 429)
  const bad = stubFetch({ data: {} })
  await assert.rejects(
    () => stepfunAdapter.query({ provider: 'stepfun', apiKey: 'sk-test', fetchFn: bad.fetchFn }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
  assert.equal(stepfunAdapter.matches({ provider: 'stepfun' }), true)
  assert.equal(stepfunAdapter.matches({ provider: 'custom', baseUrl: 'https://proxy.example.com/v1' }), false)
})

test('sub2api 适配器:解析限流窗口、订阅周期、每日用量与钱包余额', async () => {
  const { fetchFn, calls } = stubFetch({
    plan: 'Plus',
    five_hour: { used: 30, limit: 100, reset_at: 1_780_000_000 },
    daily_usage: 5,
    daily_limit: 20,
    weekly: { used_percent: 45, reset_at: 1_780_500_000 },
    subscription: { monthly: { used: 10, limit: 50 } },
    balance: '18.25',
    currency: 'USD',
  })
  const result = await sub2apiAdapter.query({
    provider: 'my-sub2api',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(calls[0].url, 'https://relay.example.com/v1/usage')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  assert.equal(result.planTier, 'Plus')
  assert.deepEqual(result.windows, [
    { tier: 'five_hour', usedPercent: 30, resetAt: 1_780_000_000_000 },
    { tier: 'weekly', usedPercent: 45, resetAt: 1_780_500_000_000 },
    { tier: 'monthly', usedPercent: 20 },
    { tier: 'other', name: 'Daily', usedPercent: 25 },
    { tier: 'balance', remainingValue: 18.25, unit: 'usd' },
  ])
  // 反向代理部署在子路径下时必须保留前缀,不能打到同域根路径。
  const nested = stubFetch({ balance: '5.00' })
  const nestedResult = await sub2apiAdapter.query({
    provider: 'sub2api',
    baseUrl: 'https://relay.example.com/tenant/sub2api/v1',
    apiKey: 'sk-test',
    fetchFn: nested.fetchFn,
  })
  assert.equal(nested.calls[0].url, 'https://relay.example.com/tenant/sub2api/v1/usage')
  assert.deepEqual(nestedResult.windows, [{ tier: 'balance', remainingValue: 5, unit: 'usd' }])
  const missingBase = stubFetch({ balance: 10 })
  await assert.rejects(
    () => sub2apiAdapter.query({ provider: 'sub2api', apiKey: 'sk-test', fetchFn: missingBase.fetchFn }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
  const empty = stubFetch({ ok: true })
  await assert.rejects(
    () => sub2apiAdapter.query({
      provider: 'sub2api',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test',
      fetchFn: empty.fetchFn,
    }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
  assert.equal(sub2apiAdapter.matches({ provider: 'my-Sub2API-relay' }), true)
  assert.equal(
    sub2apiAdapter.matches({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }),
    false)
})

test('new-api 适配器:500000 配额单位折 1 美元,保留代理前缀,支持不限额度', async () => {
  const { fetchFn, calls } = stubFetch({
    code: true,
    message: 'ok',
    data: {
      total_granted: 10_000_000,
      total_used: 2_500_000,
      total_available: 7_500_000,
      unlimited_quota: false,
      expires_at: 1_800_000_000,
    },
  })
  const result = await newApiAdapter.query({
    provider: 'my-new-api',
    baseUrl: 'https://relay.example.com/proxy/v1/',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(calls[0].url, 'https://relay.example.com/proxy/api/usage/token/')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  assert.deepEqual(result.windows, [{
    tier: 'balance',
    remainingValue: 15,
    maxValue: 20,
    usedPercent: 25,
    unit: 'usd',
    resetAt: 1_800_000_000_000,
  }])

  const unlimited = stubFetch({
    data: { unlimited_quota: true, total_used: 1_250_000, total_available: 0, expires_at: 0 },
  })
  const unlimitedResult = await newApiAdapter.query({
    provider: 'new-api',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
    fetchFn: unlimited.fetchFn,
  })
  assert.deepEqual(unlimitedResult.windows, [{ tier: 'other', name: 'Unlimited (Used $2.50)' }])
  assert.equal(unlimitedResult.windows[0].remainingValue, undefined)
  assert.equal(unlimitedResult.windows[0].usedPercent, undefined)

  const bad = stubFetch({ data: { unlimited_quota: false } })
  await assert.rejects(
    () => newApiAdapter.query({
      provider: 'new-api',
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-test',
      fetchFn: bad.fetchFn,
    }),
    error => error?.kind === 'parse' && error?.reason === 'unexpected-shape')
  for (const provider of ['newapi', 'new-api', 'my-OneAPI', 'one-api-relay', 'voapi']) {
    assert.equal(newApiAdapter.matches({ provider }), true)
  }
  assert.equal(newApiAdapter.matches({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }), false)
})

test('probeKey 透传新增错误原因字段,429 判为限流退避', async () => {
  const realFetch = globalThis.fetch
  const { fetchFn } = stubFetch({}, { status: 429 })
  globalThis.fetch = fetchFn
  try {
    const ctx = { credentials: { async resolve() { return { value: 'sk-test' } } } }
    const payload = await probeKey(
      ctx,
      { provider: 'relay' },
      { id: 'k1', ref: 'R' },
      { baseURL: 'https://api.siliconflow.cn/v1' },
      new Map(),
      new Map(),
      true,
    )
    assert.equal(payload.status, 'error')
    assert.deepEqual(payload.error, {
      kind: 'http',
      message: 'HTTP 429',
      reason: 'rate-limited',
      httpStatus: 429,
    })
    const verdict = healthFromQuota(payload, 'ok', 0, 1_000_000)
    assert.equal(verdict.health, 'limited')
    assert.ok(verdict.level >= 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('probeKey:智谱标准按量 baseURL 实际请求余额端点而非 coding 监控端点', async () => {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return { ok: true, status: 200, json: async () => ({ data: { availableBalance: '8.00' } }) }
  }
  try {
    const ctx = { credentials: { async resolve() { return { value: 'sk-test' } } } }
    const payload = await probeKey(
      ctx,
      { provider: 'zhipu' },
      { id: 'k1', ref: 'R' },
      { baseURL: 'https://open.bigmodel.cn/api/paas/v4' },
      new Map(),
      new Map(),
      true,
    )
    assert.equal(payload.status, 'ok')
    assert.equal(payload.adapterId, 'zhipu-balance')
    assert.equal(calls[0], 'https://open.bigmodel.cn/api/paas/v4/billing/balance')
    assert.deepEqual(payload.windows, [{ tier: 'balance', remainingValue: 8, unit: 'cny' }])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('probeKey:providerCode 回显密钥被脱敏,超长文本被截断', async () => {
  const realFetch = globalThis.fetch
  let body = { success: false, msg: 'failed', code: 'sk-super-secret' }
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => body })
  try {
    const ctx = { credentials: { async resolve() { return { value: 'sk-super-secret' } } } }
    let payload = await probeKey(
      ctx, { provider: 'zhipu' }, { id: 'k1', ref: 'R' }, undefined,
      new Map(), new Map(), true,
    )
    assert.equal(payload.status, 'error')
    assert.equal(payload.error.providerCode, '***')
    assert.ok(!JSON.stringify(payload).includes('sk-super-secret'))

    body = { success: false, msg: 'failed', code: 'x'.repeat(500) }
    payload = await probeKey(
      ctx, { provider: 'zhipu' }, { id: 'k1', ref: 'R' }, undefined,
      new Map(), new Map(), true,
    )
    assert.equal(payload.status, 'error')
    assert.equal(payload.error.providerCode.length, 80)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('http:响应头到达后读取 body 超时归为 network/timeout', async () => {
  const timeoutError = new Error('body timeout')
  timeoutError.name = 'TimeoutError'
  const fetchFn = async () => ({
    ok: true, status: 200, json: async () => { throw timeoutError },
  })
  await assert.rejects(
    () => stepfunAdapter.query({ provider: 'stepfun', apiKey: 'sk-test', fetchFn }),
    error => error?.kind === 'network' && error?.reason === 'timeout' && /body timeout/.test(error.message))
})

test('deepseek-balance 适配器:官方 /beta 路径归平台根,代理前缀保留并剥已知后缀', async () => {
  const body = { balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] }
  const official = stubFetch(body)
  await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    baseUrl: 'https://api.deepseek.com/beta',
    apiKey: 'sk-test',
    fetchFn: official.fetchFn,
  })
  assert.equal(official.calls[0].url, 'https://api.deepseek.com/user/balance')

  const proxy = stubFetch(body)
  await deepseekBalanceAdapter.query({
    provider: 'deepseek-official',
    baseUrl: 'https://gw.example/deepseek/anthropic',
    apiKey: 'sk-test',
    fetchFn: proxy.fetchFn,
  })
  assert.equal(proxy.calls[0].url, 'https://gw.example/deepseek/user/balance')
})

test('command-code 适配器:credits 与 subscriptions 并发发起', async () => {
  const respond = body => ({ ok: true, status: 200, json: async () => body })
  const calls = []
  let concurrencyChecks = 0
  const fetchFn = async (url) => {
    const text = String(url)
    calls.push(text)
    if (text.includes('/alpha/whoami')) return respond({ org: { id: 'org-1' } })
    if (text.includes('/alpha/billing/credits')) {
      // 让出一个微任务再检查:并发实现里 subscriptions 在同一轮同步发起,
      // 此时已经被记录;串行实现要等 credits 返回后才发 subscriptions,
      // 会在这里直接抛错,不依赖任何墙钟超时。
      await Promise.resolve()
      if (!calls.some(item => item.includes('/alpha/billing/subscriptions'))) {
        throw new Error('subscriptions 未与 credits 并发发起')
      }
      concurrencyChecks += 1
      return respond({ credits: { monthlyCredits: 100, purchasedCredits: 0, freeCredits: 0 } })
    }
    if (text.includes('/alpha/billing/subscriptions')) {
      return respond({ data: { planId: 'individual-pro', currentPeriodEnd: '2026-12-31T00:00:00Z' } })
    }
    if (text.includes('/alpha/usage/summary')) return respond({ totalCost: 50 })
    throw new Error(`unexpected url ${url}`)
  }
  const result = await commandCodeAdapter.query({
    provider: 'relay',
    baseUrl: 'https://api.commandcode.ai/v1',
    apiKey: 'sk-test',
    fetchFn,
  })
  assert.equal(concurrencyChecks, 1)
  assert.equal(result.planTier, 'Pro')
  assert.ok(calls.some(url => url.includes('/alpha/billing/credits') && url.includes('orgId=org-1')))
  assert.ok(calls.some(url => url.includes('/alpha/billing/subscriptions') && url.includes('orgId=org-1')))
  assert.equal(result.windows.length, 1)
  assert.equal(result.windows[0].tier, 'monthly')
})

test('command-code 适配器:credits 或 subscriptions 失败时原错误向上抛', async () => {
  for (const failPath of ['/alpha/billing/credits', '/alpha/billing/subscriptions']) {
    const fetchFn = async (url) => {
      const text = String(url)
      if (text.includes('/alpha/whoami')) return { ok: true, status: 200, json: async () => ({}) }
      if (text.includes(failPath)) throw new Error(`boom ${failPath}`)
      return { ok: true, status: 200, json: async () => ({ credits: {}, totalCost: 0 }) }
    }
    await assert.rejects(
      () => commandCodeAdapter.query({
        provider: 'relay',
        baseUrl: 'https://api.commandcode.ai/v1',
        apiKey: 'sk-test',
        fetchFn,
      }),
      error => error?.kind === 'network' && error.message.includes('boom'))
  }
})

test('客户端配额展示模型:混合钱包、带比例余额、Unlimited 与边界值', async () => {
  const source = (await readFile(new URL('./client.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
  const extract = (name) => {
    const start = source.indexOf(`    function ${name}(`)
    assert.notEqual(start, -1, `client.js 缺少 ${name}`)
    const end = source.indexOf('\n    }\n', start)
    assert.notEqual(end, -1, `${name} 函数体未闭合`)
    return source.slice(start, end + '\n    }'.length)
  }
  const factory = new Function(
    `${extract('windowDisplayOf')}\n${extract('quotaDisplayOf')}\n${extract('balanceWindowOf')}\n`
    + 'return { windowDisplayOf, quotaDisplayOf, balanceWindowOf }')
  const { windowDisplayOf, quotaDisplayOf, balanceWindowOf } = factory()
  const displayOf = windows => quotaDisplayOf({ status: 'ok', windows })
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≉ ${expected}`)

  // 1) ollama-cloud 真实混合形状:月度 72.5/100 + 已购余额 0。
  //    主展示与行内金额都必须选月度 allowance,不能选 0 的已购余额。
  const mixed = displayOf([
    { tier: 'monthly', remainingValue: 72.5, maxValue: 100, unit: 'usd' },
    { tier: 'balance', remainingValue: 0, unit: 'usd' },
  ])
  close(mixed.primary.ratio, 72.5)
  assert.equal(mixed.primary.pureBalance, false)
  assert.equal(mixed.primary.amount.value, 72.5)
  assert.deepEqual(
    balanceWindowOf({ status: 'ok', windows: [
      { tier: 'monthly', remainingValue: 72.5, maxValue: 100, unit: 'usd' },
      { tier: 'balance', remainingValue: 0, unit: 'usd' },
    ] }),
    { value: 72.5, unit: 'usd', available: undefined })

  // 2) 反向:月度归零但已购余额还有 25 美元 → 主展示切到可用余额,不显示余额不足。
  const reverse = displayOf([
    { tier: 'monthly', remainingValue: 0, maxValue: 100, unit: 'usd' },
    { tier: 'balance', remainingValue: 25, unit: 'usd' },
  ])
  assert.equal(reverse.primary.pureBalance, true)
  assert.equal(reverse.primary.amount.value, 25)
  assert.deepEqual(
    balanceWindowOf({ status: 'ok', windows: [
      { tier: 'monthly', remainingValue: 0, maxValue: 100, unit: 'usd' },
      { tier: 'balance', remainingValue: 25, unit: 'usd' },
    ] }),
    { value: 25, unit: 'usd', available: undefined })

  // 3) 单独的 1/100 月度窗口按 1% 画环,不能当成纯余额画满圈。
  const low = displayOf([{ tier: 'monthly', remainingValue: 1, maxValue: 100, unit: 'usd' }])
  assert.equal(low.primary.pureBalance, false)
  close(low.primary.ratio, 1)
  close(low.primary.amount.value, 1)

  // 4) new-api 余额窗口带 usedPercent/maxValue:保留比例、金额与耗尽态。
  const newApi = displayOf([
    { tier: 'balance', remainingValue: 15, maxValue: 20, usedPercent: 25, unit: 'usd', resetAt: 123 },
  ])
  assert.equal(newApi.primary.pureBalance, false)
  close(newApi.primary.ratio, 75)
  assert.equal(newApi.primary.amount.value, 15)
  const exhaustedBalance = windowDisplayOf({ tier: 'balance', remainingValue: 5, maxValue: 20, usedPercent: 100, unit: 'usd' })
  assert.equal(exhaustedBalance.empty, true)
  assert.equal(exhaustedBalance.ratio, 0)

  // 5) Unlimited:成功但没有数值比例的窗口仍选出名称作为主展示,不是 loading;
  //    行内金额标签返回 undefined,不伪造 0 余额。
  const unlimitedPayload = { status: 'ok', windows: [{ tier: 'other', name: 'Unlimited (Used $2.50)' }] }
  const unlimited = quotaDisplayOf(unlimitedPayload)
  assert.equal(unlimited.primary.name, 'Unlimited (Used $2.50)')
  assert.equal(unlimited.primary.ratio, undefined)
  assert.equal(unlimited.primary.amount, undefined)
  assert.equal(balanceWindowOf(unlimitedPayload), undefined)

  // 6) 百分比套餐窗口优先作圆环主展示,余额仍供行内金额标签使用。
  const subPayload = {
    status: 'ok',
    windows: [{ tier: 'five_hour', usedPercent: 30 }, { tier: 'balance', remainingValue: 18, unit: 'usd' }],
  }
  const sub = quotaDisplayOf(subPayload)
  close(sub.primary.ratio, 70)
  assert.equal(sub.primary.index, 0)
  assert.equal(balanceWindowOf(subPayload).value, 18)

  // 7) 百分比窗口耗尽时,即便钱包还有钱,健康判定也是 limited;主展示红色 0% 对齐状态。
  const limited = displayOf([
    { tier: 'five_hour', usedPercent: 100, resetAt: 1 },
    { tier: 'balance', remainingValue: 25, unit: 'usd' },
  ])
  assert.equal(limited.primary.index, 0)
  assert.equal(limited.primary.ratio, 0)

  // 8) 边界截断与纯余额 available=false 语义。
  assert.equal(windowDisplayOf({ usedPercent: -20 }).ratio, 100)
  assert.equal(windowDisplayOf({ usedPercent: 150 }).ratio, 0)
  assert.equal(windowDisplayOf({ remainingPercent: 140 }).ratio, 100)
  assert.equal(windowDisplayOf({ remainingValue: 120, maxValue: 100 }).ratio, 100)
  const unavailable = windowDisplayOf({ tier: 'balance', remainingValue: 5, available: false, unit: 'usd' })
  assert.equal(unavailable.empty, true)
  assert.equal(unavailable.pureBalance, true)

  // 组件接线护栏:圆环与明细都必须消费同一份 quotaDisplayOf 模型,
  // 且成功但无数值的窗口标题不能回落到"加载中"。
  assert.match(source, /const display = quotaDisplayOf\(payload\)/)
  assert.match(source, /primary\?\.name \?\? props\.t\('quota'\)/)
  assert.match(source, /\(display\?\.windows \?\? \[\]\)\.map/)
})
