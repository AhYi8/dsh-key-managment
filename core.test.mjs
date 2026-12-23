/** core.js 的单测,使用 Node 内置 test runner(node --test)。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  classifyStreamFailure,
  digestOf,
  findKeyByDigest,
  healthFromQuota,
  hitValue,
  isFallbackFailureChunk,
  isStreamContentChunk,
  mergeRuntimeState,
  newProviderRecord,
  nextAlias,
  normalizeState,
  normalizeProbeQueues,
  parseAction,
  buildProbeQueue,
  pickProbeTarget,
  pruneProbeQueue,
  pickNextKeyId,
  requeueProbe,
  restoreProbeQueue,
  projectProvider,
  QUOTA_COOLDOWN_MS,
  BALANCE_COOLDOWN_MS,
  BALANCE_COOLDOWN_REASON,
  isSelectable,
  isProbeEligible,
  defaultProbeWhileLimited,
  probeWhileLimitedOf,
  BALANCE_ADAPTER_IDS,
  redactSecret,
  settleKeyHealth,
  sortViewKeys,
  tailOf,
  validateAlias,
  validateKeyValue,
  validateProbeConfig,
} from './core.js'

test('validateKeyValue 拒绝空值与超长值', () => {
  assert.notEqual(validateKeyValue('  '), null)
  assert.notEqual(validateKeyValue(undefined), null)
  assert.notEqual(validateKeyValue(123), null)
  assert.equal(validateKeyValue('sk-abc'), null)
  assert.notEqual(validateKeyValue('x'.repeat(5000)), null)
})

test('validateAlias 只拒绝非法类型与超长', () => {
  assert.equal(validateAlias(undefined), null)
  assert.equal(validateAlias(''), null)
  assert.equal(validateAlias('我的主力 Key'), null)
  assert.notEqual(validateAlias(42), null)
  assert.notEqual(validateAlias('x'.repeat(81)), null)
})

test('nextAlias 基于历史最大编号自增,不受中间删除影响', () => {
  assert.equal(nextAlias([]), 'Key_1')
  assert.equal(nextAlias([{ alias: 'Key_1' }, { alias: 'Key_3' }]), 'Key_4')
  assert.equal(nextAlias([{ alias: '我的别名' }]), 'Key_1')
})

test('tailOf 只保留末 4 位', () => {
  assert.equal(tailOf('sk-abcdef'), 'cdef')
  assert.equal(tailOf('abc'), 'abc')
})

test('findKeyByDigest 按值摘要定位池内密钥', () => {
  const record = newProviderRecord('sub2api', 'Sub2API', 'llm-pi-ai', 'SUB2API_API_KEY')
  record.keys = [
    { id: 'k1', alias: 'Key_1', ref: 'REF_A', createdAt: 1, lastUsedAt: 0 },
    { id: 'k2', alias: 'Key_2', ref: 'REF_B', createdAt: 2, lastUsedAt: 0 },
  ]
  const digests = new Map([
    ['REF_A', digestOf('aaa')],
    ['REF_B', digestOf('bbb')],
  ])
  assert.equal(findKeyByDigest(record, digests, digestOf('bbb'))?.id, 'k2')
  assert.equal(findKeyByDigest(record, digests, digestOf('ccc')), undefined)
  assert.equal(findKeyByDigest(record, digests, undefined), undefined)
})

test('projectProvider 标注生效密钥、未知密钥与值缺失', () => {
  const record = newProviderRecord('temp', 'Temp', 'llm-pi-ai', 'TEMP_API_KEY')
  record.keys = [
    { id: 'k1', alias: 'Key_1', ref: 'REF_A', createdAt: 1, lastUsedAt: 0 },
    { id: 'k2', alias: 'Key_2', ref: 'REF_B', createdAt: 2, lastUsedAt: 0 },
  ]
  const digests = new Map([['REF_A', digestOf('aaa')]])
  // 原引用值与 Key_1 一致 → 生效密钥是 k1;REF_B 读不到 → 值缺失。
  let view = projectProvider(record, digests, { digest: digestOf('aaa'), tail: tailOf('aaa') })
  assert.equal(view.activeKeyId, 'k1')
  assert.equal(view.unknown, null)
  // 两把都还是 unknown(未探测)→ 同属非有效组,顺序仍是池内原序。
  assert.deepEqual(view.keys.map(key => key.id), ['k1', 'k2'])
  assert.equal(view.keys.find(key => key.id === 'k2')?.valueMissing, true)

  // 原引用值不在池内 → unknown 带尾号,供一键纳管。
  view = projectProvider(record, digests, { digest: digestOf('zzz'), tail: tailOf('zzz') })
  assert.equal(view.unknown.tail, tailOf('zzz'))

  // 原引用无值 → 不标记未知。
  view = projectProvider(record, digests, null)
  assert.equal(view.unknown, null)

  // 渠道级开关的投影:生效值走 probeWhileLimitedOf,并带上是否支持探测。
  // 界面用 quotaSupported === false 决定隐藏开关,用错了会让不支持探测的
  // 渠道也长出开关,点了必然失败。
  const balanceView = projectProvider(record, digests, null, 'deepseek-balance')
  assert.equal(balanceView.probeWhileLimited, true)
  assert.equal(balanceView.quotaSupported, true)
  const unsupported = projectProvider(record, digests, null, undefined)
  assert.equal(unsupported.probeWhileLimited, false)
  assert.equal(unsupported.quotaSupported, false)
  // 显式设置优先于适配器默认。
  record.probeWhileLimited = false
  assert.equal(projectProvider(record, digests, null, 'deepseek-balance').probeWhileLimited, false)
  record.probeWhileLimited = true
  assert.equal(projectProvider(record, digests, null, 'zhipu-coding-plan').probeWhileLimited, true)
  record.probeWhileLimited = undefined
})

test('sortViewKeys 把有效密钥排最前,生效密钥在有效组内优先', () => {
  // 池内顺序:无效 → 冷却中限流 → 生效(ok) → 未知 → 冷却已过的限流。
  const keys = [
    { id: 'invalid', valueMissing: false, health: 'invalid', limited: false },
    { id: 'cooling', valueMissing: false, health: 'limited', limited: true },
    { id: 'active', valueMissing: false, health: 'ok', limited: false },
    { id: 'unknown', valueMissing: false, health: 'unknown', limited: false },
    { id: 'recovered', valueMissing: false, health: 'limited', limited: false },
    { id: 'missing', valueMissing: true, health: 'ok', limited: false },
  ]
  const sorted = sortViewKeys(keys, 'active').map(key => key.id)
  // 有效组:生效密钥优先,其余按池内原顺序(recovered 冷却已过 → 有效;
  // missing 值缺失 → 不算有效)。
  assert.deepEqual(sorted, ['active', 'recovered', 'invalid', 'cooling', 'unknown', 'missing'])
  // 入参不被就地修改:池内存储顺序不能被动过(轮换游标依赖它)。
  assert.deepEqual(keys.map(key => key.id),
    ['invalid', 'cooling', 'active', 'unknown', 'recovered', 'missing'])
})

test('sortViewKeys 生效密钥在有效组内提到第一位,即使它在池内靠后', () => {
  // 上一条用例里生效密钥在池内本就排在有效组首位,顺序"碰巧正确",
  // 删掉"生效优先"的比较分支也照样通过——区分不出实现有没有做这件事。
  // 这里让生效密钥必须是池内**最后一个**有效密钥,并保证有效组有多把,
  // 使"生效优先"与"组内保持原序"两个要求互相可区分。
  const keys = [
    { id: 'ok1', valueMissing: false, health: 'ok', limited: false },
    { id: 'bad', valueMissing: false, health: 'invalid', limited: false },
    { id: 'ok2', valueMissing: false, health: 'ok', limited: false },
    { id: 'active', valueMissing: false, health: 'ok', limited: false },
  ]
  assert.deepEqual(sortViewKeys(keys, 'active').map(key => key.id),
    ['active', 'ok1', 'ok2', 'bad'])
  // 同一份输入换成别把密钥生效:有效组内按池内原序,不做其它重排。
  assert.deepEqual(sortViewKeys(keys, 'ok1').map(key => key.id),
    ['ok1', 'ok2', 'active', 'bad'])
})

test('sortViewKeys 同组内保持池内原顺序', () => {
  // 全为同一状态时只保留原序:任何"倒序/按 id 字典序"的实现都会被这里抓住。
  const keys = [
    { id: 'c', valueMissing: false, health: 'ok', limited: false },
    { id: 'a', valueMissing: false, health: 'ok', limited: false },
    { id: 'b', valueMissing: false, health: 'ok', limited: false },
  ]
  assert.deepEqual(sortViewKeys(keys, null).map(key => key.id), ['c', 'a', 'b'])
})

test('sortViewKeys 无生效密钥/空列表时不报错', () => {
  assert.deepEqual(sortViewKeys([], 'x'), [])
  const keys = [
    { id: 'a', valueMissing: false, health: 'invalid', limited: false },
    { id: 'b', valueMissing: false, health: 'ok', limited: false },
  ]
  // activeKeyId 为 null:仅按有效性分组。
  assert.deepEqual(sortViewKeys(keys, null).map(key => key.id), ['b', 'a'])
  // activeKeyId 指向池内不存在的 id:同 null,不置顶任何一把。
  assert.deepEqual(sortViewKeys(keys, 'nope').map(key => key.id), ['b', 'a'])
})

test('sortViewKeys 生效密钥在非有效组内不置顶', () => {
  // 回归:比较器曾对"是否生效"无条件生效,导致无效的生效密钥
  // 被从原始位置抽出、插到非有效组队首,打乱"其余保持池内原顺序"。
  const keys = [
    { id: 'i1', valueMissing: false, health: 'invalid', limited: false },
    { id: 'i2', valueMissing: false, health: 'invalid', limited: false },
    { id: 'active-invalid', valueMissing: false, health: 'invalid', limited: false },
    { id: 'ok1', valueMissing: false, health: 'ok', limited: false },
  ]
  assert.deepEqual(sortViewKeys(keys, 'active-invalid').map(key => key.id),
    ['ok1', 'i1', 'i2', 'active-invalid'])
})

test('sortViewKeys 对非法健康值按"非有效"沉底', () => {
  // 白名单口径:只有 ok / 冷却已到期的 limited 算有效;
  // 未知取值与缺字段一律沉底,避免把来源不明的状态提到最前。
  const keys = [
    { id: 'weird', valueMissing: false, health: 'something-new', limited: false },
    { id: 'nohealth', valueMissing: false, limited: false },
    { id: 'ok', valueMissing: false, health: 'ok', limited: false },
  ]
  assert.deepEqual(sortViewKeys(keys, null).map(key => key.id), ['ok', 'weird', 'nohealth'])
})

test('projectProvider 的视图按有效性排序,不写回池内顺序', () => {
  const record = newProviderRecord('temp', 'Temp', 'llm-pi-ai', 'TEMP_API_KEY')
  record.keys = [
    { id: 'k1', alias: 'Key_1', ref: 'REF_A', createdAt: 1, lastUsedAt: 0, health: 'invalid' },
    { id: 'k2', alias: 'Key_2', ref: 'REF_B', createdAt: 2, lastUsedAt: 0, health: 'ok' },
  ]
  const digests = new Map([['REF_A', digestOf('aaa')], ['REF_B', digestOf('bbb')]])
  // 生效的是 k1(无效),但有效组里只有 k2 → k2 排最前。
  const view = projectProvider(record, digests, { digest: digestOf('aaa'), tail: tailOf('aaa') })
  assert.equal(view.activeKeyId, 'k1')
  assert.deepEqual(view.keys.map(key => key.id), ['k2', 'k1'])
  // 池内存储顺序保持不变:游标从 k1 开始轮换的语义不能变。
  assert.deepEqual(record.keys.map(key => key.id), ['k1', 'k2'])
})

test('projectProvider 排序用的是按值匹配的生效密钥,不是记账指针', () => {
  // 真实场景:用户在设置页手改了原引用值。此时记账指针 record.activeKeyId
  // 已经过时,只有"按值比对"得到的 currentKeyId 才是真正在服务的密钥,
  // 列表置顶必须跟它走,不能跟过时的记账指针。
  const record = newProviderRecord('temp', 'Temp', 'llm-pi-ai', 'TEMP_API_KEY')
  record.activeKeyId = 'k2'
  record.keys = [
    { id: 'k1', alias: 'Key_1', ref: 'REF_A', createdAt: 1, lastUsedAt: 0, health: 'ok' },
    { id: 'k2', alias: 'Key_2', ref: 'REF_B', createdAt: 2, lastUsedAt: 0, health: 'ok' },
  ]
  const digests = new Map([['REF_A', digestOf('aaa')], ['REF_B', digestOf('bbb')]])
  const view = projectProvider(record, digests, { digest: digestOf('aaa'), tail: tailOf('aaa') })
  assert.equal(view.activeKeyId, 'k1')
  assert.deepEqual(view.keys.map(key => key.id), ['k1', 'k2'])
})

test('normalizeState 修复残缺状态文件', () => {
  const state = normalizeState({
    version: 999,
    providers: {
      good: {
        provider: 'good',
        displayName: 'Good',
        keyRef: 'GOOD_API_KEY',
        activeKeyId: 'k1',
        keys: [
          { id: 'k1', ref: 'REF_A' },
          null,
          { ref: 'NO_ID' },
          { id: 'k2', ref: 'REF_B', alias: '', createdAt: 'bad' },
        ],
      },
      bad: { displayName: '没有 keyRef' },
      broken: null,
    },
    extra: 'ignored',
  })
  assert.equal(state.version, 1)
  assert.equal(Object.keys(state.providers).length, 1)
  const good = state.providers.good
  assert.equal(good.displayName, 'Good')
  assert.equal(good.keys.length, 2)
  assert.equal(good.keys[1].alias, 'Key_1')
  assert.equal(good.keys[1].createdAt, 0)
})

test('normalizeState 将旧共享队列按供应商拆分迁移,并补齐各家缺失密钥', () => {
  const providers = {
    alpha: { keyRef: 'ALPHA_API_KEY', keys: [{ id: 'a1', ref: 'A_1' }, { id: 'a2', ref: 'A_2' }] },
    beta: { keyRef: 'BETA_API_KEY', keys: [{ id: 'b1', ref: 'B_1' }] },
  }
  const saved = {
    providers,
    probeQueue: [
      { provider: 'beta', keyId: 'b1' },
      { provider: 'alpha', keyId: 'a2' },
      { provider: 'alpha', keyId: 'a2' },
      { provider: 'alpha', keyId: 'gone' },
      { provider: 'ghost', keyId: 'b1' },
      null,
    ],
  }
  const state = normalizeState(saved)
  // 旧共享队列按供应商分组:各家内部相对顺序保留,重复项、已删除目标与
  // 不存在供应商被剔除,a1 是 alpha 唯一缺失项,补到 alpha 队尾。
  assert.deepEqual(state.probeQueues, {
    alpha: ['a2', 'a1'],
    beta: ['b1'],
  })
  assert.equal('probeQueue' in state, false)
  // 老状态文件没有队列:每家回退为各自的密钥存储顺序。
  assert.deepEqual(normalizeState({ providers }).probeQueues, {
    alpha: ['a1', 'a2'],
    beta: ['b1'],
  })
  // 队列字段形状损坏同样不能阻塞启动。
  assert.deepEqual(normalizeState({ providers, probeQueue: 'broken' }).probeQueues, {
    alpha: ['a1', 'a2'],
    beta: ['b1'],
  })
})

test('normalizeProbeQueues 新结构优先,局部缺项只补到对应供应商队尾', () => {
  const providers = {
    alpha: { provider: 'alpha', keys: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] },
    beta: { provider: 'beta', keys: [{ id: 'b1' }, { id: 'b2' }] },
  }
  const queues = normalizeProbeQueues(
    { alpha: ['a2', 'gone', 'a2'], beta: 'broken', ghost: ['x'] },
    // 新结构存在时旧共享队列必须被忽略,不能把 a1 重新移到前面。
    [{ provider: 'alpha', keyId: 'a1' }, { provider: 'beta', keyId: 'b2' }],
    providers,
  )
  assert.deepEqual(queues, {
    alpha: ['a2', 'a1', 'a3'],
    beta: ['b1', 'b2'],
  })
  assert.deepEqual(normalizeProbeQueues(null, null, null), {})
})

test('pruneProbeQueue 与 restoreProbeQueue 只操作单个供应商的队列', () => {
  const alpha = { provider: 'alpha', keys: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] }
  const dirty = ['a2', 'gone', { keyId: 'a1' }, 'a2', 42, null]

  // 删除密钥的路径不能把不在队列里的在途密钥补回来。
  assert.deepEqual(pruneProbeQueue(dirty, alpha), ['a2', 'a1'])
  // 恢复时保留原顺序并去重,缺失的 a3 补到队尾。
  assert.deepEqual(restoreProbeQueue(dirty, alpha), ['a2', 'a1', 'a3'])
  assert.deepEqual(pruneProbeQueue('broken', alpha), [])
  assert.deepEqual(restoreProbeQueue(undefined, null), [])
})

test('parseBatchEntries 逐行解析,支持「名称|密钥」与注释行', async () => {
  const { parseBatchEntries } = await import('./core.js')
  const { entries, failures } = parseBatchEntries([
    'sk-one',
    '我的主力|sk-two',
    '',
    '# 这是注释',
    '   ',
  ].join('\n'))
  assert.equal(entries.length, 2)
  assert.equal(entries[0].value, 'sk-one')
  assert.equal(entries[0].alias, undefined)
  assert.equal(entries[1].value, 'sk-two')
  assert.equal(entries[1].alias, '我的主力')
  assert.equal(failures.length, 0)
})

test('parseBatchEntries 报告非法行号且不影响其它行', async () => {
  const { parseBatchEntries } = await import('./core.js')
  const { entries, failures } = parseBatchEntries('sk-ok\n\nsk-also-ok')
  assert.equal(entries.length, 2)
  assert.equal(failures.length, 0)

  // 名称后缺少密钥:明确报错,不当成密钥存进去。
  const bad = parseBatchEntries('sk-good\n名称|')
  assert.equal(bad.entries.length, 1)
  assert.equal(bad.failures.length, 1)
  assert.equal(bad.failures[0].line, 2)

  // 名称过长时整行按密钥处理,不会误判成名称。
  const long = parseBatchEntries(`${'x'.repeat(81)}|sk-value`)
  assert.equal(long.entries.length, 1)
  assert.equal(long.entries[0].value, `${'x'.repeat(81)}|sk-value`)
})

test('healthFromQuota:按探测结果推导有效/限流/无效', async () => {
  const { healthFromQuota } = await import('./core.js')
  const now = 1_000_000
  // ok 且窗口未耗尽 → 有效
  assert.equal(healthFromQuota({ status: 'ok', windows: [{ usedPercent: 66 }] }, 'unknown', 0, now).health, 'ok')
  // ok 但窗口 100% → 限流,冷却到重置时间
  const limited = healthFromQuota(
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] },
    'ok', 0, now)
  assert.equal(limited.health, 'limited')
  assert.equal(limited.cooldownUntil, now + 300_000)
  // 错误 kind=rate → 限流,指数退避(60s 起步)
  const rate = healthFromQuota({ status: 'error', error: { kind: 'rate', message: '429' } }, 'limited', 0, now)
  assert.equal(rate.health, 'limited')
  assert.ok(rate.cooldownUntil > now)
  // 错误 kind=auth → 无效
  assert.equal(healthFromQuota({ status: 'error', error: { kind: 'auth', message: '401' } }, 'ok', 0, now).health, 'invalid')
  // parse 类错误不改判
  assert.equal(healthFromQuota({ status: 'error', error: { kind: 'parse', message: 'x' } }, 'ok', 0, now).health, 'ok')
})

test('healthFromQuota:账号无 coding 套餐 → 限流一天', async () => {
  const { healthFromQuota, NO_PLAN_COOLDOWN_MS } = await import('./core.js')
  const now = 1_000_000
  // 智谱实机措辞:账号没订阅 coding 套餐。订阅前这把密钥必然不可用,
  // 按"限流一天"冷却,而不是永远停在未知。
  const verdict = healthFromQuota(
    { status: 'error', error: { kind: 'parse', message: 'API error: 当前用户不存在 coding plan' } },
    'unknown', 0, now)
  assert.equal(verdict.health, 'limited')
  assert.equal(verdict.cooldownUntil, now + NO_PLAN_COOLDOWN_MS)
  // 其它 coding plan 供应商的英文措辞同样覆盖。
  assert.equal(healthFromQuota(
    { status: 'error', error: { kind: 'http', message: 'no coding plan for this user' } },
    'unknown', 0, now).health, 'limited')
  // 冷却到期后的下一轮探测重新判定,不因级别残留而延长。
  const again = healthFromQuota(
    { status: 'error', error: { kind: 'parse', message: '当前用户不存在 coding plan' } },
    'limited', 5, now, now + NO_PLAN_COOLDOWN_MS)
  assert.equal(again.health, 'limited')
  assert.equal(again.cooldownUntil, now + NO_PLAN_COOLDOWN_MS)
  assert.equal(again.level, 0)
  // MiniMax 的两种无套餐/无资格措辞:直接文案,与会话 cookie 缺失。
  for (const message of ['no active token plan subscription', 'cookie is missing, log in again']) {
    const minimax = healthFromQuota(
      { status: 'error', error: { kind: 'parse', message } },
      'unknown', 0, now)
    assert.equal(minimax.health, 'limited')
    assert.equal(minimax.cooldownUntil, now + NO_PLAN_COOLDOWN_MS)
  }
})

test('healthFromQuota:余额型窗口按官方可用性与余额判定', async () => {
  const { healthFromQuota } = await import('./core.js')
  const now = 1_000_000
  // 余额充足 → 有效。
  assert.equal(healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: 12.34, available: true }] },
    'ok', 0, now).health, 'ok')
  // 余额 0 → 限流,固定 30 天冷却(余额窗口没有重置时间)。
  const empty = healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: 0, available: false }] },
    'ok', 0, now)
  assert.equal(empty.health, 'limited')
  assert.equal(empty.cooldownUntil, now + BALANCE_COOLDOWN_MS)
  assert.equal(empty.cooldownReason, BALANCE_COOLDOWN_REASON)
  // 透支余额是负数,同样不可用。
  assert.equal(healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: -0.01, available: false }] },
    'ok', 0, now).health, 'limited')
  // 官方 is_available=false 是权威判断:即使余额为正也不可用。
  assert.equal(healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: 5, available: false }] },
    'ok', 0, now).health, 'limited')
  // 旧快照没有 available 字段:仍然按余额判定,不能因为缺字段就放行。
  assert.equal(healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: 0 }] },
    'ok', 0, now).health, 'limited')
  assert.equal(healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: 3 }] },
    'ok', 0, now).health, 'ok')
  // 百分比窗口即使意外带 available 字段,也不能被当成余额窗口。
  assert.equal(healthFromQuota(
    { status: 'ok', windows: [{ tier: 'five_hour', usedPercent: 50, available: false }] },
    'ok', 0, now).health, 'ok')
})

test('healthFromQuota:混合钱包/月度额度按整体可用性判定,单个 0 值不误伤', async () => {
  const { healthFromQuota } = await import('./core.js')
  const now = 1_000_000
  // ollama-cloud 真实形状:月度 allowance 还有 72.5/100,已购余额为 0 → 仍可用。
  const monthlyPlusZeroPurchased = {
    status: 'ok',
    windows: [
      { tier: 'monthly', remainingValue: 72.5, maxValue: 100, unit: 'usd', resetAt: now + 86_400_000 },
      { tier: 'balance', remainingValue: 0, unit: 'usd' },
    ],
  }
  assert.equal(healthFromQuota(monthlyPlusZeroPurchased, 'ok', 0, now).health, 'ok')

  // 反向:月度 allowance 归零,但已购余额还有 25 美元 → 仍可用。
  const zeroMonthlyPlusPurchased = {
    status: 'ok',
    windows: [
      { tier: 'monthly', remainingValue: 0, maxValue: 100, unit: 'usd', resetAt: now + 86_400_000 },
      { tier: 'balance', remainingValue: 25, unit: 'usd' },
    ],
  }
  assert.equal(healthFromQuota(zeroMonthlyPlusPurchased, 'ok', 0, now).health, 'ok')

  // 两者都归零 → 限流;有余额钱包归零时沿用 30 天余额冷却标记。
  const bothZero = {
    status: 'ok',
    windows: [
      { tier: 'monthly', remainingValue: 0, maxValue: 100, unit: 'usd', resetAt: now + 86_400_000 },
      { tier: 'balance', remainingValue: 0, unit: 'usd' },
    ],
  }
  const depleted = healthFromQuota(bothZero, 'ok', 0, now)
  assert.equal(depleted.health, 'limited')
  assert.equal(depleted.cooldownReason, BALANCE_COOLDOWN_REASON)
  assert.equal(depleted.cooldownUntil, now + BALANCE_COOLDOWN_MS)

  // 只有月度 allowance 且归零:冷却到重置时间,不是 30 天。
  const monthlyOnlyZero = {
    status: 'ok',
    windows: [{ tier: 'monthly', remainingValue: 0, maxValue: 100, unit: 'usd', resetAt: now + 86_400_000 }],
  }
  const monthlyVerdict = healthFromQuota(monthlyOnlyZero, 'ok', 0, now)
  assert.equal(monthlyVerdict.health, 'limited')
  assert.equal(monthlyVerdict.cooldownUntil, now + 86_400_000)
  assert.equal(monthlyVerdict.cooldownReason, '')

  // sub2api:套餐窗口还有剩余时,钱包余额为 0 不应把密钥判成余额不足。
  assert.equal(healthFromQuota({
    status: 'ok',
    windows: [
      { tier: 'five_hour', usedPercent: 30 },
      { tier: 'balance', remainingValue: 0, unit: 'usd' },
    ],
  }, 'ok', 0, now).health, 'ok')
  // 百分比套餐窗口耗尽仍按时间配额限流,即使钱包还有钱。
  const percentExhausted = healthFromQuota({
    status: 'ok',
    windows: [
      { tier: 'five_hour', usedPercent: 100, resetAt: now + 60_000 },
      { tier: 'balance', remainingValue: 25, unit: 'usd' },
    ],
  }, 'ok', 0, now)
  assert.equal(percentExhausted.health, 'limited')
  assert.equal(percentExhausted.cooldownUntil, now + 60_000)
  // new-api 带比例的余额窗口:usedPercent=100 时即便金额字段异常为正也判限流。
  assert.equal(healthFromQuota({
    status: 'ok',
    windows: [{ tier: 'balance', remainingValue: 5, maxValue: 20, usedPercent: 100, unit: 'usd' }],
  }, 'ok', 0, now).health, 'limited')
})

test('healthFromQuota:探测失败时保留原冷却时间与退避级别', async () => {
  const { healthFromQuota } = await import('./core.js')
  const now = 1_000_000
  // 限流中的密钥遇到一次网络抖动:健康状态与冷却截止时间都应原样保留,
  // 否则一次探测失败就把仍在冷却中的密钥立刻放回可选池,退避形同虚设。
  for (const kind of ['parse', 'network']) {
    const kept = healthFromQuota(
      { status: 'error', error: { kind, message: 'boom' } },
      'limited', 2, now, now + 300_000)
    assert.equal(kept.health, 'limited')
    assert.equal(kept.cooldownUntil, now + 300_000)
    assert.equal(kept.level, 2)
  }
  // payload 为空同样保持原状。
  const empty = healthFromQuota(undefined, 'limited', 2, now, now + 300_000)
  assert.equal(empty.health, 'limited')
  assert.equal(empty.cooldownUntil, now + 300_000)
  // 不传冷却参数时默认 0(向后兼容旧调用)。
  assert.equal(healthFromQuota(undefined, 'limited', 2, now).cooldownUntil, 0)
})

test('pickNextKeyId 跳过无效与冷却中的限流密钥', async () => {
  const { newProviderRecord, pickNextKeyId } = await import('./core.js')
  const now = 1_000_000
  const record = newProviderRecord('temp', 'Temp', 'llm-pi-ai', 'TEMP_API_KEY')
  record.activeKeyId = 'k1'
  record.keys = [
    { id: 'k1', alias: 'Key_1', ref: 'A', createdAt: 1, lastUsedAt: 0, health: 'ok', cooldownUntil: 0, valueMissing: false },
    { id: 'k2', alias: 'Key_2', ref: 'B', createdAt: 2, lastUsedAt: 0, health: 'invalid', cooldownUntil: 0, valueMissing: false },
    { id: 'k3', alias: 'Key_3', ref: 'C', createdAt: 3, lastUsedAt: 0, health: 'limited', cooldownUntil: now + 60_000, valueMissing: false },
    { id: 'k4', alias: 'Key_4', ref: 'D', createdAt: 4, lastUsedAt: 0, health: 'limited', cooldownUntil: now - 1, valueMissing: false },
  ]
  // k2 无效、k3 冷却中 → 跳过,选中冷却已过期的 k4。
  assert.equal(pickNextKeyId(record, now, 'k1'), 'k4')
  // 全部不可选时返回 undefined。
  record.keys[3].health = 'limited'
  record.keys[3].cooldownUntil = now + 60_000
  assert.equal(pickNextKeyId(record, now, 'k1'), undefined)
})

test('shouldRotateCalls 与 shouldRotateInterval 判定', async () => {
  const { shouldRotateCalls, shouldRotateInterval } = await import('./core.js')
  const calls = { mode: 'calls', requests: 10 }
  assert.equal(shouldRotateCalls(calls, 10), true)
  assert.equal(shouldRotateCalls(calls, 9), false)
  assert.equal(shouldRotateCalls({ mode: 'off', requests: 10 }, 99), false)
  const interval = { mode: 'interval', intervalMs: 600_000 }
  // 从未轮换过:以当前时间为基准,立即不轮,等满一个周期。
  assert.equal(shouldRotateInterval(interval, 0, 1_000_000), false)
  assert.equal(shouldRotateInterval(interval, 1_000_000, 1_000_000 + 599_999), false)
  assert.equal(shouldRotateInterval(interval, 1_000_000, 1_000_000 + 600_000), true)
})

test('validateProbeConfig 按区间与步长校验探测配置', () => {
  // 合法值通过。
  assert.equal(validateProbeConfig({}), null)
  assert.equal(validateProbeConfig({ quotaProbe: true }), null)
  assert.equal(validateProbeConfig({ fairProbeIntervalSec: 1 }), null)
  assert.equal(validateProbeConfig({ fairProbeIntervalSec: 10 }), null)
  assert.equal(validateProbeConfig({ fairProbeIntervalSec: 3600 }), null)
  // 类型错误。
  assert.equal(validateProbeConfig({ quotaProbe: 'yes' }), 'quotaProbe 必须是布尔值')
  assert.notEqual(validateProbeConfig({ fairProbeIntervalSec: '10' }), null)
  // 越界。
  assert.equal(validateProbeConfig({ fairProbeIntervalSec: 0 }), 'fairProbeIntervalSec 必须是 1-3600 之间的数字')
  assert.equal(validateProbeConfig({ fairProbeIntervalSec: 3601 }), 'fairProbeIntervalSec 必须是 1-3600 之间的数字')
  assert.equal(validateProbeConfig({ fairProbeIntervalSec: 1.5 }), 'fairProbeIntervalSec 必须是 1 的倍数')
  // 补丁本身必须是对象。
  assert.notEqual(validateProbeConfig(null), null)
})

test('buildProbeQueue 只生成一个供应商自己的待探列表', () => {
  const alpha = { provider: 'alpha', keys: [{ id: 'a1' }, { id: 'a2' }, null] }
  const beta = { provider: 'beta', keys: [{ id: 'b1' }] }
  assert.deepEqual(buildProbeQueue(alpha), ['a1', 'a2'])
  assert.deepEqual(buildProbeQueue(beta), ['b1'])
  // 空态与坏形态不炸。
  assert.deepEqual(buildProbeQueue(undefined), [])
  assert.deepEqual(buildProbeQueue({ keys: 'x' }), [])
})

test('pickProbeTarget 在单供应商队列内选队首可选目标,回队尾形成循环', () => {
  const now = 1_000
  const alpha = {
    provider: 'alpha',
    keys: [
      { id: 'a1', health: 'ok', cooldownUntil: 0 },
      { id: 'a2', health: 'invalid', cooldownUntil: 0 },
      { id: 'a3', health: 'limited', cooldownUntil: now + 60_000 },
    ],
  }
  const queue = buildProbeQueue(alpha)
  // a1 可选被选中;a2(invalid)与 a3(冷却中)被移到队尾跳过。
  const first = pickProbeTarget(queue, alpha, now)
  assert.deepEqual(first, { target: 'a1' })
  // 队列里只剩被移到队尾的 a2/a3:再选还是 exhausted,但它们仍在队列里
  // (冷却到期后即可参选)。
  const second = pickProbeTarget(queue, alpha, now)
  assert.equal(second.exhausted, true)
  assert.equal(queue.length, 2)
  assert.deepEqual(queue, ['a2', 'a3'])
  // 冷却到期:a3 恢复参选并被选中(a2 是 invalid,永久跳过但仍留在队尾)。
  const third = pickProbeTarget(queue, alpha, now + 120_000)
  assert.deepEqual(third.target, 'a3')
  assert.deepEqual(queue, ['a2'])
})

test('pickProbeTarget 剔除已删除密钥,不返回供应商信息', () => {
  const now = 1_000
  const alpha = { provider: 'alpha', keys: [{ id: 'a1', health: 'ok', cooldownUntil: 0 }] }
  const queue = ['gone', { keyId: 'also-gone' }, 'a1']
  const picked = pickProbeTarget(queue, alpha, now)
  assert.deepEqual(picked.target, 'a1')
  // 不存在的目标已被剔除,不回队。
  assert.equal(queue.length, 0)
})

test('pickProbeTarget 空队列或缺失记录返回 exhausted', () => {
  const alpha = { provider: 'alpha', keys: [{ id: 'a1' }] }
  assert.deepEqual(pickProbeTarget([], alpha, 0), { exhausted: true })
  assert.deepEqual(pickProbeTarget(undefined, alpha, 0), { exhausted: true })
  assert.deepEqual(pickProbeTarget(['a1'], undefined, 0), { exhausted: true })
})

test('requeueProbe 探测完成后回本供应商队尾,已删除或重复项不回队', () => {
  const alpha = { provider: 'alpha', keys: [{ id: 'a1' }, { id: 'a2' }] }
  const queue = ['a2']
  requeueProbe(queue, alpha, 'a1')
  assert.deepEqual(queue, ['a2', 'a1'])
  // 目标已被删除:不回队,避免幽灵目标无限循环探测。
  requeueProbe(queue, alpha, 'gone')
  requeueProbe(queue, undefined, 'a1')
  assert.equal(queue.length, 2)
  // 恢复路径可能已经把目标放回队列:重复回队会让同一把连探两次。
  requeueProbe(queue, alpha, 'a1')
  assert.equal(queue.length, 2)
})

test('parseAction 校验请求体', () => {
  assert.notEqual(parseAction(null).error, undefined)
  assert.notEqual(parseAction({}).error, undefined)
  const ok = parseAction({ action: 'activateKey', provider: 'temp', keyId: 'k1', alias: ' x ', value: 'v' })
  assert.equal(ok.action, 'activateKey')
  assert.equal(ok.provider, 'temp')
  assert.equal(ok.keyId, 'k1')
})

test('hitValue 兼容宿主凭据的返回形状', () => {
  // 宿主实现返回 { value, source }。
  assert.equal(hitValue({ value: 'sk-1', source: 'file' }), 'sk-1')
  assert.equal(hitValue('sk-2'), 'sk-2')
  assert.equal(hitValue({ secret: 'sk-3' }), 'sk-3')
  // 空串与缺失都按"没有值"处理。
  assert.equal(hitValue({ value: '' }), undefined)
  assert.equal(hitValue(undefined), undefined)
  assert.equal(hitValue(null), undefined)
})

test('redactSecret 把错误消息里的密钥明文抹掉', () => {
  assert.equal(redactSecret('key sk-abc is invalid', 'sk-abc'), 'key *** is invalid')
  assert.equal(redactSecret('sk-abc sk-abc', 'sk-abc'), '*** ***')
  // 没有密钥或消息为空时不改变内容。
  assert.equal(redactSecret('no secret here', ''), 'no secret here')
  assert.equal(redactSecret(undefined, 'sk-abc'), '')
})

test('mergeRuntimeState 保留内存计数与健康判定,轮换配置仍以磁盘为准', () => {
  // 内存里给一个与磁盘冲突的轮换配置,验证合并后确实以磁盘为准。
  const memory = {
    p1: { requestCount: 12, rotation: { mode: 'off', intervalMs: 60_000, requests: 999 } },
    p2: { requestCount: 3 },
  }
  const fresh = normalizeState({
    providers: {
      p1: { keyRef: 'P1_KEY', requestCount: 0, rotation: { mode: 'calls', requests: 50 } },
      p2: { keyRef: 'P2_KEY', requestCount: 9 },
    },
  })
  const merged = mergeRuntimeState(memory, fresh.providers)
  // 内存计数更大:保留内存值(否则定时同步会把计数清零,按次数轮换永远触发不了)。
  assert.equal(merged.p1.requestCount, 12)
  // 磁盘计数更大:以磁盘为准。
  assert.equal(merged.p2.requestCount, 9)
  // 轮换配置只认磁盘:内存给的是 mode:'off',磁盘是 'calls',合并后必须是磁盘的。
  assert.equal(merged.p1.rotation.mode, 'calls')
  assert.equal(merged.p1.rotation.requests, 50)
})

test('mergeRuntimeState 保留内存里的健康判定,不被磁盘旧快照覆盖', () => {
  // 磁盘上是上一轮的快照(键还判为有效),内存里是本轮探测出的限流结论。
  const memory = {
    p1: {
      keys: [
        { id: 'k1', health: 'limited', cooldownUntil: 999, cooldownLevel: 3, cooldownReason: 'balance' },
        { id: 'k2', health: 'unknown', cooldownUntil: 0, cooldownLevel: 0 },
      ],
    },
  }
  const fresh = normalizeState({
    providers: {
      p1: {
        keyRef: 'P1_KEY',
        keys: [
          { id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0 },
          { id: 'k2', ref: 'R2', health: 'limited', cooldownUntil: 555 },
        ],
      },
    },
  })
  const merged = mergeRuntimeState(memory, fresh.providers)
  // 内存给出了明确结论 → 覆盖磁盘旧快照(否则"额度已用尽"会被判回有效)。
  assert.equal(merged.p1.keys[0].health, 'limited')
  assert.equal(merged.p1.keys[0].cooldownUntil, 999)
  // 退避级别也要带过去:否则连续限流的惩罚会在每次同步后从头开始。
  assert.equal(merged.p1.keys[0].cooldownLevel, 3)
  // 原因标记同源保留:它只用于展示与排查。余额型渠道的探测放行由
  // probeWhileLimited 决定,标记丢了不改变调度结果,但会失去"为什么限流"的依据。
  assert.equal(merged.p1.keys[0].cooldownReason, 'balance')
  // 内存仍是 unknown(尚未探测)→ 不覆盖磁盘上已有的结论。
  assert.equal(merged.p1.keys[1].health, 'limited')
  assert.equal(merged.p1.keys[1].cooldownUntil, 555)
  assert.equal(merged.p1.keys[1].cooldownReason, '')
})

test('mergeRuntimeState 保留内存的 cooldownReason,不被磁盘旧快照冲掉', () => {
  const memory = {
    p1: { keys: [{ id: 'k1', health: 'limited', cooldownUntil: 999, cooldownLevel: 0, cooldownReason: 'balance' }] },
  }
  // 磁盘快照是旧数据:同样的 limited 但没有 balance 标记。
  const fresh = normalizeState({
    providers: { p1: { keyRef: 'P1_KEY', keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: 100 }] } },
  })
  const merged = mergeRuntimeState(memory, fresh.providers)
  assert.equal(merged.p1.keys[0].cooldownUntil, 999)
  assert.equal(merged.p1.keys[0].cooldownReason, 'balance')
})

test('mergeRuntimeState 内存判为有效时覆盖磁盘上的限流旧值', () => {
  // 额度已恢复(内存 ok),磁盘上还是上一轮的 limited。
  // 合并必须让内存的 ok 生效,否则一次"额度恢复"的结论会被
  // 下次定时同步打回限流,密钥再也回不到可选池。
  const memory = {
    p1: { keys: [{ id: 'k1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 }] },
  }
  const fresh = normalizeState({
    providers: {
      p1: { keyRef: 'P1_KEY', keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: 999 }] },
    },
  })
  const merged = mergeRuntimeState(memory, fresh.providers)
  assert.equal(merged.p1.keys[0].health, 'ok')
  assert.equal(merged.p1.keys[0].cooldownUntil, 0)
})

test('mergeRuntimeState 内存密钥 id 与磁盘对不上时不覆盖磁盘结论', () => {
  const memory = { p1: { keys: [{ id: 'kX', health: 'limited', cooldownUntil: 999, cooldownLevel: 1 }] } }
  const fresh = normalizeState({
    providers: { p1: { keyRef: 'P1_KEY', keys: [{ id: 'k1', ref: 'R1', health: 'ok' }] } },
  })
  const merged = mergeRuntimeState(memory, fresh.providers)
  // id 匹配不上 → 不覆盖磁盘结论,也不凭空多出密钥。
  assert.equal(merged.p1.keys.length, 1)
  assert.equal(merged.p1.keys[0].id, 'k1')
  assert.equal(merged.p1.keys[0].health, 'ok')
})

test('mergeRuntimeState 保留磁盘上没有的供应商(刚纳管未落盘)', () => {
  // p2 只存在于内存里:刚纳管、还没落盘。同步不能把它丢掉——
  // 凭据已写进凭据库,丢了就留下一把无主明文密钥,池子也会凭空消失。
  const memory = {
    p1: { requestCount: 5, keys: [{ id: 'k1', health: 'limited', cooldownUntil: 999 }] },
    p2: { requestCount: 0, keys: [{ id: 'k2', health: 'ok', cooldownUntil: 0 }] },
  }
  const fresh = normalizeState({
    providers: { p1: { keyRef: 'P1_KEY', keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: 999 }] } },
  })
  const merged = mergeRuntimeState(memory, fresh.providers)
  assert.equal('p2' in merged, true)
  assert.equal(merged.p2.keys.length, 1)
  // 磁盘独有的供应商同样要保留。
  const fresh2 = normalizeState({
    providers: {
      p1: { keyRef: 'P1_KEY', keys: [] },
      p3: { keyRef: 'P3_KEY', keys: [{ id: 'k3', ref: 'R3', health: 'ok' }] },
    },
  })
  const merged2 = mergeRuntimeState({ p1: { requestCount: 0, keys: [] } }, fresh2.providers)
  assert.equal('p3' in merged2, true)
})

test('settleKeyHealth 按 id 写回活对象,不被中途替换的状态引用带偏', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [
        { id: 'k1', alias: 'Key_1', ref: 'R1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 },
      ],
    },
  }
  // 额度用尽的窗口 → 限流,冷却到窗口重置时间。
  const settled = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] },
    now)
  assert.equal(settled.changed, true)
  assert.equal(settled.health, 'limited')
  assert.equal(providers.p1.keys[0].health, 'limited')
  assert.equal(providers.p1.keys[0].cooldownUntil, now + 300_000)

  // 结论不变时不报变更(避免无意义的落盘)。
  const again = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] },
    now)
  assert.equal(again.changed, false)

  // 未知密钥 id 不报错、不改动任何状态。
  const missing = settleKeyHealth(providers, 'p1', 'nope', { status: 'ok', windows: [] }, now)
  assert.equal(missing.changed, false)
})

test('settleKeyHealth 探测失败时不清掉限流冷却', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 300_000, cooldownLevel: 2 }],
    },
  }
  // 网络抖动不该把仍在冷却中的密钥放回可选池。
  const settled = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'error', error: { kind: 'network', message: 'timeout' } }, now)
  assert.equal(settled.changed, false)
  assert.equal(settled.health, 'limited')
  assert.equal(providers.p1.keys[0].cooldownUntil, now + 300_000)
  assert.equal(providers.p1.keys[0].cooldownLevel, 2)
})

test('settleKeyHealth 探测失败时保留 balance 原因标记', () => {
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 300_000, cooldownLevel: 0, cooldownReason: 'balance' }],
    },
  }
  // 网络抖动:结论为"保持原状态",balance 标记必须原样保留——
  // 早退比较若漏了 reason,一次抖动就会把标记静默清掉,该密钥也就失去探测通道。
  const jitter = settleKeyHealth(providers, 'p1', 'k1',
    { status: 'error', error: { kind: 'network', message: 'timeout' } }, now)
  assert.equal(jitter.changed, false)
  assert.equal(providers.p1.keys[0].cooldownReason, 'balance')
  // payload 缺失(探测负载丢失)同样保留。
  const missing = settleKeyHealth(providers, 'p1', 'k1', undefined, now)
  assert.equal(missing.changed, false)
  assert.equal(providers.p1.keys[0].cooldownReason, 'balance')
})

test('settleKeyHealth 退避级别变化时也判定为变更', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  // 连续限流:级别从 2 升到 3。冷却时长随之变长,早退条件必须把
  // cooldownLevel 也算进去,否则"仅级别变化"的结论会被静默丢弃。
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 240_000, cooldownLevel: 2 }],
    },
  }
  const settled = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'error', error: { kind: 'rate', message: '429' } }, now)
  assert.equal(settled.changed, true)
  assert.equal(providers.p1.keys[0].cooldownLevel, 3)
})

test('settleKeyHealth 冷却封顶后仅退避级别变化也判定为变更', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  // 冷却已封顶(60s × 2^9 = 30.7 分钟 > 30 分钟上限,两次都是 30 分钟),
  // 只有退避级别在涨(9 → 10)。这才能隔离出"只比 health 与 cooldownUntil"
  // 的实现漏洞——前一个用例里冷却时长也在变,比不比 cooldownLevel 都能判出变更。
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 30 * 60_000, cooldownLevel: 9 }],
    },
  }
  const settled = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'error', error: { kind: 'rate', message: '429' } }, now)
  assert.equal(settled.changed, true)
  assert.equal(providers.p1.keys[0].cooldownLevel, 10)
  // 冷却时长封顶不变。
  assert.equal(providers.p1.keys[0].cooldownUntil, now + 30 * 60_000)
})

test('连续限流按指数退避累加级别,冷却时长同步翻倍', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'unknown', cooldownUntil: 0, cooldownLevel: 0 }],
    },
  }
  const rate = { status: 'error', error: { kind: 'rate', message: '429' } }
  settleKeyHealth(providers, 'p1', 'k1', rate, now)
  assert.equal(providers.p1.keys[0].cooldownLevel, 1)
  const firstMs = providers.p1.keys[0].cooldownUntil - now
  settleKeyHealth(providers, 'p1', 'k1', rate, now)
  assert.equal(providers.p1.keys[0].cooldownLevel, 2)
  assert.equal(providers.p1.keys[0].cooldownUntil - now, firstMs * 2)
  // 级别封顶后冷却不超过 30 分钟。
  const capped = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: 0, cooldownLevel: 30 }],
    },
  }
  settleKeyHealth(capped, 'p1', 'k1', rate, now)
  assert.equal(capped.p1.keys[0].cooldownUntil - now, 30 * 60_000)
})

test('settleKeyHealth 冷却到期后恢复为有效', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now - 1, cooldownLevel: 2 }],
    },
  }
  const settled = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'ok', windows: [{ usedPercent: 40 }] }, now)
  assert.equal(settled.changed, true)
  assert.equal(settled.health, 'ok')
  assert.equal(providers.p1.keys[0].health, 'ok')
  assert.equal(providers.p1.keys[0].cooldownUntil, 0)
  assert.equal(providers.p1.keys[0].cooldownLevel, 0)
})

test('settleKeyHealth 冷却延长时也算状态变化', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 60_000, cooldownLevel: 0 }],
    },
  }
  // 健康状态相同、只有冷却时间变了:changed 必须为 true,
  // 否则冷却延长的结论不会落盘。
  const settled = settleKeyHealth(
    providers, 'p1', 'k1',
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] }, now)
  assert.equal(settled.changed, true)
  assert.equal(settled.health, 'limited')
  assert.equal(providers.p1.keys[0].cooldownUntil, now + 300_000)
})

test('settleKeyHealth 供应商或密钥不存在时不报错也不改状态', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const empty = { status: 'ok', windows: [] }
  assert.deepEqual(settleKeyHealth({ p1: { keys: [] } }, 'nope', 'k1', empty, now), { changed: false, health: 'unknown' })
  assert.deepEqual(settleKeyHealth(undefined, 'p1', 'k1', empty, now), { changed: false, health: 'unknown' })
  assert.deepEqual(settleKeyHealth({ p1: { keys: 'x' } }, 'p1', 'k1', empty, now), { changed: false, health: 'unknown' })
})

test('settleKeyHealth 在状态被整体替换后仍写到活对象上', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  // 模拟后台轮:手里拿着探测前取的旧引用,期间定时同步把 providers 换成了新对象。
  const stale = { p1: { keys: [{ id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 }] } }
  const live = { p1: { keys: [{ id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 }] } }
  const settled = settleKeyHealth(
    live, 'p1', 'k1',
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] },
    now)
  assert.equal(settled.changed, true)
  // 结论必须落在替换后的新对象上——旧对象上的写入会随落盘丢失。
  assert.equal(live.p1.keys[0].health, 'limited')
  assert.equal(live.p1.keys[0].cooldownUntil, now + 300_000)
  // 旧引用没被写:它已成孤儿,写上去也落不了盘。
  assert.equal(stale.p1.keys[0].health, 'ok')
})

test('回归:探测结论经定时同步整体替换 providers 后仍保留', async () => {
  const { mergeRuntimeState, normalizeState, settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const state = {
    providers: {
      p1: { keyRef: 'P1_KEY', keys: [{ id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 }] },
    },
  }
  // ① 后台探测:额度用尽 → 限流。
  const settled = settleKeyHealth(state.providers, 'p1', 'k1',
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] }, now)
  assert.equal(settled.changed, true)
  // ② 定时同步:以磁盘为准整体替换 providers(磁盘快照仍是旧结论)。
  const fresh = normalizeState({
    providers: { p1: { keyRef: 'P1_KEY', keys: [{ id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0 }] } },
  })
  state.providers = mergeRuntimeState(state.providers, fresh.providers)
  // ③ 结论必须还在——否则就是"额度已用尽,状态却一直不变"。
  assert.equal(state.providers.p1.keys[0].health, 'limited')
  assert.equal(state.providers.p1.keys[0].cooldownUntil, now + 300_000)
})

test('settleKeyHealth 按 id 命中,不会写到池里的第一把密钥', async () => {
  const { settleKeyHealth } = await import('./core.js')
  const now = 1_000_000
  const providers = {
    p1: {
      keys: [
        { id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 },
        { id: 'k2', ref: 'R2', health: 'ok', cooldownUntil: 0, cooldownLevel: 0 },
      ],
    },
  }
  const settled = settleKeyHealth(providers, 'p1', 'k2',
    { status: 'ok', windows: [{ usedPercent: 100, resetAt: now + 300_000 }] }, now)
  assert.equal(settled.changed, true)
  // 命中的是第二把。
  assert.equal(providers.p1.keys[1].health, 'limited')
  // 第一把不该被动过。
  assert.equal(providers.p1.keys[0].health, 'ok')
})

test('isSelectable 跳过值已缺失的密钥', async () => {
  const { isSelectable } = await import('./core.js')
  const now = 1_000_000
  assert.equal(isSelectable({ health: 'ok', valueMissing: true }, now), false)
  assert.equal(isSelectable({ health: 'ok', valueMissing: false }, now), true)
})

/**
 * 调用失败兜底判定。
 *
 * 这些用例的措辞都来自厂商官方错误码文档:同一类「额度不足」在不同厂商
 * 落在 401/402/403/429 四个不同状态码上,只看归一化码必然漏判或误判。
 */
