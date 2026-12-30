/**
 * assistant-usage — teto diário + medição de custo das funções assistentes
 * da Maya/Staff. Runtime (env, store, log); a lógica pura vive em
 * assistant-usage-core.mjs.
 *
 * Store do teto, em ordem:
 * 1. Supabase (RPC atômica `staff_assistant_usage_consume`, migration
 *    20261230_staff_assistant_usage_v1.sql) quando SUPABASE_URL +
 *    SUPABASE_SERVICE_ROLE_KEY/SUPABASE_SECRET_KEY existem — é o teto
 *    "de verdade", compartilhado entre instâncias.
 * 2. Memória da instância (fallback): protege contra loop/abuso numa
 *    instância quente, mas reseta em cold start e não soma entre
 *    instâncias paralelas. É o comportamento até a migration ser aplicada
 *    no Supabase do Staff — mergear este código NÃO quebra a assistente
 *    antes disso, e o log diz qual store decidiu (`store`).
 *
 * Envs (nomes apenas):
 * - STAFF_ASSISTANT_DAILY_USER_LIMIT / STAFF_ASSISTANT_DAILY_PRODUCT_LIMIT
 * - STAFF_ASSISTANT_<PRODUTO>_DAILY_USER_LIMIT / _DAILY_PRODUCT_LIMIT
 * - STAFF_ASSISTANT_USAGE_STORE = auto (default) | supabase | memory
 *   (`supabase` explícito = fail-closed se o store cair)
 * - STAFF_ASSISTANT_USAGE_REQUIRED = true => idem, mesmo em auto
 *   (ligar depois de aplicar a migration)
 * - STAFF_ASSISTANT_PRICE_INPUT_USD_PER_1M / _OUTPUT_ / _CACHED_INPUT_
 *
 * Privacidade: só hashes de sujeito/conversa, tokens e custo estimado.
 * Nunca conteúdo de conversa, dado clínico/financeiro ou segredo.
 */
import {
  buildUsageLog,
  dayKeySaoPaulo,
  decideCap,
  estimateCostUsd,
  hashConversation,
  hashSubject,
  resolveLimits,
  secondsUntilSaoPauloMidnight,
} from './assistant-usage-core.mjs'

declare const Netlify: { env: { get(name: string): string | undefined } }

export type AssistantQuota = {
  allowed: boolean
  /** null | user_daily_limit | product_daily_limit | usage_store_unavailable */
  reason: string | null
  store: 'supabase' | 'memory'
  day: string
  subjectHash: string
  userCountToday: number | null
  productCountToday: number | null
  userDailyLimit: number
  productDailyLimit: number
  retryAfterSeconds: number
  resetsAt: string
}

function env(name: string) {
  try {
    return String(Netlify.env.get(name) || '').trim()
  } catch {
    return String(process.env[name] || '').trim()
  }
}

const LIMIT_ENV_SUFFIXES = ['DAILY_USER_LIMIT', 'DAILY_PRODUCT_LIMIT']

function limitsEnv(product: string) {
  const key = String(product).toUpperCase().replace(/[^A-Z0-9]/g, '_')
  const map: Record<string, string> = {}
  for (const suffix of LIMIT_ENV_SUFFIXES) {
    map[`STAFF_ASSISTANT_${suffix}`] = env(`STAFF_ASSISTANT_${suffix}`)
    map[`STAFF_ASSISTANT_${key}_${suffix}`] = env(`STAFF_ASSISTANT_${key}_${suffix}`)
  }
  return map
}

export function assistantUsageLimits(product: string) {
  return resolveLimits(limitsEnv(product), product)
}

function priceEnv() {
  return {
    STAFF_ASSISTANT_PRICE_INPUT_USD_PER_1M: env('STAFF_ASSISTANT_PRICE_INPUT_USD_PER_1M'),
    STAFF_ASSISTANT_PRICE_OUTPUT_USD_PER_1M: env('STAFF_ASSISTANT_PRICE_OUTPUT_USD_PER_1M'),
    STAFF_ASSISTANT_PRICE_CACHED_INPUT_USD_PER_1M: env('STAFF_ASSISTANT_PRICE_CACHED_INPUT_USD_PER_1M'),
  }
}

function supabaseConfig() {
  const url = (env('SUPABASE_URL') || env('VITE_SUPABASE_URL')).replace(/\/+$/, '')
  const key = env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SECRET_KEY')
  return url && key ? { url, key } : null
}

