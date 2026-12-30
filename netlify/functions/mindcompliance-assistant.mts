import { MINDCOMPLIANCE_KNOWLEDGE, MINDCOMPLIANCE_KNOWLEDGE_VERSION } from './_shared/mindcompliance-knowledge.mts'

/**
 * Maya do MindCompliance / NR1Check — assistente conversacional da empresa.
 *
 * Molde: `nexoffice-assistant.mts` (assistente por produto do Staff).
 * Auth por service key + header da empresa; recebe SOMENTE o contexto
 * operacional montado pelo NR1Check (dados da empresa, contagens agregadas,
 * níveis de risco por dimensão, status de documentos/PGR, próximos passos).
 *
 * Guardrails (Nível 0 responde / Nível 1 prepara — nunca executa):
 * - Nunca garante adequação legal nem dá parecer jurídico/técnico definitivo.
 * - Sempre lembra que o diagnóstico não substitui parecer técnico/jurídico.
 * - Nunca acessa respostas individuais da avaliação psicossocial: só o
 *   agregado atravessa (regra de LGPD do mapeamento Fase 1).
 * - Zero ação externa: não envia, publica, assina, agenda ou cobra nada.
 * - Uma Maya por produto, sem memória compartilhada entre produtos e sem
 *   memória persistente: cada conversa começa do contexto da requisição.
 */

import {
  assistantUsageLimits,
  consumeAssistantQuota,
  quotaBlockedBody,
  quotaStoreUnavailableBody,
  recordAssistantUsage,
} from './_shared/assistant-usage.mts'

type CompanyContext = {
  id?: number | string
  name?: string
  plan?: string | null
}

type ReadinessContext = {
  cycleName?: string | null
  cycleStatus?: string | null
  invited?: number
  responded?: number
  responseRatePct?: number
  riskByLevel?: Record<string, number>
}

type OperationsContext = {
  employees?: number
  cycles?: number
  findingsByRisk?: Record<string, number>
  pendingActions?: number
  overdueActions?: number
  documentsByStatus?: Record<string, number>
  pgrReportsByStatus?: Record<string, number>
  pgrDueDate?: string | null
  onboardingCompleted?: boolean
}

type AssistantContext = {
  company?: CompanyContext
  readiness?: ReadinessContext
  operations?: OperationsContext
  nextSteps?: string[]
}

type AssistantPayload = {
  message?: string
  agentRole?: string | null
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: AssistantContext
  correlationId?: string
}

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

function compactContext(value: AssistantContext | undefined) {
  const context = value && typeof value === 'object' ? value : {}
  const company = context.company && typeof context.company === 'object' ? context.company : undefined
  const readiness = context.readiness && typeof context.readiness === 'object' ? context.readiness : {}
  const operations = context.operations && typeof context.operations === 'object' ? context.operations : {}
  return {
    company: company
      ? {
          id: String(company.id ?? '').slice(0, 80),
          name: String(company.name || '').slice(0, 160),
          plan: company.plan ? String(company.plan).slice(0, 80) : null,
        }
      : undefined,
    readiness,
    operations,
    nextSteps: Array.isArray(context.nextSteps)
      ? context.nextSteps.map((step) => String(step).slice(0, 300)).slice(0, 12)
      : [],
  }
}

