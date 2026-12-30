import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import {
  DEFAULT_PRODUCT_DAILY_LIMIT,
  DEFAULT_USER_DAILY_LIMIT,
  buildUsageLog,
  dayKeySaoPaulo,
  decideCap,
  estimateCostUsd,
  hashConversation,
  hashSubject,
  parseLimit,
  priceForModel,
  resolveLimits,
  secondsUntilSaoPauloMidnight,
} from '../netlify/functions/_shared/assistant-usage-core.mjs'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const mydatamed = await read('../netlify/functions/mydatamed-assistant.mts')
const nexa = await read('../netlify/functions/nexa-personal-assistant.mts')
const nexoffice = await read('../netlify/functions/nexoffice-assistant.mts')
const modo = await read('../netlify/functions/modo-assistant.mts')
const nexjud = await read('../netlify/functions/nexjud-assistant.mts')
const mindsteps = await read('../netlify/functions/mindsteps-assistant.mts')
const sindcopilot = await read('../netlify/functions/sindcopilot-assistant.mts')
const mindcompliance = await read('../netlify/functions/mindcompliance-assistant.mts')
const runtime = await read('../netlify/functions/_shared/assistant-usage.mts')
const migration = await read('../supabase/migrations/20261230_staff_assistant_usage_v1.sql')

test('defaults conservadores e override por env (global e por produto)', () => {
  assert.equal(DEFAULT_USER_DAILY_LIMIT, 100)
  assert.equal(DEFAULT_PRODUCT_DAILY_LIMIT, 1000)
  assert.deepEqual(resolveLimits({}, 'mydatamed'), {
    userDailyLimit: 100,
    productDailyLimit: 1000,
  })
  assert.deepEqual(
    resolveLimits({ STAFF_ASSISTANT_DAILY_USER_LIMIT: '25' }, 'nexa'),
    { userDailyLimit: 25, productDailyLimit: 1000 },
  )
  // Override do produto vence o global.
  assert.deepEqual(
    resolveLimits(
      {
        STAFF_ASSISTANT_DAILY_USER_LIMIT: '25',
        STAFF_ASSISTANT_NEXA_DAILY_USER_LIMIT: '10',
        STAFF_ASSISTANT_NEXA_DAILY_PRODUCT_LIMIT: '200',
      },
      'nexa',
    ),
    { userDailyLimit: 10, productDailyLimit: 200 },
  )
})

test('env inválida cai no default; 0 explícito é kill switch', () => {
  assert.equal(parseLimit('abc', 100), 100)
  assert.equal(parseLimit('-5', 100), 100)
  assert.equal(parseLimit('', 100), 100)
  assert.equal(parseLimit(undefined, 100), 100)
  assert.equal(parseLimit('0', 100), 0)
  assert.equal(parseLimit('12.9', 100), 12)
})

test('decideCap é fail-closed no limite (usuário antes do produto)', () => {
  const limits = { userDailyLimit: 3, productDailyLimit: 5 }
  assert.deepEqual(decideCap({ userCount: 2, productCount: 4, ...limits }), {
    allowed: true,
    reason: null,
  })
  assert.deepEqual(decideCap({ userCount: 3, productCount: 4, ...limits }), {
    allowed: false,
    reason: 'user_daily_limit',
  })
  assert.deepEqual(decideCap({ userCount: 0, productCount: 5, ...limits }), {
    allowed: false,
    reason: 'product_daily_limit',
  })
  assert.equal(
    decideCap({ userCount: 0, productCount: 0, userDailyLimit: 0, productDailyLimit: 5 }).allowed,
    false,
  )
})

test('janela diária é o dia civil de São Paulo', () => {
  // 2026-12-30T02:30Z = 2026-12-29 23:30 em São Paulo (UTC-3).
  assert.equal(dayKeySaoPaulo(new Date('2026-12-30T02:30:00Z')), '2026-12-29')
  assert.equal(dayKeySaoPaulo(new Date('2026-12-30T03:00:00Z')), '2026-12-30')
  assert.equal(secondsUntilSaoPauloMidnight(new Date('2026-12-30T02:30:00Z')), 1800)
  assert.equal(secondsUntilSaoPauloMidnight(new Date('2026-12-30T03:00:00Z')), 86_400)
})

test('custo estimado: tabela, cache, snapshot datado e modelo desconhecido', () => {
  // gpt-4o-mini: 0.15 input / 0.075 cached / 0.60 output por 1M.
  const cost = estimateCostUsd('gpt-4o-mini', {
    promptTokens: 10_000,
    completionTokens: 1_000,
    cachedTokens: 4_000,
  })
  assert.equal(cost.priceKnown, true)
  assert.equal(cost.estimatedCostUsd, 0.0018) // 6k*0.15 + 4k*0.075 + 1k*0.60, /1M
  assert.equal(
    estimateCostUsd('gpt-4o-mini-2024-07-18', { promptTokens: 1_000_000, completionTokens: 0 })
      .estimatedCostUsd,
    0.15,
  )
  // Variante com outro preço e modelo fora da tabela: custo null, nunca inventado.
  assert.deepEqual(
    estimateCostUsd('gpt-4o-mini-transcribe', { promptTokens: 1000, completionTokens: 1000 }),
    { estimatedCostUsd: null, priceKnown: false },
  )
  assert.equal(priceForModel('modelo-x'), null)
  // Override por env.
  assert.equal(
    estimateCostUsd(
      'modelo-x',
      { promptTokens: 1_000_000, completionTokens: 1_000_000 },
      {
        STAFF_ASSISTANT_PRICE_INPUT_USD_PER_1M: '1',
        STAFF_ASSISTANT_PRICE_OUTPUT_USD_PER_1M: '2',
      },
    ).estimatedCostUsd,
    3,
  )
})

