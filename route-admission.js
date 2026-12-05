/**
 * 自有 HTTP 路由的宿主准入校验。
 *
 * 本插件的 `/dsh-key-managment/api` 能改密钥池:加密钥、删密钥、切密钥、
 * 恢复备份、改配置。DSH 的 `webServer.register` 本身不附带任何访问校验,
 * 所以这条路由必须自己向宿主的 `connection` 服务问一次"这个请求是谁"。
 *
 * 为什么必须问:接口对 OPTIONS 无条件 204,且 handler 读体时不校验
 * content-type。浏览器里任何一个无关网页都能用 `text/plain` 这种"简单请求"
 * 绕过预检,把 `{"action":"deleteKey", …}` 直接送到处理器执行——它读不到
 * 返回结果,但动作已经发生。`connection.admit` 会先做 Host/Origin 围栏
 * (不通过回 403),再校验浏览器/API 凭据(不通过回 401)。
 *
 * 取舍:宿主没有 `connection` 服务时不挂载路由,而不是退化成"无校验放行"。
 * 少一个能用功能,好过多一个谁都能敲的后门。
 *
 * @module dsh-key-managment/route-admission
 */

/** 准入无法判定时的状态码:宿主答不上来就不放行。 */
const UNDECIDED = 503

/** 宿主 `admit` 会给出的拒绝状态码。其它值不构成合法判定:
 * 0、小数、1000 这类会让 writeHead 抛错(最终被兜成 400,真实原因丢失)。 */
const ADMISSIBLE_REJECTIONS = new Set([401, 403, 409])

/**
 * 解读一次 `connection.admit` 的返回值。
 *
 * 只有明确带回一个 peer 对象才算放行;明确带回已知 rejection 状态码的
 * 按其状态码拒绝;其余任何形状(undefined、空对象、peer 为假值)都算
 * "答不上来",一律 503——宁可拒绝,也不把没被准入过的请求交给 handler。
 *
 * 宿主当前的 `admit` 是同步的(见 dsh-client-connection 的 admit 实现),
 * 所以这里按同步值判定。若将来宿主改成返回 Promise,这里会落到"答不上来"
 * 分支回 503——表现为功能不可用,而不是放行,方向是安全的;届时需要把
 * {@link admissionOf} 的返回值一起改成 Promise。
 *
 * @param admission admit 的返回值
 * @returns 拒绝时返回状态码;放行时返回 undefined
 */
export function statusOf(admission) {
  if (typeof admission !== 'object' || admission === null) return UNDECIDED
  if ('rejection' in admission) {
    return ADMISSIBLE_REJECTIONS.has(admission.rejection) ? admission.rejection : UNDECIDED
  }
  // 只认对象型 peer:0 / '' / false 这类假值不是宿主会产出的 peer,
  // 用 `typeof peer === 'object'` 一起挡掉。
  const peer = admission.peer
  return typeof peer === 'object' && peer !== null ? undefined : UNDECIDED
}

/**
 * 把"取 connection 服务"的函数包装成逐请求的准入检查。
 *
 * 路由只在能同时注入 `webServer` 与 `connection` 的 fiber 上挂载,所以正常
 * 情况下这里总能读到服务。读不到时返回 503 而不是放行:能走到这一步说明
 * 挂载时机和预期不符,此时放行等于把后门开着。
 *
 * 传整个 `req` 而不是裁剪成 `{ headers }`:宿主自己的调用点传的就是原请求
 * (dsh-client-connection 内部 `this.admit(req)`)。按当前实现只读 headers,
 * 但写死形状会在宿主将来新增 method/url 维度判断时静默放行本该被拒的请求。
 *
 * @param read 请求时读取宿主 connection 服务的函数
 * @returns 准入检查:放行返回 undefined,拒绝返回状态码
 */
export function admissionOf(read) {
  return (req) => {
    let connection
    try {
      connection = read()
    } catch {
      return UNDECIDED
    }
    const admit = connection?.admit
    if (typeof admit !== 'function') return UNDECIDED
    try {
      const verdict = admit.call(connection, req)
      // 宿主的 admit 目前是同步的。若它变成 async,这里判 503(fail-closed),
      // 但要挂一个空 catch:否则被拒的 Promise 会变成 unhandledRejection。
      if (typeof verdict?.then === 'function') {
        verdict.catch(() => {})
        return UNDECIDED
      }
      return statusOf(verdict)
    } catch {
      // admit 自己炸了:判定不存在,不放行。
      return UNDECIDED
    }
  }
}