test('classifyStreamFailure:凭据级失败判 invalid(含厂商原生形态)', () => {
  const cases = [
    // 消息里带状态码的常见形态
    { code: 'AUTH', message: '401: {"error":{"message":"Incorrect API key provided"}}' },
    { code: 'AUTH', message: '401: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' },
    { code: 'AUTH', message: '401: {"error":{"code":"1000","message":"身份验证失败"}}' },
    { code: 'AUTH', message: '401: {"code":"InvalidApiKey","message":"Invalid API-key provided."}' },
    // DSH 原生形态:message 只是厂商文案,没有状态码前缀
    { code: 'AUTH', message: 'Authentication Fails' },
    { code: 'AUTH', message: 'Unauthorized' },
    { code: 'AUTH', message: '认证失败' },
    // 有些厂商把无效密钥报成 400 / 403
    { code: 'INVALID_REQUEST', message: '400: {"error":{"message":"API key not valid. Please pass a valid API key."}}' },
    { code: 'AUTH', message: '403: The API key is disabled' },
    { code: 'AUTH', message: '403: {"error":{"message":"该密钥已被停用"}}' },
    // OpenRouter / DSH 本地判定的独立码
    { code: 'PI_AI_ERROR', message: '401: {"error":{"code":401,"message":"Invalid credentials"}}' },
    { code: 'INVALID_CREDENTIAL', message: '' },
    // 只有 status 没有措辞
    { code: 'PI_AI_ERROR', status: 401, message: 'unauthorized' },
  ]
  for (const failure of cases) {
    assert.equal(classifyStreamFailure(failure).action, 'invalid', JSON.stringify(failure))
  }
})