async function supabaseRpc(fn: string, args: Record<string, unknown>) {
  const config = supabaseConfig()
  if (!config) throw new Error('usage_store_not_configured')
  const headers: Record<string, string> = {
    apikey: config.key,
    'content-type': 'application/json',
  }
  if (!config.key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${config.key}`
  const response = await fetch(`${config.url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) throw new Error(`usage_store_rpc_${response.status}`)
  return response.json().catch(() => null)
}

// --- Fallback em memória (por instância quente) ---------------------------

type MemoryEntry = { requests: number; blocked: number }

function memoryStore(): Map<string, MemoryEntry> {
  const globalRef = globalThis as { __staffAssistantUsage?: Map<string, MemoryEntry> }
  if (!globalRef.__staffAssistantUsage) globalRef.__staffAssistantUsage = new Map()
  return globalRef.__staffAssistantUsage
}

function consumeInMemory(input: {
  product: string
  day: string
  subjectHash: string
  userDailyLimit: number
  productDailyLimit: number
}) {
  const store = memoryStore()
  // Poda dias anteriores e limita o tamanho (instância quente não vaza).
  for (const key of store.keys()) {
    if (!key.includes(`|${input.day}|`)) store.delete(key)
  }
  if (store.size > 10_000) {
    const oldest = store.keys().next().value
    if (oldest) store.delete(oldest)
  }
  const userKey = `${input.product}|${input.day}|${input.subjectHash}`
  const entry = store.get(userKey) || { requests: 0, blocked: 0 }
  let productCount = 0
  for (const [key, value] of store.entries()) {
    if (key.startsWith(`${input.product}|${input.day}|`)) productCount += value.requests
  }
  const decision = decideCap({
    userCount: entry.requests,
    productCount,
    userDailyLimit: input.userDailyLimit,
    productDailyLimit: input.productDailyLimit,
  })
  if (decision.allowed) {
    entry.requests += 1
    productCount += 1
  } else {
    entry.blocked += 1
  }
  store.set(userKey, entry)
  return {
    allowed: decision.allowed,
    reason: decision.reason,
    userCountToday: entry.requests,
    productCountToday: productCount,
  }
}

// --- API pública -----------------------------------------------------------

/**
 * Consome 1 unidade do teto diário (usuário + produto) ANTES de chamar o
 * modelo. Fail-closed quando o teto estoura: `allowed=false` e quem chama
 * responde 429 sem chamar o provedor. Requisição consumida conta mesmo se
 * o provedor falhar depois (custo pode ter incorrido; protege de retry
 * em loop). Validação/auth/redirect fixo acontecem antes e não consomem.
 */
export async function consumeAssistantQuota(input: {
  product: string
  subjectId: string
  now?: Date
}): Promise<AssistantQuota> {
  const now = input.now || new Date()
  const day = dayKeySaoPaulo(now)
  const { userDailyLimit, productDailyLimit } = assistantUsageLimits(input.product)
  const subjectHash = hashSubject(input.product, input.subjectId)
  const retryAfterSeconds = secondsUntilSaoPauloMidnight(now)
  const base = {
    day,
    subjectHash,
    userDailyLimit,
    productDailyLimit,
    retryAfterSeconds,
    resetsAt: new Date(now.getTime() + retryAfterSeconds * 1000).toISOString(),
  }

  const mode = env('STAFF_ASSISTANT_USAGE_STORE').toLowerCase() || 'auto'
  const required = env('STAFF_ASSISTANT_USAGE_REQUIRED').toLowerCase() === 'true'

  if (mode !== 'memory' && supabaseConfig()) {
    try {
      const rows = await supabaseRpc('staff_assistant_usage_consume', {
        p_product: input.product,
        p_subject_hash: subjectHash,
        p_day: day,
        p_user_limit: userDailyLimit,
        p_product_limit: productDailyLimit,
      })
      const row = Array.isArray(rows) ? rows[0] : rows
      if (!row || typeof row.allowed !== 'boolean') throw new Error('usage_store_bad_response')
      return {
        ...base,
        allowed: row.allowed,
        reason: row.reason || null,
        store: 'supabase',
        userCountToday: Number(row.user_count ?? 0),
        productCountToday: Number(row.product_count ?? 0),
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'staff_assistant_usage_store_error',
          product: input.product,
          store: 'supabase',
          error: error instanceof Error ? error.message.slice(0, 80) : 'unknown',
          fallback: mode === 'supabase' || required ? 'fail_closed' : 'memory',
        }),
      )
      if (mode === 'supabase' || required) {
        return {
          ...base,
          allowed: false,
          reason: 'usage_store_unavailable',
          store: 'supabase',
          userCountToday: null,
          productCountToday: null,
        }
      }
      // auto + não-required: cai para memória (migration ainda não
      // aplicada não pode derrubar a assistente que já está no ar).
    }
  } else if (mode === 'supabase' || required) {
    // Store exigido mas não configurado: fail-closed, erro visível.
    console.warn(
      JSON.stringify({
        event: 'staff_assistant_usage_store_error',
        product: input.product,
        store: 'supabase',
        error: 'usage_store_not_configured',
        fallback: 'fail_closed',
      }),
    )
    return {
      ...base,
      allowed: false,
      reason: 'usage_store_unavailable',
      store: 'supabase',
      userCountToday: null,
      productCountToday: null,
    }
  }

  const memory = consumeInMemory({
    product: input.product,
    day,
    subjectHash,
    userDailyLimit,
    productDailyLimit,
  })
  return { ...base, ...memory, store: 'memory' }
}

