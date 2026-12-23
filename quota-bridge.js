/**
 * 密钥余额探测桥:把移植自 @laoyuehanni/dsh-token-usage 的 quota 适配器
 * 接到本插件的密钥池上。
 *
 * 与原插件的差异:凭据不再走"provider → 环境/凭据存储"链,而是直接用
 * 池内每把密钥的值探测;baseURL 读供应商 profile,缺省回退目录目录端点。
 * 带 TTL 缓存;同一供应商的后台探测由宿主串行调度(厂商用量端点按 IP 限流),不同供应商可并发。
 */
import { resolveQuotaAdapter } from './quota/registry.js'
import { withCatalogBaseUrl } from './quota/credentials.js'
import { QuotaQueryError } from './quota/types.js'
import { hitValue, redactSecret } from './core.js'

/** ok 结果缓存时长:仅防御手速极快的连续刷新,后台节奏由配置驱动。 */
const CACHE_TTL_MS = 60_000
/** 单次查询超时:额度端点都很小,再慢就是死了。 */
const QUERY_TIMEOUT_MS = 10_000
/** AbortSignal.timeout 的上界。超过 2^31-1 时 Node 不抛错,只把超时静默
 * 截成 1 毫秒——那会让每一把好密钥都立刻 abort 并被标成异常,比抛错更难查。 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1
/** 上游新增的错误原因枚举白名单:只透传已知值,第三方异常形状不能污染负载。 */
const QUOTA_ERROR_REASONS = new Set([
  'missing-credential', 'signed-out', 'unauthorized', 'forbidden', 'rate-limited',
  'endpoint-not-found', 'server-error', 'provider-error', 'timeout', 'unreachable',
  'account-service-failed', 'invalid-json', 'unexpected-shape', 'internal',
])
/** providerCode 可能被上游回显任意文本:与 message 同样脱敏并限制长度。 */
const MAX_PROVIDER_CODE_LENGTH = 80

/** 探测结果负载的公共壳。 */
function payloadOf(status, extra = {}) {
  return { status, fetchedAt: Date.now(), ...extra }
}

/**
 * 解析一次查询的超时预算。
 *
 * 适配器可以声明 `queryTimeoutMs` 抬高自己的预算——中转型网关(magpie)
 * 要扇出到多个上游,正常的 12 秒响应在 10 秒的死线里会被误判成探测失败,
 * 进而可能把一把好密钥标记成异常。之前这里写死 QUERY_TIMEOUT_MS,
 * 适配器的声明形同虚设。
 *
 * 声明值只在是"有限正整数"时才采信。其它形状都不能构成有效超时:
 * 0 与负数让 AbortSignal.timeout 立刻超时,小数让 Node 抛 RangeError,
 * 超过 2^31-1 被静默截成 1 毫秒,NaN/Infinity/字符串/Number 对象无法比较。
 * 全部回落到默认值,不让一个脏常量污染整池密钥的判定。
 *
 * @param adapter 适配器(可能未声明 queryTimeoutMs)
 * @param fallback 默认死线,毫秒;本身也必须是有限正整数
 * @returns 实际使用的超时,毫秒
 */
export function queryTimeoutOf(adapter, fallback = QUERY_TIMEOUT_MS) {
  // fallback 由调用方传入,同样需要校验:否则"回落"会把非法值原样传下去。
  const safeFallback = Number.isInteger(fallback) && fallback > 0
    ? Math.min(fallback, MAX_TIMEOUT_MS)
    : QUERY_TIMEOUT_MS
  const declared = adapter?.queryTimeoutMs
  if (typeof declared !== 'number' || !Number.isInteger(declared) || declared <= 0) {
    return safeFallback
  }
  return Math.min(declared, MAX_TIMEOUT_MS)
}

/**
 * 探测一把密钥的余额。
 *
 * @param ctx 宿主上下文(用 credentials.resolve 读池内值)
 * @param record 供应商纳管记录
 * @param key 池内密钥记录
 * @param profile 供应商 settings profile({ baseURL? })
 * @param cache Map<cacheKey, payload> 由调用方持有;本函数只读缓存,成功结果由有权提交的调用方写回
 * @param inflight Map<cacheKey, Promise> 去重
 * @param force true 时绕过 TTL 缓存强制探测(后台轮与手动刷新用)
 */
