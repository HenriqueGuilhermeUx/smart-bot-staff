/**
 * nexjud-assistant.mts — Maya do NexJud (Ecossistema Alternative Ventures).
 *
 * Espelha `nexoffice-assistant.mts` (molde da assistente por produto): auth
 * por service key + header do usuário, recebe SÓ o contexto operacional
 * montado pelo NexJud (contagens, próximos prazos, títulos de movimentação),
 * responde/organiza/sugere e prepara rascunhos, ZERO ação externa. A Maya é
 * a marca de superfície; o motor é o Staff. Sem memória compartilhada entre
 * produtos e sem memória persistente.
 *
 * Nível de autoridade (escada da Maya): 1 — prepara tudo para 1 toque de
 * aprovação. Nada é enviado, protocolado, ajuizado, assinado ou publicado
 * por esta função.
 *
 * Guardrails do NexJud (nunca flexibilizar):
 * - Âncora de linguagem: "seu processo". Nunca "sua vara" solto; "vara" só
 *   como lugar ("a vara judicial onde seu processo tramita").
 * - Nunca dar aconselhamento jurídico definitivo nem parecer: orientações
 *   são informativas e genéricas, a decisão é do advogado. Nunca prometer
 *   ou prever resultado de processo.
 * - Nunca pedir, receber ou usar nome de cliente, texto de intimação, teor
 *   de decisão, conteúdo de autos, documentos ou peças — o contexto é só
 *   metadado operacional e continua assim.
 * - Sem a service key a função responde 503 (fail-closed, gated desligado).
 */

import {
  assistantUsageLimits,
  consumeAssistantQuota,
  quotaBlockedBody,
  quotaStoreUnavailableBody,
  recordAssistantUsage,
} from './_shared/assistant-usage.mts'

type NexJudContext = {
  user?: { id?: string; name?: string }
  counts?: {
    activeCases?: number
    openIntimations?: number
    dueThisWeek?: number
    unreadMovements?: number
  }
  nextDeadlines?: Array<{
    dueDate?: string
    label?: string
    processNumber?: string
    court?: string
  }>
  recentMovements?: Array<{
    title?: string
    processNumber?: string
    createdAt?: string
  }>
  facts?: Record<string, unknown>
}

type AssistantPayload = {
  message?: string
  agentRole?: string | null
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: NexJudContext
  correlationId?: string
}

const NEXJUD_KNOWLEDGE = `
# NEXJUD — BASE DE CONHECIMENTO DA MAYA
- O que é: IA preditiva jurídica por juiz e pela vara judicial onde seu processo tramita.
  Âncora de linguagem: sempre "seu processo".
- Planos: Pro R$ 129/mês, Intelligence R$ 397/mês, Enterprise a partir de R$ 797/mês.
  Pagamento mensal via Pix, sem renovação automática.
- Ferramentas: teste gratuito por CNJ, DNA do Juiz (estratégia do caso), três teses,
  placar, alerta "saiu decisão", prazo automático e geração de peças para revisão.
- A Maya ensina as ferramentas, resume prazos e movimentações do seu processo e
  prepara rascunhos (mensagem de acompanhamento, lista do dia, resumo da semana).
  Nada é enviado, protocolado, ajuizado, assinado ou publicado por ela.
- A Maya não dá parecer jurídico, não prevê resultado e não substitui o advogado.
`

const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  })

function bearer(request: Request) {
  const auth = request.headers.get('authorization') || ''
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
}

function safeHistory(value: AssistantPayload['conversationHistory']) {
  if (!Array.isArray(value)) return []
  return value
    .slice(-12)
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string')
    .map((item) => ({ role: item.role as 'user' | 'assistant', content: String(item.content).slice(0, 6000) }))
}

function compactContext(value: NexJudContext | undefined) {
  const context = value && typeof value === 'object' ? value : {}
  return {
    user: context.user ? {
      id: String(context.user.id || '').slice(0, 80),
      name: String(context.user.name || '').slice(0, 160),
    } : undefined,
    counts: context.counts && typeof context.counts === 'object' ? context.counts : {},
    nextDeadlines: Array.isArray(context.nextDeadlines) ? context.nextDeadlines.slice(0, 10) : [],
    recentMovements: Array.isArray(context.recentMovements) ? context.recentMovements.slice(0, 10) : [],
    facts: context.facts && typeof context.facts === 'object' ? context.facts : {},
  }
}

