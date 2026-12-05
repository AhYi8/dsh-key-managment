/**
 * 一次性探测脚本：只读 MiniMax 额度接口的"字段结构"，不输出任何字段值。
 *
 * 目的：确认 `coding_plan/remains` 的返回体里到底有没有"套餐等级"字段。
 * 上游 token-usage 的 minimax 适配器只解析了状态、剩余百分比、重置时间三组
 * 字段，其余一律丢弃，所以从现有代码和已落盘的探测快照里都看不出等级信息。
 *
 * 安全边界：
 * - 密钥从 DSH 凭据文件读取，只用于 Authorization 头，绝不打印、不落盘。
 * - 输出只包含字段路径 + 值类型/长度，不含任何字段值。
 * - 只发一次 GET，不写任何状态文件、不修改密钥池。
 *
 * 用法：
 *   node scripts/probe-minimax-shape.mjs <凭据引用名>
 * 例：
 *   node scripts/probe-minimax-shape.mjs KEYMGR_MINIMAX_CN_D5C148_K_44EAFEF728B1
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 国内站额度端点；国际站同路径，换 api.minimax.io。 */
const ENDPOINT = 'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains'
/** DSH 凭据文件位置。 */
const CREDENTIALS_PATH = join(homedir(), '.dsh', '.credentials.yaml')

/**
 * 从 YAML 凭据文件里取一个 ref 的值。
 *
 * 只做最小解析：文件结构固定为 `refs:` 下两空格缩进的 `REF: 值` 一行。
 * 引入完整 YAML 解析器属于为一次性脚本增依赖，不划算；解析不到就明确报错，
 * 不做模糊匹配。
 *
 * @param text 凭据文件全文
 * @param ref 目标引用名
 * @returns 引用对应的密钥值
 */
function readCredential(text, ref) {
  const lines = text.split(/\r?\n/u)
  const prefix = `  ${ref}:`
  const line = lines.find(candidate => candidate.startsWith(prefix))
  if (line === undefined) {
    throw new Error(`凭据文件里找不到引用 ${ref}`)
  }
  // 值可能带引号，也可能裸写；两种都去掉外层引号。
  const raw = line.slice(prefix.length).trim()
  return raw.replace(/^['"]|['"]$/gu, '')
}

/**
 * 递归描述一个 JSON 值的结构：只吐字段路径与类型，不吐值。
 * @param value 任意 JSON 值
 * @param path 当前路径前缀
 * @param out 收集结果
 * @param depth 当前深度（防环，虽然 JSON 不会有环）
 */
function describeShape(value, path, out, depth = 0) {
  if (depth > 6) {
    out.push(`${path} : <深度截断>`)
    return
  }
  if (Array.isArray(value)) {
    out.push(`${path} : array[${String(value.length)}]`)
    // 只看第一个元素：同一数组内的元素形状一致，全扫只是重复。
    if (value.length > 0) describeShape(value[0], `${path}[0]`, out, depth + 1)
    return
  }
  if (value !== null && typeof value === 'object') {
    out.push(`${path} : object{${String(Object.keys(value).length)}}`)
    for (const [key, child] of Object.entries(value)) {
      describeShape(child, `${path}.${key}`, out, depth + 1)
    }
    return
  }
  if (typeof value === 'string') {
    // 字符串只报长度，不报内容——等级字段是不是存在靠键名判断就够了。
    out.push(`${path} : string(len=${String(value.length)})`)
    return
  }
  out.push(`${path} : ${value === null ? 'null' : typeof value}`)
}

const ref = process.argv[2]
if (ref === undefined || ref === '') {
  console.error('用法：node scripts/probe-minimax-shape.mjs <凭据引用名>')
  process.exit(1)
}

const credentialText = await readFile(CREDENTIALS_PATH, 'utf8')
const apiKey = readCredential(credentialText, ref)
if (apiKey === '') {
  throw new Error(`引用 ${ref} 的值为空`)
}

const response = await fetch(ENDPOINT, {
  method: 'GET',
  headers: { authorization: `Bearer ${apiKey}` },
  signal: AbortSignal.timeout(15_000),
})

console.log(`HTTP ${String(response.status)} ${response.headers.get('content-type') ?? ''}`)
const body = await response.json()

const shape = []
describeShape(body, '$', shape)
console.log('\n=== 返回体字段结构（不含任何值） ===')
for (const line of shape) console.log(line)

// 单独点出所有可能承载"套餐等级"的键名，方便人工判读。
const PLAN_HINT = /plan|level|tier|combo|package|subscription|grade|edition/iu
const hints = shape.filter(line => PLAN_HINT.test(line.split(' : ')[0] ?? ''))
console.log('\n=== 疑似套餐等级字段 ===')
if (hints.length === 0) {
  console.log('（无）')
} else {
  for (const line of hints) console.log(line)
}
