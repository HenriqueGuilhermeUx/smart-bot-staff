import {
  assistantUsageLimits,
  consumeAssistantQuota,
  quotaBlockedBody,
  quotaStoreUnavailableBody,
  recordAssistantUsage,
} from './_shared/assistant-usage.mts'

type BusinessContext = {
  workspace?: { id?: string; name?: string }
  pulse?: Record<string, unknown>
  priorities?: unknown[]
  facts?: Record<string, unknown>
}

type AssistantPayload = {
  message?: string
  agentRole?: string | null
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: BusinessContext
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

function compactContext(value: BusinessContext | undefined) {
  const context = value && typeof value === 'object' ? value : {}
  return {
    workspace: context.workspace ? {
      id: String(context.workspace.id || '').slice(0, 80),
      name: String(context.workspace.name || '').slice(0, 160),
    } : undefined,
    pulse: context.pulse && typeof context.pulse === 'object' ? context.pulse : {},
    priorities: Array.isArray(context.priorities) ? context.priorities.slice(0, 12) : [],
    facts: context.facts && typeof context.facts === 'object' ? context.facts : {},
  }
}

export default async (request: Request) => {
  const secret = String(process.env.STAFF_NEXOFFICE_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_nexoffice_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const workspaceId = String(request.headers.get('x-nexoffice-workspace-id') || '').trim()
  if (!workspaceId) return json({ error: 'workspace_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-nexoffice-assistant',
      privacyMode: 'workspace_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      dailyUserLimit: assistantUsageLimits('nexoffice').userDailyLimit,
      dailyProductLimit: assistantUsageLimits('nexoffice').productDailyLimit,
      capabilities: ['conversation', 'context_reasoning', 'next_step_structuring'],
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
  if (context.workspace?.id && context.workspace.id !== workspaceId) {
    return json({ error: 'workspace_mismatch' }, 403)
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(process.env.OPENAI_STAFF_NEXOFFICE_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  // Teto diário fail-closed ANTES do provedor. Sujeito = workspace
  // (a função não recebe o usuário final dentro do workspace).
  const quota = await consumeAssistantQuota({ product: 'nexoffice', subjectId: workspaceId })
  if (!quota.allowed) {
    await recordAssistantUsage({
      product: 'nexoffice',
      conversationId: payload.correlationId || null,
      model,
      outcome: quota.reason === 'usage_store_unavailable' ? 'usage_store_unavailable' : `blocked_${quota.reason}`,
      quota,
    })
    if (quota.reason === 'usage_store_unavailable') {
      return json(quotaStoreUnavailableBody({ workspaceId, correlationId: payload.correlationId || null }), 503)
    }
    return json(
      quotaBlockedBody(quota, { workspaceId, correlationId: payload.correlationId || null }),
      429,
      { 'retry-after': String(quota.retryAfterSeconds) },
    )
  }

  const system = `Você é o Staff Business, engine conversacional do NexOffice para operação empresarial.\n\nREGRAS DE ISOLAMENTO:\n- Você recebe somente contexto do workspace NexOffice enviado nesta requisição.\n- Você NÃO tem acesso e NÃO deve pedir acesso às memórias pessoais, documentos pessoais, saúde, família, finanças pessoais ou Smart Inbox do usuário do Staff.\n- Nunca misture contexto pessoal do Staff com contexto empresarial do NexOffice.\n- Não invente fatos ausentes no contexto.\n- Quando faltar um dado operacional, diga claramente que ele não veio no contexto do workspace.\n- Não execute pagamento, assinatura, mensagem, publicação ou outra ação externa; apenas responda, organize, sugira e estruture próximos passos. A execução e aprovações pertencem ao NexOffice Core.\n- Responda em português brasileiro, de forma clara, executiva e prática.\n\nWorkspace: ${JSON.stringify(context.workspace || { id: workspaceId })}\nPulso operacional: ${JSON.stringify(context.pulse)}\nPrioridades: ${JSON.stringify(context.priorities)}\nFatos adicionais permitidos: ${JSON.stringify(context.facts)}`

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
      console.error('nexoffice-assistant OpenAI error', response.status)
      await recordAssistantUsage({
        product: 'nexoffice',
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
        product: 'nexoffice',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'empty_response',
        quota,
        usage,
      })
      return json({ error: 'empty_assistant_response', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const measured = await recordAssistantUsage({
      product: 'nexoffice',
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
      workspaceId,
      correlationId: payload.correlationId || null,
      privacyMode: 'workspace_context_only',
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
    console.error('nexoffice-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    await recordAssistantUsage({
      product: 'nexoffice',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'provider_unavailable',
      quota,
    }).catch(() => null)
    return json({ error: 'assistant_unavailable', message: 'A Maya está temporariamente indisponível. Tente novamente.' }, 502)
  }
}