export async function probeKey(ctx, record, key, profile, cache, inflight, force = false) {
  const cacheKey = `${record.provider}\u0000${key.id}`
  if (!force) {
    const cached = cache.get(cacheKey)
    if (cached !== undefined && cached.status === 'ok' && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return cached
    }
  }
  const running = inflight.get(cacheKey)
  if (running !== undefined) return running
  const query = (async () => {
    // apiKey 必须在 try 外声明:catch 里要用它做脱敏,
    // 若只在 try 内用 const 声明,catch 作用域拿不到它,脱敏会静默失效。
    let apiKey
    try {
      apiKey = hitValue(await ctx.credentials.resolve(key.ref))
      if (apiKey === undefined) {
        return payloadOf('error', { provider: record.provider, keyId: key.id, error: { kind: 'no-credential', message: '密钥值不可读' } })
      }
      const resolved = withCatalogBaseUrl(record.provider, {
        ...(typeof profile?.baseURL === 'string' && profile.baseURL !== '' ? { baseUrl: profile.baseURL } : {}),
      })
      const adapter = resolveQuotaAdapter({ provider: record.provider, ...(resolved.baseUrl !== undefined ? { baseUrl: resolved.baseUrl } : {}) })
      if (adapter === undefined) {
        return payloadOf('unsupported', { provider: record.provider, keyId: key.id })
      }
      const result = await adapter.query({
        provider: record.provider,
        ...(resolved.baseUrl !== undefined ? { baseUrl: resolved.baseUrl } : {}),
        apiKey,
        signal: AbortSignal.timeout(queryTimeoutOf(adapter)),
        fetchFn: globalThis.fetch,
      })
      const payload = payloadOf('ok', {
        provider: record.provider,
        keyId: key.id,
        adapterId: adapter.id,
        ...(result.planTier !== undefined ? { planTier: result.planTier } : {}),
        windows: result.windows,
      })
      return payload
    } catch (error) {
      // 错误消息会进 HTTP 响应与落盘快照:脱掉密钥片段并截断,
      // 不让第三方适配器的原文成为泄露通道(审查 P2-4)。
      const message = redactSecret(error?.message ?? String(error), apiKey).slice(0, 300)
      // 上游 12 月新增的细化故障字段(reason/httpStatus/providerCode)随负载
      // 透传,供排查与后续提示使用;老负载没有这些字段时保持原形状。
      // 第三方返回的任何字符串都按不可信输入处理:reason 白名单、status 整数范围、
      // providerCode 脱敏 + 截断,避免它绕过 message 的泄露防线。
      const reason = typeof error?.reason === 'string' && QUOTA_ERROR_REASONS.has(error.reason)
        ? error.reason
        : undefined
      const httpStatus = Number.isInteger(error?.httpStatus) && error.httpStatus > 0 && error.httpStatus < 1000
        ? error.httpStatus
        : undefined
      const rawCode = error?.providerCode
      const providerCode = typeof rawCode === 'number' && Number.isFinite(rawCode)
        ? rawCode
        : typeof rawCode === 'string' && rawCode !== ''
          ? redactSecret(rawCode, apiKey).slice(0, MAX_PROVIDER_CODE_LENGTH)
          : undefined
      const errorPayload = error instanceof QuotaQueryError
        ? {
            kind: error.kind,
            message,
            ...(reason !== undefined ? { reason } : {}),
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            ...(providerCode !== undefined ? { providerCode } : {}),
          }
        : { kind: 'parse', message }
      return payloadOf('error', {
        provider: record.provider,
        keyId: key.id,
        error: errorPayload,
      })
    }
  })()
  inflight.set(cacheKey, query)
  try {
    return await query
  } finally {
    // 恢复备份会主动清空在途表以废弃旧凭据的 Promise;旧 Promise 稍后结束时,
    // 只有它仍是当前登记项才能删除,避免误删同 key 的新代次请求。
    if (inflight.get(cacheKey) === query) inflight.delete(cacheKey)
  }
}
