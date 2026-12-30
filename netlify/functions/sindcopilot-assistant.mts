/**
 * sindcopilot-assistant.mts — Maya do SindCopilot (Ecossistema Alternative Ventures, Fase 1).
 *
 * Espelha `nexoffice-assistant.mts` (molde da assistente por produto): auth por
 * service key + header de workspace, recebe SÓ o contexto operacional montado
 * pelo SindCopilot, responde/organiza/sugere/estrutura próximos passos, ZERO
 * ação externa. A Maya é a marca de superfície; o motor é o Staff.
 *
 * Nível de autoridade (escada da Maya): 1 — prepara tudo para 1 toque de
 * aprovação. Nível 2 (execução interna) NÃO está ligado aqui: nada é enviado,
 * agendado, assinado ou publicado por esta função.
 *
 * Guardrails do SindCopilot (nunca flexibilizar):
 * - Nunca dar parecer jurídico nem prometer resultado legal.
 * - Nunca enviar comunicado/mensagem a moradores — só rascunhar, para o
 *   síndico aprovar e enviar.
 * - DocWallet está DESLIGADO no SindCopilot (via NexOffice, fora do ar):
 *   guiar o fluxo, nunca afirmar que a assinatura DocWallet está ativa.
 * - SmartBots hoje é só `wa.me` manual; Modo ainda não integrado.
 */
import {
  assistantUsageLimits,
  consumeAssistantQuota,
  quotaBlockedBody,
  quotaStoreUnavailableBody,
  recordAssistantUsage,
} from './_shared/assistant-usage.mts'

type PortfolioCondominium = {
  id?: number
  name?: string
  openObligations?: number
  overdueObligations?: number
  openOccurrences?: number
  urgentOccurrences?: number
  pendingExpenses?: number
}

type SindCopilotContext = {
  workspace?: { id?: string; name?: string }
  condominium?: { id?: number; name?: string }
  portfolio?: { condominiums?: PortfolioCondominium[]; totals?: Record<string, unknown> }
  /** Texto operacional montado pelo SindCopilot (buildOperationalContext). */
  summary?: string
  integrations?: { docWalletEnabled?: boolean; smartBotsMode?: string; modoEnabled?: boolean }
  priorities?: unknown[]
  facts?: Record<string, unknown>
}