test('classifyStreamFailure:额度/欠费不论落在哪个状态码都判为额度级', () => {
  const cases = [
    // DeepSeek 官方 402
    { code: 'QUOTA', message: '402: Insufficient Balance' },
    // DashScope 欠费:HTTP 403,DSH 会把它归一化成 AUTH —— 最大的误判陷阱
    { code: 'AUTH', message: '403: {"code":"Arrearage","message":"Access denied, please make sure your account is in good standing."}' },
    // OpenAI 账单类 429:归一化码可能是 RATE_LIMIT
    { code: 'RATE_LIMIT', message: '429: {"error":{"type":"insufficient_quota","code":"insufficient_quota"}}' },
    { code: 'AUTH', message: '429: credit_balance_exhausted' },
    // Kimi 账户欠费:429 + exceeded_current_quota_error,消息语序与英文惯用式相反
    { code: 'RATE_LIMIT', message: '429: {"error":{"type":"exceeded_current_quota_error","message":"Account balance is insufficient"}}' },
    // 智谱 1113:中文欠费,英文正则命中不了
    { code: 'RATE_LIMIT', message: '429: {"error":{"code":"1113","message":"您的账户已欠费,请充值后重试"}}' },
    // OpenRouter 402 / Anthropic 402 billing_error / 400 spend limit / 403 预算耗尽
    { code: 'PI_AI_ERROR', message: '402: {"error":{"metadata":{"error_type":"payment_required"}}}' },
    { code: 'PI_AI_ERROR', message: '402: {"type":"error","error":{"type":"billing_error","message":"Your credit balance is too low"}}' },
    { code: 'INVALID_REQUEST', message: '400: You have reached your spend limit' },
    { code: 'AUTH', message: '403: {"error":{"message":"Key limit exceeded (total budget)"}}' },
    // DSH 的独立额度码与裸 status
    { code: 'ACCOUNT_QUOTA', message: '' },
    { code: 'QUOTA', message: '' },
    { code: 'PI_AI_ERROR', status: 402, message: '' },
  ]
  for (const failure of cases) {
    assert.equal(classifyStreamFailure(failure).action, 'quota', JSON.stringify(failure))
  }
})

