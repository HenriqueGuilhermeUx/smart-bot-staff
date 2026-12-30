/**
 * assistant-usage-core — lógica pura de teto diário e medição de custo das
 * funções assistentes da Maya/Staff (`<produto>-assistant.mts`).
 *
 * Sem I/O: quem chama (assistant-usage.mts) lê env, fala com o store
 * (Supabase RPC ou memória da instância) e emite o log. Este módulo só
 * decide e calcula, para ser testável com `node --test` sem bundler.
 *
 * Privacidade: nada aqui aceita conteúdo de conversa. O log estruturado é
 * montado por allowlist de campos (buildUsageLog) e os identificadores vão
 * hasheados (hashId) — sem id cru de usuário, sem dado clínico/financeiro,
 * sem segredo.
 */
import { createHash } from 'node:crypto'

/**
 * Defaults conservadores (decisão registrada na PR):
 * - 100 mensagens/usuário/dia: uso humano intenso de chat operacional fica
 *   muito abaixo disso; um loop de UI ou abuso bate no teto no mesmo dia.
 * - 1.000 mensagens/produto/dia: com gpt-4o-mini, mesmo no pior caso de
 *   prompt que as funções aceitam (histórico truncado + max_tokens 1400),
 *   o custo diário por produto fica na casa de poucos dólares.
 * Ambos são configuráveis por env (global ou por produto); 0 explícito é
 * kill switch (bloqueia tudo), valor inválido cai no default.
 */
export const DEFAULT_USER_DAILY_LIMIT = 100
export const DEFAULT_PRODUCT_DAILY_LIMIT = 1000

const MAX_LIMIT = 1_000_000

export function parseLimit(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = Number(String(raw).trim())
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.min(Math.floor(value), MAX_LIMIT)
}

function productEnvKey(product) {
  return String(product || '').toUpperCase().replace(/[^A-Z0-9]/g, '_')
}

/**
 * Resolve os tetos do produto a partir de um mapa de envs (nomes apenas):
 * STAFF_ASSISTANT_<PRODUTO>_DAILY_USER_LIMIT >
 * STAFF_ASSISTANT_DAILY_USER_LIMIT > default. Idem para o teto do produto.
 */
export function resolveLimits(env, product) {
  const key = productEnvKey(product)
  const source = env && typeof env === 'object' ? env : {}
  return {
    userDailyLimit: parseLimit(
      source[`STAFF_ASSISTANT_${key}_DAILY_USER_LIMIT`] ?? source.STAFF_ASSISTANT_DAILY_USER_LIMIT,
      DEFAULT_USER_DAILY_LIMIT,
    ),
    productDailyLimit: parseLimit(
      source[`STAFF_ASSISTANT_${key}_DAILY_PRODUCT_LIMIT`] ?? source.STAFF_ASSISTANT_DAILY_PRODUCT_LIMIT,
      DEFAULT_PRODUCT_DAILY_LIMIT,
    ),
  }
}

const SP_TIME_ZONE = 'America/Sao_Paulo'

function saoPauloParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const map = {}
  for (const part of parts) map[part.type] = part.value
  return map
}

/** Dia civil (America/Sao_Paulo) no formato YYYY-MM-DD — janela do teto. */
export function dayKeySaoPaulo(date = new Date()) {
  const p = saoPauloParts(date)
  return `${p.year}-${p.month}-${p.day}`
}

/** Segundos até a próxima meia-noite de São Paulo (reset do teto). */
export function secondsUntilSaoPauloMidnight(date = new Date()) {
  const p = saoPauloParts(date)
  const elapsed =
    Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second)
  return Math.max(1, 86_400 - elapsed)
}

/**
 * Preços públicos de lista (USD por 1M de tokens), conferidos em dez/2026.
 * São ESTIMATIVA para medição interna, não fatura: cache, descontos e
 * impostos ficam fora. Modelo fora da tabela => custo null (nunca inventar
 * preço); override por env STAFF_ASSISTANT_PRICE_INPUT_USD_PER_1M,
 * STAFF_ASSISTANT_PRICE_OUTPUT_USD_PER_1M e, opcional,
 * STAFF_ASSISTANT_PRICE_CACHED_INPUT_USD_PER_1M.
 */
export const MODEL_PRICES_USD_PER_1M = {
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2.0 },
}

function parsePrice(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const value = Number(String(raw).trim())
  return Number.isFinite(value) && value >= 0 ? value : null
}

