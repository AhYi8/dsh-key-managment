/**
 * Moonshot Kimi pay-as-you-go balance adapter: the prepaid balance of an API
 * key on Moonshot's standard platform (`api.moonshot.cn` / `api.moonshot.ai`).
 *
 * Coding Plan subscriptions (`kimi-coding` / `api.kimi.com/coding`) are handled
 * separately by `kimiAdapter`, which sits ahead of this adapter in the registry.
 *
 * Endpoint: `GET {root}/v1/users/me/balance` with a Bearer key.
 * Response: `{ code, data: { available_balance, voucher_balance, cash_balance }, status }`.
 * Amounts may arrive as numbers or numeric strings.
 *
 * @module token-usage/quota/adapters/moonshot-balance
 */
import { amountOf, fetchJson, hostOf } from "../http.js";
import { QuotaQueryError } from "../types.js";
const CN_ORIGIN = 'https://api.moonshot.cn';
const BALANCE_PATH = '/v1/users/me/balance';
const ROUTES = ['moonshot', 'moonshotai'];
const ROUTE_SET = new Set(ROUTES);
function objectOf(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    return value;
}
function sanitizeMessage(message, apiKey) {
    if (apiKey !== '' && message.includes(apiKey)) {
        return message.replaceAll(apiKey, '***');
    }
    return message;
}
function isMoonshotCnHost(host) {
    return host !== undefined && (host === 'moonshot.cn' || host.endsWith('.moonshot.cn'));
}
function isMoonshotAiHost(host) {
    return host !== undefined && (host === 'moonshot.ai' || host.endsWith('.moonshot.ai'));
}
function isCodingRoute(input) {
    const provider = input.provider.toLowerCase();
    if (provider === 'kimi-coding' || provider.includes('coding'))
        return true;
    const host = hostOf(input.baseUrl);
    if (host !== undefined && (host === 'kimi.com' || host.endsWith('.kimi.com')))
        return true;
    if (input.baseUrl !== undefined && input.baseUrl !== '') {
        try {
            const path = new URL(input.baseUrl).pathname.toLowerCase();
            if (path.includes('/coding'))
                return true;
        }
        catch {
            // Unparseable URLs fall through to route/host checks.
        }
    }
    return false;
}
function resolveEndpoint(baseUrl) {
    if (baseUrl === undefined || baseUrl === '') {
        return { url: `${CN_ORIGIN}${BALANCE_PATH}`, unit: 'cny' };
    }
    try {
        const parsed = new URL(baseUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            const host = parsed.hostname.toLowerCase();
            if (isMoonshotAiHost(host)) {
                return { url: `${parsed.origin}${BALANCE_PATH}`, unit: 'usd' };
            }
            if (isMoonshotCnHost(host)) {
                return { url: `${parsed.origin}${BALANCE_PATH}`, unit: 'cny' };
            }
        }
    }
    catch {
        // Fall through to suffix stripping for custom/relative proxy bases.
    }
    const stripped = baseUrl
        .replace(/\/+$/u, '')
        .replace(/\/(?:openai\/v1|anthropic|beta|v1)$/u, '');
    const unit = isMoonshotAiHost(hostOf(baseUrl)) ? 'usd' : 'cny';
    return { url: `${stripped}${BALANCE_PATH}`, unit };
}
/** The Moonshot Kimi pay-as-you-go balance adapter. */
export const moonshotBalanceAdapter = {
    id: 'moonshot-balance',
    label: 'Moonshot Kimi',
    routes: ROUTES,
    usesApiKey: true,
    matches(input) {
        if (isCodingRoute(input))
            return false;
        if (ROUTE_SET.has(input.provider.toLowerCase()))
            return true;
        const host = hostOf(input.baseUrl);
        return isMoonshotCnHost(host) || isMoonshotAiHost(host);
    },
    async query(ctx) {
        const { url, unit } = resolveEndpoint(ctx.baseUrl);
        const body = await fetchJson(ctx, url, { authorization: `Bearer ${ctx.apiKey}` });
        const record = objectOf(body);
        if (record === undefined) {
            throw new QuotaQueryError('parse', 'response is not an object', { reason: 'unexpected-shape' });
        }
        if (record.status === false || (typeof record.code === 'number' && record.code !== 0)) {
            const rawMsg = typeof record.message === 'string' && record.message !== ''
                ? record.message
                : typeof record.scode === 'string' && record.scode !== ''
                    ? record.scode
                    : 'API error';
            const code = typeof record.code === 'number' || (typeof record.code === 'string' && record.code !== '')
                ? record.code
                : undefined;
            throw new QuotaQueryError('http', sanitizeMessage(rawMsg, ctx.apiKey), {
                reason: 'provider-error',
                ...(code !== undefined ? { providerCode: code } : {}),
            });
        }
        const data = objectOf(record.data) ?? record;
        const available = amountOf(data.available_balance);
        if (available === undefined) {
            throw new QuotaQueryError('parse', 'missing "available_balance"', { reason: 'unexpected-shape' });
        }
        return {
            windows: [{ tier: 'balance', remainingValue: available, unit }],
        };
    },
};