test('classifyStreamFailure:账户/策略/权限/基础设施类失败不换钥', () => {
  const cases = [
    // 组织策略
    { code: 'AUTH', message: '401: {"error":{"message":"CORS requests are not allowed for this Organization"}}' },
    { code: 'AUTH', message: '401: {"error":{"message":"You must be a member of an organization to use the API"}}' },
    // 密钥有效但没有该模型/资源的权限:换钥未必有用,更不能标 invalid
    { code: 'AUTH', message: '403: {"type":"error","error":{"type":"permission_error","message":"Your API key does not have permission to use the specified model"}}' },
    { code: 'AUTH', message: '403: {"error":{"message":"Authentication service unavailable"}}' },
    // 账户被停用属于账户状态,不是这把钥的问题
    { code: 'AUTH', message: '401: Your account has been disabled' },
    // 同时命中认证与账户措辞时按账户处理(排除分支的用例)
    { code: 'AUTH', message: '401: invalid api key for organization acme' },
  ]
  for (const failure of cases) {
    assert.equal(classifyStreamFailure(failure).action, 'none', JSON.stringify(failure))
  }
})

test('classifyStreamFailure:普通限流、上下文与无关错误不动密钥', () => {
  assert.equal(classifyStreamFailure({ code: 'RATE_LIMIT', message: '429 Too Many Requests' }).action, 'none')
  assert.equal(classifyStreamFailure({ code: 'RATE_LIMIT', message: '429: {"error":{"type":"rate_limit_reached_error"}}' }).action, 'none')
  assert.equal(classifyStreamFailure({ code: 'SERVER', message: '503 Service Unavailable' }).action, 'none')
  assert.equal(classifyStreamFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' }).action, 'none')
  assert.equal(classifyStreamFailure(undefined).action, 'none')
  assert.equal(classifyStreamFailure(null).action, 'none')
})

test('isStreamContentChunk:usage 与 finish 不算已产出内容', () => {
  // pi-ai 失败流固定先发 usage 再发错误 finish,把 usage 当内容会让兜底失效。
  assert.equal(isStreamContentChunk({ type: 'usage', usage: {} }), false)
  assert.equal(isStreamContentChunk({ type: 'finish', reason: { kind: 'stop' } }), false)
  assert.equal(isStreamContentChunk({ type: 'text-delta', text: 'x' }), true)
  assert.equal(isStreamContentChunk({ type: 'block-start', blockType: 'text' }), true)
  assert.equal(isStreamContentChunk(null), false)
})

test('isFallbackFailureChunk 只认终止失败块', () => {
  assert.equal(isFallbackFailureChunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH' } } }), true)
  assert.equal(isFallbackFailureChunk({ type: 'finish', reason: { kind: 'stop' } }), false)
  assert.equal(isFallbackFailureChunk({ type: 'finish', reason: { kind: 'aborted', failure: {} } }), false)
  assert.equal(isFallbackFailureChunk({ type: 'text-delta', text: 'x' }), false)
  assert.equal(isFallbackFailureChunk(null), false)
  assert.equal(isFallbackFailureChunk({ type: 'finish', reason: null }), false)
})

test('余额窗口判定使用 30 天冷却并带 balance 原因标记', () => {
  const now = 1_000_000
  const verdict = healthFromQuota({ status: 'ok', windows: [{ tier: 'balance', remainingValue: 0 }] }, 'ok', 0, now)
  assert.equal(verdict.health, 'limited')
  assert.equal(verdict.cooldownUntil, now + BALANCE_COOLDOWN_MS)
  assert.equal(verdict.cooldownReason, BALANCE_COOLDOWN_REASON)
  // is_available=false 同样命中余额不足路径。
  const verdict2 = healthFromQuota({ status: 'ok', windows: [{ tier: 'balance', available: false, remainingValue: 5 }] }, 'ok', 0, now)
  assert.equal(verdict2.health, 'limited')
  assert.equal(verdict2.cooldownUntil, now + BALANCE_COOLDOWN_MS)
  assert.equal(verdict2.cooldownReason, BALANCE_COOLDOWN_REASON)
})

test('healthFromQuota:balance 密钥遇 429 改判退避时清空原因标记', () => {
  const now = 1_000_000
  // 上一轮还是余额不足,这一轮探测打了 429:健康判定切换到指数退避,
  // balance 标记必须清空——否则 isProbeEligible 会继续放行探测,退避冷却
  // 形同虚设,探测请求自己接着吃 429 把退避越拉越长。
  const verdict = healthFromQuota(
    { status: 'error', error: { kind: 'rate', message: '429 Too Many Requests' } },
    'limited', 0, now, now + BALANCE_COOLDOWN_MS, BALANCE_COOLDOWN_REASON)
  assert.equal(verdict.health, 'limited')
  assert.equal(verdict.cooldownReason, '')
  // 退避封顶(level=30)时同样为空,冷却封顶在 30 分钟。
  const capped = healthFromQuota(
    { status: 'error', error: { kind: 'rate', message: '429' } },
    'limited', 30, now, now + 30 * 60_000, '')
  assert.equal(capped.cooldownUntil, now + 30 * 60_000)
  assert.equal(capped.cooldownReason, '')
})

test('settleKeyHealth:余额不足结论写入 cooldownReason,恢复 ok 后清空', () => {
  const now = 1_000_000
  const providers = { deepseek: { provider: 'deepseek', keys: [{ id: 'k1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0, cooldownReason: '' }] } }
  const drained = settleKeyHealth(providers, 'deepseek', 'k1', { status: 'ok', windows: [{ tier: 'balance', remainingValue: 0 }] }, now)
  assert.equal(drained.changed, true)
  assert.equal(providers.deepseek.keys[0].cooldownUntil, now + BALANCE_COOLDOWN_MS)
  assert.equal(providers.deepseek.keys[0].cooldownReason, BALANCE_COOLDOWN_REASON)
  // 充值后下一轮探测立即恢复,原因标记一并清空。
  const restored = settleKeyHealth(providers, 'deepseek', 'k1', { status: 'ok', windows: [{ tier: 'balance', remainingValue: 9 }] }, now)
  assert.equal(restored.changed, true)
  assert.equal(restored.health, 'ok')
  assert.equal(providers.deepseek.keys[0].health, 'ok')
  assert.equal(providers.deepseek.keys[0].cooldownUntil, 0)
  assert.equal(providers.deepseek.keys[0].cooldownReason, '')
})

test('pickProbeTarget:渠道开关开启时余额不足冷却中的密钥仍参与探测调度', () => {
  const now = 1_000_000
  const deepseek = { provider: 'deepseek', keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 1000, cooldownReason: BALANCE_COOLDOWN_REASON }] }
  // 余额型渠道默认开(deepseek 解析到 deepseek-balance):30 天冷却的唯一
  // 恢复通道就是"下一轮探测判 ok",沉在队列里等冷却到期等于冻结 30 天。
  const adapterIdOf = () => 'deepseek-balance'
  const queue = ['k1']
  assert.deepEqual(
    pickProbeTarget(queue, deepseek, now, adapterIdOf).target,
    'k1')
  // 但轮换绝不放行:不能主动切到已判没钱的密钥。
  assert.equal(isSelectable(deepseek.keys[0], now), false)
  assert.equal(pickNextKeyId({ keys: deepseek.keys, cursor: 0 }, now), undefined)
})

test('pickProbeTarget:渠道开关关闭时限流密钥完全不参与探测调度', () => {
  const now = 1_000_000
  const keys = [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 1000, cooldownReason: BALANCE_COOLDOWN_REASON }]
  // 显式关闭优先于适配器默认:余额型渠道也一样被挡——放行权威是开关,
  // 不是密钥上的 cooldownReason 标记。
  const disabled = { provider: 'deepseek', probeWhileLimited: false, keys }
  const adapterIdOf = () => 'deepseek-balance'
  const queue = ['k1']
  assert.ok(pickProbeTarget(queue, disabled, now, adapterIdOf).exhausted)
  // 关闭只是"不探",不是"剔除":目标必须留在队列里,否则下一轮再也轮不到。
  assert.deepEqual(queue, ['k1'])
  // 显式开启优先于适配器默认:非余额渠道也能开。
  const enabled = { provider: 'p1', probeWhileLimited: true, keys: [{ id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 1000, cooldownReason: '' }] }
  assert.deepEqual(
    pickProbeTarget(['k1'], enabled, now, () => 'zhipu-coding-plan').target,
    'k1')
})

test('pickProbeTarget:非余额型渠道默认不参与探测调度', () => {
  const now = 1_000_000
  const p1 = { provider: 'p1', keys: [
    // 429 指数退避 / 无套餐 / 调用兜底欠费:探测它们只会继续吃 429,
    // 把退避越拉越长,默认必须继续跳过。
    { id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 1000, cooldownReason: '' },
  ] }
  assert.ok(pickProbeTarget(['k1'], p1, now, () => 'zhipu-coding-plan').exhausted)
})

test('isProbeEligible 由渠道开关决定,不看 cooldownReason', () => {
  const now = 1_000_000
  const base = { health: 'limited', cooldownUntil: now + 1000 }
  // 开关开:冷却中也可探,与 reason 无关。
  assert.equal(isProbeEligible({ ...base, cooldownReason: BALANCE_COOLDOWN_REASON }, now, true), true)
  assert.equal(isProbeEligible({ ...base, cooldownReason: '' }, now, true), true)
  // 开关关(含缺省):冷却中一律不可探,即便带着 balance 标记。
  assert.equal(isProbeEligible({ ...base, cooldownReason: BALANCE_COOLDOWN_REASON }, now, false), false)
  assert.equal(isProbeEligible({ ...base, cooldownReason: BALANCE_COOLDOWN_REASON }, now), false)
  // 到期后开关无关,都恢复可探。
  assert.equal(isProbeEligible({ ...base, cooldownReason: '' }, now + 2000, false), true)
  // 无效与值缺失一律不可探,与开关无关。
  assert.equal(isProbeEligible({ health: 'invalid', cooldownUntil: 0 }, now, true), false)
  assert.equal(isProbeEligible({ health: 'limited', cooldownUntil: 0, valueMissing: true }, now, true), false)
})

test('BALANCE_COOLDOWN_MS 固定 30 天,端到端落在 30 天后', () => {
  // 需求:余额型密钥按"不可用但可恢复"处理,冷却取 30 天。
  // 这里必须写字面量——只断言"结果等于常量自身"的话,把常量改回 3 小时
  // 测试依旧全绿,这次改动最大的语义变化就没有任何保护。
  assert.equal(BALANCE_COOLDOWN_MS, 30 * 24 * 60 * 60_000)
  assert.equal(BALANCE_COOLDOWN_MS, 2_592_000_000)
  const now = 1_000_000
  const verdict = healthFromQuota(
    { status: 'ok', windows: [{ tier: 'balance', remainingValue: 0 }] }, 'ok', 0, now)
  assert.equal(verdict.cooldownUntil - now, 2_592_000_000)
})

test('BALANCE_ADAPTER_IDS 与真实产出 balance 窗口的适配器集合一致', async () => {
  // 判定口径是"适配器会不会产出 tier==='balance' 窗口",因为 healthFromQuota
  // 只看窗口 tier。用源码字符串断言会被 import 语句骗过(标识符在 import 里
  // 出现过就通过),必须真跑一遍 query()。
  const { QUOTA_ADAPTERS } = await import('./quota/registry.js')
  // 每个适配器一份真正能被解析成功的最小响应(不能靠抛错跳过,否则测试对
  // "它不产出余额窗口"没有任何证明力)。只关心 windows 里有没有 balance。
  const fixtures = {
    'zhipu-coding-plan': {
      success: true,
      data: {
        level: 'lite',
        limits: [{
          type: 'CREDIT_LIMIT', unit: 3, number: 5,
          usage: 1000, remaining: 0, currentValue: 1000, nextResetTime: 1_800_000_000_000,
        }],
      },
    },
    'kimi-coding-plan': { usages: { limit_5h: { used_ratio: 0.1 } } },
    'minimax-coding-plan': {
      base_resp: { status_code: 0 },
      model_remains: [{
        model_name: 'general',
        current_interval_status: 1,
        current_interval_remaining_percent: 90,
        current_weekly_status: 3,
        current_weekly_remaining_percent: 100,
      }],
    },
    'opencode-go': { usage: { rolling: { percent: 10 } } },
    'command-code': {
      credits: { monthlyCredits: 100, purchasedCredits: 0, freeCredits: 0 },
      totalCost: 50,
      data: { planId: 'individual-pro' },
    },
    'deepseek-account': {},
    'deepseek-balance': { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] },
    'openrouter-credits': { data: { total_credits: 10, total_usage: 1 } },
    // magpie 只认 data 数组里的卡片;kind='balance' 的卡片才产余额窗口。
    'magpie-quotas': { data: [{ provider: 'p1', kind: 'balance', balance: '¥356.81' }] },
    // 以下为 2026-12 移植的上游新增适配器:能产出 balance 窗口的必须登记进
    // BALANCE_ADAPTER_IDS,否则余额耗尽后不会继续参与探测、充值也无法自动恢复。
    'siliconflow-balance': { data: { totalBalance: '1.00' } },
    'ollama-cloud': { included: { balance_usd: 1 } },
    'moonshot-balance': { data: { available_balance: '1.00' } },
    'zhipu-balance': { data: { availableBalance: '1.00' } },
    'mimo': { data: { balance: '1.00' } },
    'stepfun': { balance: '1.00' },
    // 中转型适配器必须带 baseUrl;给它们各一份最小可用响应。
    'sub2api': { provider: 'sub2api', baseUrl: 'https://relay.example.com/v1', body: { balance: 1 } },
    'new-api': {
      provider: 'newapi',
      baseUrl: 'https://relay.example.com/v1',
      body: { data: { total_available: 500_000 } },
    },
    // 以下两个只产出百分比窗口,不算余额型;提供可成功解析的完整响应。
    'cline-pass': { success: true, data: { limits: [{ type: 'five_hour', percentUsed: 10 }] } },
    'openkodo-plan': { api_version: 1, window_5h_used_pct: 10 },
  }
  const producesBalance = []
  for (const adapter of QUOTA_ADAPTERS) {
    // deepseek-account 走账号会话读取(usesApiKey=false),不吃 HTTP 响应体:
    // 单独注入 readAccountBalance 才能跑通,否则它只报 signed-out。
    if (adapter.id === 'deepseek-account') {
      const result = await adapter.query({
        provider: 'deepseek-account',
        apiKey: '',
        readAccountBalance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '1.00' }] }),
      })
      if (Array.isArray(result?.windows) && result.windows.some(window => window?.tier === 'balance')) {
        producesBalance.push(adapter.id)
      }
      continue
    }
    const fixture = fixtures[adapter.id]
    // 新适配器必须补 fixture:漏了就让本测试红,逼作者表态它算不算余额型。
    assert.notEqual(fixture, undefined, `适配器 ${adapter.id} 缺少测试响应体`)
    const body = fixture.body ?? fixture
    let result
    try {
      result = await adapter.query({
        provider: fixture.provider ?? 'test',
        baseUrl: fixture.baseUrl ?? '',
        apiKey: 'k',
        fetchFn: async () => ({ ok: true, status: 200, json: async () => body }),
      })
    } catch (error) {
      assert.fail(`适配器 ${adapter.id} 的测试夹具应能成功解析,实际抛错: ${error?.message ?? error}`)
    }
    const windows = Array.isArray(result?.windows) ? result.windows : []
    assert.ok(windows.length > 0, `适配器 ${adapter.id} 应返回至少一个窗口`)
    if (windows.some(window => window?.tier === 'balance')) producesBalance.push(adapter.id)
  }
  // 集合相等:漏登记会让该渠道的余额密钥既不可轮换也不参与探测;
  // 多登记会让套餐型渠道误开限流探测、把 429 退避越拉越长。
  assert.deepEqual([...producesBalance].sort(), [...BALANCE_ADAPTER_IDS].sort())
})