export function priceForModel(model, env = {}) {
  const input = parsePrice(env.STAFF_ASSISTANT_PRICE_INPUT_USD_PER_1M)
  const output = parsePrice(env.STAFF_ASSISTANT_PRICE_OUTPUT_USD_PER_1M)
  if (input !== null && output !== null) {
    const cachedInput = parsePrice(env.STAFF_ASSISTANT_PRICE_CACHED_INPUT_USD_PER_1M)
    return { input, output, cachedInput: cachedInput ?? input, source: 'env' }
  }
  const name = String(model || '').trim().toLowerCase()
  for (const [known, price] of Object.entries(MODEL_PRICES_USD_PER_1M)) {
    // Só o modelo exato ou snapshot datado (gpt-4o-mini-2024-07-18);
    // variantes como *-audio/*-transcribe têm outro preço e ficam null.
    if (name === known || name.startsWith(`${known}-20`)) {
      return { ...price, source: 'table' }
    }
  }
  return null
}

function nonNegativeInt(value) {
  const n = Number(value || 0)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * Custo estimado de uma chamada a partir do `usage` do provedor.
 * usage: { promptTokens, completionTokens, cachedTokens }.
 */
export function estimateCostUsd(model, usage, env = {}) {
  const price = priceForModel(model, env)
  if (!price) return { estimatedCostUsd: null, priceKnown: false }
  const promptTokens = nonNegativeInt(usage?.promptTokens)
  const completionTokens = nonNegativeInt(usage?.completionTokens)
  const cachedTokens = Math.min(nonNegativeInt(usage?.cachedTokens), promptTokens)
  const cost =
    ((promptTokens - cachedTokens) * price.input +
      cachedTokens * price.cachedInput +
      completionTokens * price.output) /
    1_000_000
  return { estimatedCostUsd: Math.round(cost * 1e8) / 1e8, priceKnown: true }
}

/**
 * Decisão do teto a partir das contagens de HOJE (antes desta requisição).
 * Fail-closed: contagem >= teto bloqueia, sem chamar o modelo.
 */
export function decideCap({ userCount, productCount, userDailyLimit, productDailyLimit }) {
  if (nonNegativeInt(userCount) >= userDailyLimit) {
    return { allowed: false, reason: 'user_daily_limit' }
  }
  if (nonNegativeInt(productCount) >= productDailyLimit) {
    return { allowed: false, reason: 'product_daily_limit' }
  }
  return { allowed: true, reason: null }
}

/** Hash estável e opaco do sujeito (usuário/workspace) por produto. */
export function hashSubject(product, subjectId) {
  return createHash('sha256')
    .update(`staff-assistant:${String(product)}:${String(subjectId)}`)
    .digest('hex')
    .slice(0, 32)
}

/** Hash do id de conversa/correlação; null quando o cliente não envia. */
export function hashConversation(conversationId) {
  const value = String(conversationId || '').trim()
  if (!value) return null
  return createHash('sha256').update(`staff-assistant-conversation:${value}`).digest('hex').slice(0, 16)
}

/**
 * Log estruturado de medição (uma linha JSON, agregável por
 * produto/dia/modelo/outcome). Allowlist estrita: qualquer campo fora
 * desta lista — mensagem, contexto, resposta, segredo — é descartado.
 */
export function buildUsageLog(fields = {}) {
  const usage = fields.usage || {}
  const promptTokens = nonNegativeInt(usage.promptTokens)
  const completionTokens = nonNegativeInt(usage.completionTokens)
  const cachedTokens = Math.min(nonNegativeInt(usage.cachedTokens), promptTokens)
  return {
    event: 'staff_assistant_usage',
    ts: fields.ts || new Date().toISOString(),
    product: String(fields.product || '').slice(0, 40),
    model: fields.model ? String(fields.model).slice(0, 80) : null,
    outcome: String(fields.outcome || 'unknown').slice(0, 40),
    store: String(fields.store || 'none').slice(0, 20),
    day: fields.day || null,
    subjectHash: fields.subjectHash || null,
    conversationHash: fields.conversationHash || null,
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: promptTokens + completionTokens,
    estimatedCostUsd:
      fields.estimatedCostUsd === null || fields.estimatedCostUsd === undefined
        ? null
        : Number(fields.estimatedCostUsd),
    priceKnown: fields.priceKnown === true,
    userCountToday: fields.userCountToday ?? null,
    productCountToday: fields.productCountToday ?? null,
    userDailyLimit: fields.userDailyLimit ?? null,
    productDailyLimit: fields.productDailyLimit ?? null,
    providerStatus: fields.providerStatus ?? null,
  }
}