test('hashes são opacos, estáveis e separados por produto', () => {
  const a = hashSubject('mydatamed', 'prof-123')
  assert.equal(a, hashSubject('mydatamed', 'prof-123'))
  assert.notEqual(a, hashSubject('nexa', 'prof-123'))
  assert.match(a, /^[a-f0-9]{32}$/)
  assert.ok(!a.includes('prof-123'))
  assert.equal(hashConversation(''), null)
  assert.equal(hashConversation(null), null)
  assert.match(hashConversation('conv-1'), /^[a-f0-9]{16}$/)
})

test('log de medição é allowlist: conteúdo e segredo não entram', () => {
  const log = buildUsageLog({
    product: 'mydatamed',
    model: 'gpt-4o-mini',
    outcome: 'ok',
    store: 'supabase',
    day: '2026-12-30',
    subjectHash: hashSubject('mydatamed', 'prof-123'),
    conversationHash: hashConversation('conv-1'),
    usage: { promptTokens: 100, completionTokens: 50, cachedTokens: 10 },
    estimatedCostUsd: 0.0001,
    priceKnown: true,
    userCountToday: 3,
    productCountToday: 9,
    userDailyLimit: 100,
    productDailyLimit: 1000,
    // Campos que NUNCA podem vazar para o log:
    message: 'conteúdo da conversa',
    response: 'resposta',
    context: { agenda: [] },
    apiKey: 'segredo',
  })
  const serialized = JSON.stringify(log)
  assert.ok(!serialized.includes('conteúdo'))
  assert.ok(!serialized.includes('segredo'))
  assert.ok(!('message' in log) && !('response' in log) && !('context' in log))
  assert.equal(log.event, 'staff_assistant_usage')
  assert.equal(log.totalTokens, 150)
  assert.equal(log.cachedTokens, 10)
})

test('as oito assistentes consomem o teto antes do provedor e respondem 429 claro', () => {
  for (const [name, src, product] of [
    ['mydatamed', mydatamed, 'mydatamed'],
    ['nexa', nexa, 'nexa'],
    ['nexoffice', nexoffice, 'nexoffice'],
    ['modo', modo, 'modo'],
    ['nexjud', nexjud, 'nexjud'],
    ['mindsteps', mindsteps, 'mindsteps'],
    ['sindcopilot', sindcopilot, 'sindcopilot'],
    ['mindcompliance', mindcompliance, 'mindcompliance'],
  ]) {
    assert.match(src, /consumeAssistantQuota/, name)
    assert.match(src, new RegExp(`product: '${product}'`), name)
    assert.match(src, /quotaBlockedBody\(quota/, name)
    assert.match(src, /429/, name)
    assert.match(src, /'retry-after'/, name)
    assert.match(src, /recordAssistantUsage/, name)
    assert.match(src, /estimatedCostUsd: measured\.estimatedCostUsd/, name)
    // O consumo do teto vem ANTES da chamada ao provedor.
    assert.ok(
      src.indexOf('await consumeAssistantQuota') < src.indexOf('https://api.openai.com'),
      `${name}: teto antes do OpenAI`,
    )
  }
  // Nexa: teto também antes da rota de capability (browser action custa).
  assert.ok(nexa.indexOf('await consumeAssistantQuota') < nexa.indexOf('staff-capabilities'))
  // MyDataMed: redirect clínico não consome teto (só medição).
  assert.match(mydatamed, /outcome: 'clinical_redirect'/)
  assert.ok(mydatamed.indexOf('clinical_redirect') < mydatamed.indexOf('await consumeAssistantQuota'))
})

test('runtime: fallback em memória, fail-closed quando store é exigido', () => {
  assert.match(runtime, /STAFF_ASSISTANT_USAGE_STORE/)
  assert.match(runtime, /STAFF_ASSISTANT_USAGE_REQUIRED/)
  assert.match(runtime, /staff_assistant_usage_consume/)
  assert.match(runtime, /staff_assistant_usage_record/)
  assert.match(runtime, /usage_store_unavailable/)
  assert.match(runtime, /assistant_daily_limit_reached/)
  // Medição nunca lança para quem chama.
  assert.match(runtime, /Nunca lança/)
})

test('migration: tabela agregada, RLS sem policy pública, RPC atômica só service_role', () => {
  assert.match(migration, /create table if not exists public\.staff_assistant_usage_daily/)
  assert.match(migration, /enable row level security/)
  assert.match(migration, /revoke all privileges on table public\.staff_assistant_usage_daily/)
  assert.match(migration, /pg_advisory_xact_lock/)
  assert.match(migration, /security definer/)
  assert.match(migration, /grant execute on function public\.staff_assistant_usage_consume/)
  assert.match(migration, /to service_role/)
  // Sem conteúdo de conversa nem id cru na tabela.
  assert.doesNotMatch(migration, /message|content|subject_id|user_id/)
})