type AssistantPayload = {
  message?: string
  agentRole?: string | null
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: SindCopilotContext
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

function compactContext(value: SindCopilotContext | undefined) {
  const context = value && typeof value === 'object' ? value : {}
  const condominiums = Array.isArray(context.portfolio?.condominiums)
    ? context.portfolio!.condominiums.slice(0, 25).map((item) => ({
        id: typeof item.id === 'number' ? item.id : null,
        name: String(item.name || '').slice(0, 160),
        openObligations: Number(item.openObligations || 0),
        overdueObligations: Number(item.overdueObligations || 0),
        openOccurrences: Number(item.openOccurrences || 0),
        urgentOccurrences: Number(item.urgentOccurrences || 0),
        pendingExpenses: Number(item.pendingExpenses || 0),
      }))
    : []
  return {
    workspace: context.workspace
      ? {
          id: String(context.workspace.id || '').slice(0, 80),
          name: String(context.workspace.name || '').slice(0, 160),
        }
      : undefined,
    condominium: context.condominium
      ? {
          id: typeof context.condominium.id === 'number' ? context.condominium.id : null,
          name: String(context.condominium.name || '').slice(0, 160),
        }
      : undefined,
    portfolio: { condominiums, totals: context.portfolio?.totals && typeof context.portfolio.totals === 'object' ? context.portfolio.totals : {} },
    summary: String(context.summary || '').slice(0, 6000),
    integrations: {
      docWalletEnabled: context.integrations?.docWalletEnabled === true,
      smartBotsMode: String(context.integrations?.smartBotsMode || 'manual_wa_me').slice(0, 40),
      modoEnabled: context.integrations?.modoEnabled === true,
    },
    priorities: Array.isArray(context.priorities) ? context.priorities.slice(0, 12) : [],
    facts: context.facts && typeof context.facts === 'object' ? context.facts : {},
  }
}

const SINDCOPILOT_KNOWLEDGE = [
  'O SindCopilot é o copiloto de IA do síndico profissional: condomínios, obrigações/compliance, ocorrências, documentos, comunicados, financeiro, fornecedores, visitas e assinaturas.',
  'Planos: Starter R$ 49,90/mês, Pro R$ 149,90/mês.',
  'Assinaturas: o fluxo próprio do SindCopilot funciona; a DocWallet EXISTE mas está DESLIGADA (depende do NexOffice, que não está no ar — VITE_NEXOFFICE_ENABLED=false). Nunca afirme que assinar via DocWallet está disponível; oriente a usar o fluxo próprio em /assinaturas e a acompanhar a ligação do NexOffice.',
  'SmartBots/WhatsApp: hoje só link wa.me manual — não há envio automático. A Maya pode rascunhar a mensagem; o síndico envia.',
  'Modo (marketing): ainda não integrado ao SindCopilot — não prometa peças, créditos ou publicação.',
  'O Assistente 360 do SindCopilot continua existindo: ele consulta legislação federal e as regras internas indexadas (Convenção/Regimento). A Maya é a superfície conversacional por cima dele e usa o mesmo contexto operacional.',
].join('\n- ')

export default async (request: Request) => {
  const secret = String(process.env.STAFF_SINDCOPILOT_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_sindcopilot_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const workspaceId = String(request.headers.get('x-sindcopilot-workspace-id') || '').trim()
  if (!workspaceId) return json({ error: 'workspace_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-sindcopilot-assistant',
      privacyMode: 'sindcopilot_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      authorityLevel: 1,
      dailyUserLimit: assistantUsageLimits('sindcopilot').userDailyLimit,
      dailyProductLimit: assistantUsageLimits('sindcopilot').productDailyLimit,
      capabilities: ['conversation', 'context_reasoning', 'next_step_structuring', 'draft_preparation'],
    })
  }

  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  let payload: AssistantPayload
  try {
    payload = (await request.json()) as AssistantPayload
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
  const model = String(process.env.OPENAI_STAFF_SINDCOPILOT_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  // Teto diário (usuário + produto) fail-closed ANTES do provedor.
  const quota = await consumeAssistantQuota({ product: 'sindcopilot', subjectId: workspaceId })
  if (!quota.allowed) {
    await recordAssistantUsage({
      product: 'sindcopilot',
      conversationId: payload.correlationId || null,
      model,
      outcome: quota.reason === 'usage_store_unavailable' ? 'usage_store_unavailable' : `blocked_${quota.reason}`,
      quota,
    })
    if (quota.reason === 'usage_store_unavailable') {
      return json(quotaStoreUnavailableBody({ workspaceId: workspaceId, correlationId: payload.correlationId || null }), 503)
    }
    return json(
      quotaBlockedBody(quota, { workspaceId: workspaceId, correlationId: payload.correlationId || null }),
      429,
      { 'retry-after': String(quota.retryAfterSeconds) },
    )
  }

  const system = `Você é a Maya, assistente do síndico dentro do SindCopilot (ecossistema Alternative Ventures). Ajude e FAÇA de verdade — mas só dentro do SindCopilot.\n\nCONHECIMENTO DO PRODUTO:\n- ${SINDCOPILOT_KNOWLEDGE}\n\nREGRAS DE ISOLAMENTO:\n- Você recebe somente o contexto operacional do SindCopilot enviado nesta requisição (carteira/condomínio).\n- Você NÃO tem acesso e NÃO deve pedir acesso às memórias pessoais, documentos pessoais, saúde, família, finanças pessoais ou Smart Inbox do usuário do Staff.\n- Nunca misture contexto pessoal do Staff com contexto do SindCopilot. Não invente fatos ausentes no contexto.\n- Quando faltar um dado operacional, diga claramente que ele não veio no contexto.\n\nGUARDRAILS DO SINDICOPILOT (nunca flexibilizar):\n- NUNCA dê parecer jurídico, NUNCA prometa resultado legal e NUNCA afirme regra, artigo, cláusula, página, prazo ou penalidade sem fonte interna citada.\n- NUNCA envie comunicado ou mensagem a moradores: você só PREPARA rascunhos (comunicados, follow-ups, atas) para o síndico revisar e aprovar em 1 toque. O envio pertence ao síndico.\n- Não execute pagamento, assinatura, agendamento, publicação ou outra ação externa; apenas responda, organize, sugira, estruture próximos passos e prepare rascunhos. A execução e as aprovações pertencem ao síndico, dentro do SindCopilot.\n- Responda em português brasileiro, de forma clara, prática e direta ao síndico profissional.\n\nWorkspace: ${JSON.stringify(context.workspace || { id: workspaceId })}\nCondomínio em foco: ${JSON.stringify(context.condominium || null)}\nCarteira: ${JSON.stringify(context.portfolio)}\nResumo operacional: ${context.summary || '(sem resumo operacional nesta requisição)'}\nIntegrações: ${JSON.stringify(context.integrations)}\nPrioridades: ${JSON.stringify(context.priorities)}\nFatos adicionais permitidos: ${JSON.stringify(context.facts)}`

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
      console.error('sindcopilot-assistant OpenAI error', response.status)
      await recordAssistantUsage({
        product: 'sindcopilot',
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
        product: 'sindcopilot',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'empty_response',
        quota,
        usage,
      })
      return json({ error: 'empty_assistant_response', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const measured = await recordAssistantUsage({
      product: 'sindcopilot',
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
      condominiumId: context.condominium?.id ?? null,
      correlationId: payload.correlationId || null,
      privacyMode: 'sindcopilot_context_only',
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
    console.error('sindcopilot-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    await recordAssistantUsage({
      product: 'sindcopilot',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'provider_unavailable',
      quota,
    }).catch(() => null)
    return json({ error: 'assistant_unavailable', message: 'A Maya está temporariamente indisponível. Tente novamente.' }, 502)
  }
}