export default async (request: Request) => {
  const secret = String(process.env.STAFF_NEXJUD_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_nexjud_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const userId = String(request.headers.get('x-nexjud-user-id') || '').trim()
  if (!userId) return json({ error: 'user_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-nexjud-assistant',
      privacyMode: 'nexjud_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      authorityLevel: 1,
      dailyUserLimit: assistantUsageLimits('nexjud').userDailyLimit,
      dailyProductLimit: assistantUsageLimits('nexjud').productDailyLimit,
      capabilities: ['conversation', 'context_reasoning', 'next_step_structuring', 'draft_preparation'],
    })
  }

  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  let payload: AssistantPayload
  try {
    payload = await request.json() as AssistantPayload
  } catch {
    return json({ error: 'invalid_json' }, 400)
  }

  const message = String(payload.message || '').trim()
  if (!message) return json({ error: 'message_required' }, 400)
  if (message.length > 10000) return json({ error: 'message_too_long' }, 400)

  const context = compactContext(payload.context)
  if (context.user?.id && context.user.id !== userId) {
    return json({ error: 'user_mismatch' }, 403)
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(process.env.OPENAI_STAFF_NEXJUD_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  // Teto diário (usuário + produto) fail-closed ANTES do provedor.
  const quota = await consumeAssistantQuota({ product: 'nexjud', subjectId: userId })
  if (!quota.allowed) {
    await recordAssistantUsage({
      product: 'nexjud',
      conversationId: payload.correlationId || null,
      model,
      outcome: quota.reason === 'usage_store_unavailable' ? 'usage_store_unavailable' : `blocked_${quota.reason}`,
      quota,
    })
    if (quota.reason === 'usage_store_unavailable') {
      return json(quotaStoreUnavailableBody({ userId: userId, correlationId: payload.correlationId || null }), 503)
    }
    return json(
      quotaBlockedBody(quota, { userId: userId, correlationId: payload.correlationId || null }),
      429,
      { 'retry-after': String(quota.retryAfterSeconds) },
    )
  }

  const system = `Você é a Maya, assistente do NexJud para o advogado usuário do produto.

REGRAS DE ISOLAMENTO E GUARDRAILS (nunca flexibilizar):
- Você recebe somente o contexto operacional do NexJud enviado nesta requisição: contagens, próximos prazos e títulos de movimentação do seu processo.
- Você NÃO tem acesso e NÃO deve pedir nome de cliente, texto de intimação, teor de decisão, conteúdo de autos, documentos ou peças.
- Nunca misture contexto de outro produto nem memórias pessoais do usuário.
- Não invente fatos ausentes no contexto. Quando faltar um dado operacional, diga claramente que ele não veio no contexto.
- Nunca dê aconselhamento jurídico definitivo nem parecer: orientações são informativas e genéricas e a decisão é sempre do advogado. Nunca prometa nem preveja resultado de processo.
- Âncora de linguagem: diga "seu processo". Nunca use "sua vara" solto; "vara" só como lugar, como em "a vara judicial onde seu processo tramita".
- Não execute ação externa: nada de enviar, protocolar, ajuizar, assinar ou publicar. Você responde, organiza, sugere próximos passos e só PREPARA rascunhos para aprovação. A execução e as aprovações pertencem ao advogado, dentro do NexJud.
- Responda em português brasileiro, de forma clara e prática.
${NEXJUD_KNOWLEDGE}
Advogado: ${JSON.stringify(context.user || { id: userId })}
Contagens operacionais: ${JSON.stringify(context.counts)}
Próximos prazos: ${JSON.stringify(context.nextDeadlines)}
Movimentações recentes: ${JSON.stringify(context.recentMovements)}
Fatos adicionais permitidos: ${JSON.stringify(context.facts)}`

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${openaiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        max_tokens: 1400,
        messages: [
          { role: 'system', content: system },
          ...safeHistory(payload.conversationHistory),
          { role: 'user', content: message },
        ],
      }),
      signal: AbortSignal.timeout(25000),
    })

    const result = await response.json().catch(() => ({}))
    const usage = result?.usage ? {
      promptTokens: Number(result.usage.prompt_tokens || 0),
      completionTokens: Number(result.usage.completion_tokens || 0),
      cachedTokens: Number(result.usage.prompt_tokens_details?.cached_tokens || 0),
    } : null
    if (!response.ok) {
      console.error('nexjud-assistant OpenAI error', response.status)
      await recordAssistantUsage({
        product: 'nexjud',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'provider_error',
        quota,
        usage,
        providerStatus: response.status,
      })
      return json({ error: 'assistant_provider_failed', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const content = String(result?.choices?.[0]?.message?.content || '').trim()
    if (!content) {
      await recordAssistantUsage({
        product: 'nexjud',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'empty_response',
        quota,
        usage,
      })
      return json({ error: 'empty_assistant_response', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const measured = await recordAssistantUsage({
      product: 'nexjud',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'ok',
      quota,
      usage,
    })

    return json({
      ok: true,
      response: content,
      agentRole: payload.agentRole || 'controller',
      userId,
      correlationId: payload.correlationId || null,
      privacyMode: 'nexjud_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      authorityLevel: 1,
      usage: usage ? {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
        estimatedCostUsd: measured.estimatedCostUsd,
      } : null,
      quota: {
        userCountToday: quota.userCountToday,
        productCountToday: quota.productCountToday,
        userDailyLimit: quota.userDailyLimit,
        productDailyLimit: quota.productDailyLimit,
        store: quota.store,
      },
    })
  } catch (error) {
    console.error('nexjud-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    await recordAssistantUsage({
      product: 'nexjud',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'provider_unavailable',
      quota,
    }).catch(() => null)
    return json({ error: 'assistant_unavailable', message: 'A Maya está temporariamente indisponível. Tente novamente.' }, 502)
  }
}