test('probeWhileLimitedOf:显式设置优先,缺省按适配器推导', () => {
  // 余额型适配器默认开。
  assert.equal(defaultProbeWhileLimited('deepseek-balance'), true)
  assert.equal(defaultProbeWhileLimited('deepseek-account'), true)
  assert.equal(defaultProbeWhileLimited('zhipu-coding-plan'), false)
  assert.equal(defaultProbeWhileLimited('kimi-coding-plan'), false)
  assert.equal(defaultProbeWhileLimited(undefined), false)
  // 未设置 → 走默认。
  assert.equal(probeWhileLimitedOf({}, 'deepseek-balance'), true)
  assert.equal(probeWhileLimitedOf({ probeWhileLimited: undefined }, 'deepseek-balance'), true)
  assert.equal(probeWhileLimitedOf(null, 'deepseek-balance'), true)
  // 显式设置覆盖默认,两个方向都要生效。
  assert.equal(probeWhileLimitedOf({ probeWhileLimited: false }, 'deepseek-balance'), false)
  assert.equal(probeWhileLimitedOf({ probeWhileLimited: true }, 'zhipu-coding-plan'), true)
  // 非布尔脏值回落为默认,不能当成 true。
  assert.equal(probeWhileLimitedOf({ probeWhileLimited: 'yes' }, 'zhipu-coding-plan'), false)
})