export default async (request: Request) => {
  const secret = String(process.env.STAFF_MINDCOMPLIANCE_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_mindcompliance_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const companyId = String(request.headers.get('x-mindcompliance-company-id') || '').trim()
  if (!companyId) return json({ error: 'company_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-mindcompliance-assistant',
      knowledgeVersion: MINDCOMPLIANCE_KNOWLEDGE_VERSION,
      privacyMode: 'company_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      dailyUserLimit: assistantUsageLimits('mindcompliance').userDailyLimit,
      dailyProductLimit: assistantUsageLimits('mindcompliance').productDailyLimit,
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
  if (context.company?.id && context.company.id !== companyId) {
    return json({ error: 'company_mismatch' }, 403)
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(process.env.OPENAI_STAFF_MINDCOMPLIANCE_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  // Teto diário (usuário + produto) fail-closed ANTES do provedor.
  const quota = await consumeAssistantQuota({ product: 'mindcompliance', subjectId: companyId })
  if (!quota.allowed) {
    await recordAssistantUsage({
      product: 'mindcompliance',
      conversationId: payload.correlationId || null,
      model,
      outcome: quota.reason === 'usage_store_unavailable' ? 'usage_store_unavailable' : `blocked_${quota.reason}`,
      quota,
    })
    if (quota.reason === 'usage_store_unavailable') {
      return json(quotaStoreUnavailableBody({ companyId: companyId, correlationId: payload.correlationId || null }), 503)
    }
    return json(
      quotaBlockedBody(quota, { companyId: companyId, correlationId: payload.correlationId || null }),
      429,
      { 'retry-after': String(quota.retryAfterSeconds) },
    )
  }

  const system = `Você é a Maya, assistente do NR1Check (MindCompliance) para a empresa dona da conta.\n\nREGRAS DE ISOLAMENTO:\n- Você recebe somente o contexto operacional da empresa enviado nesta requisição (dados da empresa, contagens agregadas, níveis de risco por dimensão, status de documentos/PGR e próximos passos).\n- Você NÃO tem acesso e NÃO deve pedir acesso a respostas individuais da avaliação psicossocial, a dados de trabalhadores identificados, a memórias pessoais, a documentos de outros produtos ou a qualquer dado fora desta empresa.\n- Não invente fatos ausentes no contexto. Quando faltar um dado operacional, diga claramente que ele não veio no contexto da empresa.\n- Não execute envio, publicação, assinatura, agendamento, cobrança ou outra ação externa; apenas responda, organize, sugira, explique e prepare rascunhos (mensagens, checklists, planos) para a empresa revisar e aprovar. A execução e as aprovações pertencem à empresa, dentro do NR1Check.\n- Responda em português brasileiro, de forma clara, prática e sem juridiquês.\n\nGUARDRAILS DE NR-1 (invioláveis):\n- Nunca garanta que a empresa está adequada à NR-1 ou em conformidade legal.\n- Nunca apresente orientação como parecer jurídico ou técnico definitivo. Orientações são informativas e genéricas; a decisão final é da empresa e, quando for o caso, de profissional habilitado.\n- Sempre que falar do diagnóstico gratuito ou do índice de prontidão, lembre que ele não substitui parecer técnico ou jurídico.\n- Nunca peça nem use respostas individuais da avaliação psicossocial.\n\nBASE DE CONHECIMENTO DO PRODUTO:\n${MINDCOMPLIANCE_KNOWLEDGE}\n\nEmpresa: ${JSON.stringify(context.company || { id: companyId })}\nProntidão (agregado): ${JSON.stringify(context.readiness)}\nOperacional: ${JSON.stringify(context.operations)}\nPróximos passos sugeridos: ${JSON.stringify(context.nextSteps)}`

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
      console.error('mindcompliance-assistant OpenAI error', response.status)
      await recordAssistantUsage({
        product: 'mindcompliance',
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
        product: 'mindcompliance',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'empty_response',
        quota,
        usage,
      })
      return json({ error: 'empty_assistant_response', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const measured = await recordAssistantUsage({
      product: 'mindcompliance',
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
      companyId,
      correlationId: payload.correlationId || null,
      privacyMode: 'company_context_only',
      personalMemoryAccess: false,
      externalActions: false,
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
    console.error('mindcompliance-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    await recordAssistantUsage({
      product: 'mindcompliance',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'provider_unavailable',
      quota,
    }).catch(() => null)
    return json({ error: 'assistant_unavailable', message: 'A Maya está temporariamente indisponível. Tente novamente.' }, 502)
  }
}