/**
 * Registra a medição: log estruturado (sempre) + tokens/custo agregados no
 * Supabase (quando o teto veio de lá). Nunca lança — medição não pode
 * derrubar a resposta ao usuário; falha vira warn estruturado.
 */
export async function recordAssistantUsage(input: {
  product: string
  subjectId?: string
  conversationId?: string | null
  model?: string | null
  outcome: string
  quota?: AssistantQuota | null
  usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } | null
  providerStatus?: number | null
}): Promise<{ estimatedCostUsd: number | null; priceKnown: boolean }> {
  const usage = input.usage || { promptTokens: 0, completionTokens: 0, cachedTokens: 0 }
  const { estimatedCostUsd, priceKnown } = input.model
    ? estimateCostUsd(input.model, usage, priceEnv())
    : { estimatedCostUsd: null, priceKnown: false }
  const quota = input.quota || null
  const log = buildUsageLog({
    product: input.product,
    model: input.model || null,
    outcome: input.outcome,
    store: quota?.store || 'none',
    day: quota?.day || dayKeySaoPaulo(),
    subjectHash:
      quota?.subjectHash ||
      (input.subjectId ? hashSubject(input.product, input.subjectId) : null),
    conversationHash: hashConversation(input.conversationId),
    usage,
    estimatedCostUsd,
    priceKnown,
    userCountToday: quota?.userCountToday ?? null,
    productCountToday: quota?.productCountToday ?? null,
    userDailyLimit: quota?.userDailyLimit ?? null,
    productDailyLimit: quota?.productDailyLimit ?? null,
    providerStatus: input.providerStatus ?? null,
  })
  console.log(JSON.stringify(log))

  const hasTokens = Number(usage.promptTokens || 0) + Number(usage.completionTokens || 0) > 0
  if (quota?.store === 'supabase' && hasTokens) {
    try {
      await supabaseRpc('staff_assistant_usage_record', {
        p_product: input.product,
        p_subject_hash: quota.subjectHash,
        p_day: quota.day,
        p_prompt_tokens: Math.max(0, Math.floor(Number(usage.promptTokens || 0))),
        p_completion_tokens: Math.max(0, Math.floor(Number(usage.completionTokens || 0))),
        p_estimated_cost_usd: estimatedCostUsd,
      })
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'staff_assistant_usage_record_error',
          product: input.product,
          error: error instanceof Error ? error.message.slice(0, 80) : 'unknown',
        }),
      )
    }
  }
  return { estimatedCostUsd, priceKnown }
}

/** Corpo 429 claro (contrato aditivo: campos novos, `error` estável). */
export function quotaBlockedBody(quota: AssistantQuota, extra: Record<string, unknown> = {}) {
  return {
    error: 'assistant_daily_limit_reached',
    message:
      quota.reason === 'product_daily_limit'
        ? 'O limite diário de mensagens da Maya neste produto foi atingido. Tente novamente amanhã.'
        : 'Você atingiu o limite diário de mensagens da Maya. Tente novamente amanhã.',
    scope: quota.reason === 'product_daily_limit' ? 'product' : 'user',
    retryAfterSeconds: quota.retryAfterSeconds,
    resetsAt: quota.resetsAt,
    ...extra,
  }
}

/** Corpo 503 quando o store do teto é exigido e está indisponível. */
export function quotaStoreUnavailableBody(extra: Record<string, unknown> = {}) {
  return {
    error: 'assistant_usage_store_unavailable',
    message: 'A Maya está temporariamente indisponível. Tente novamente em instantes.',
    ...extra,
  }
}