test('healthFromQuota:余额冷却不续期,避免每轮探测都判定状态变化', () => {
  const now = 1_000_000
  const payload = { status: 'ok', windows: [{ tier: 'balance', remainingValue: 0, available: false }] }
  const first = healthFromQuota(payload, 'ok', 0, now)
  assert.equal(first.cooldownUntil, now + BALANCE_COOLDOWN_MS)
  // 第二轮仍在余额冷却中:截止时间必须原样保留。否则 settleKeyHealth 每轮
  // 都判 changed,热路径(默认 10 秒一把)会持续全量落盘。
  const second = healthFromQuota(payload, 'limited', 0, now + 10_000, first.cooldownUntil, BALANCE_COOLDOWN_REASON)
  assert.equal(second.cooldownUntil, first.cooldownUntil)
  assert.equal(second.health, 'limited')
  assert.equal(second.cooldownReason, BALANCE_COOLDOWN_REASON)
  // 冷却已过期(理论上不会发生,冷却 30 天)时重新起算,不留悬挂的旧值。
  const expired = healthFromQuota(payload, 'limited', 0, now + 2000, now + 1000, BALANCE_COOLDOWN_REASON)
  assert.equal(expired.cooldownUntil, now + 2000 + BALANCE_COOLDOWN_MS)
  // 上一轮是 429 指数退避(无 balance 标记):必须重新起算 30 天,不能把
  // 429 的短截止时间当成余额冷却的截止时间——写错会让"30 天"只持续 10 分钟。
  const fromBackoff = healthFromQuota(payload, 'limited', 3, now + 5000, now + 600_000, '')
  assert.equal(fromBackoff.cooldownUntil, now + 5000 + BALANCE_COOLDOWN_MS)
  assert.equal(fromBackoff.level, 0)
  assert.equal(fromBackoff.cooldownReason, BALANCE_COOLDOWN_REASON)
  // prevReason 丢失(旧状态文件/手改/快照异常)时也不能退化成每轮续期:
  // 判据只看"是否仍在同一段冷却里",否则截止时间永远往后滚,冷却滚不到头,
  // 且每轮都判 changed 触发全量落盘。
  const lostReason = healthFromQuota(payload, 'limited', 0, now + 10_000, now + 999_999, '')
  assert.equal(lostReason.cooldownUntil, now + 999_999)
})

test('settleKeyHealth:连续余额不足第二次不再判定为变更', () => {
  const now = 1_000_000
  const providers = { deepseek: { provider: 'deepseek', keys: [{ id: 'k1', ref: 'R1', health: 'ok', cooldownUntil: 0, cooldownLevel: 0, cooldownReason: '' }] } }
  const payload = { status: 'ok', windows: [{ tier: 'balance', remainingValue: 0, available: false }] }
  assert.equal(settleKeyHealth(providers, 'deepseek', 'k1', payload, now).changed, true)
  // 同一结论再来一轮:健康/冷却/级别/原因全部一致 → changed=false,不落盘。
  assert.equal(settleKeyHealth(providers, 'deepseek', 'k1', payload, now + 10_000).changed, false)
  assert.equal(providers.deepseek.keys[0].cooldownUntil, now + BALANCE_COOLDOWN_MS)
})

test('pickProbeTarget:不可探密钥移队尾,不阻塞后续可探目标', () => {
  const now = 1_000_000
  const p1 = { provider: 'p1', keys: [
    // k1:退避冷却中不可探;k2:可探。队列顺序 k1 → k2。
    { id: 'k1', ref: 'R1', health: 'limited', cooldownUntil: now + 1000, cooldownReason: '' },
    { id: 'k2', ref: 'R2', health: 'ok' },
  ] }
  const queue = ['k1', 'k2']
  const picked = pickProbeTarget(queue, p1, now)
  // 跳过 k1 选中 k2;k1 被移到队尾,k2 已出队(返回目标)。
  assert.deepEqual(picked.target, 'k2')
  assert.deepEqual(queue, ['k1'])
})

test('normalizeState 保留 cooldownReason 且非法值回落为空', () => {
  const state = normalizeState({ providers: { deepseek: {
    keyRef: 'ref', keys: [
      { id: 'k1', ref: 'r1', health: 'limited', cooldownUntil: 1000, cooldownReason: 'balance' },
      { id: 'k2', ref: 'r2', health: 'limited', cooldownUntil: 1000, cooldownReason: 'hacked' },
    ],
  } } })
  assert.equal(state.providers.deepseek.keys[0].cooldownReason, 'balance')
  assert.equal(state.providers.deepseek.keys[1].cooldownReason, '')
})

test('validateProbeConfig 拒绝非布尔的 fallbackOnFailure', () => {
  assert.equal(validateProbeConfig({ fallbackOnFailure: false }), null)
  assert.equal(validateProbeConfig({ fallbackOnFailure: true }), null)
  assert.notEqual(validateProbeConfig({ fallbackOnFailure: 'false' }), null)
})
