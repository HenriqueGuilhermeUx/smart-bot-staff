/**
 * mydatamed-assistant — Maya, agente do consultório MyDataMed (motor Staff).
 *
 * Molde: nexoffice-assistant.mts (assistente por produto). Troca workspace por
 * consultório: auth por service key + header do profissional, recebe SÓ o
 * contexto operacional montado pelo portal (/api/staff/context), responde,
 * organiza, sugere e estrutura próximos passos. ZERO ação externa, ZERO
 * execução — a execução e as aprovações pertencem ao profissional, no portal.
 *
 * LIMITES (documentados aqui e impostos em código, não só em prompt):
 * - Timeout: 25s na chamada ao provedor (proxy do portal: 55s).
 * - Sem persistência por padrão: cada conversa começa do zero; o histórico
 *   enviado na requisição é efêmero e descartado. Memória (preferências, tom
 *   da clínica) só com opt-in explícito depois — FORA desta PR.
 * - Sem conteúdo clínico: o contexto passa por um sanitizador que remove
 *   chaves clínicas (anamnese, CID, conduta, notas, prontuário, exames,
 *   medicamentos, alertas) antes de qualquer uso; perguntas clínicas são
 *   interceptadas em código e devolvidas com redirecionamento fixo para a
 *   Consulta Assistida, sem chamar o provedor.
 * - Gateway: para a fonte `mydatamed`, o staff-capabilities só aprova
 *   `web.appointment.search` (qualquer outra capability dá 403
 *   `unsupported_scope`). Esta função NÃO invoca capabilities: ela conversa
 *   sobre o contexto que o portal já montou.
 * - Autoridade: Nível 1 — PREPARA (rascunhos: tarefa de CRM, resposta
 *   SmartBots, brief da Modo, resumo do dia). O Nível 2 (execução interna
 *   reversível com delegação explícita e teto) vive nas rotas do próprio
 *   portal, nunca aqui. Nada externo sai sem aprovação do profissional.
 *
 * AUTH (pareamento com o portal):
 * - Header `Authorization: Bearer <STAFF_MYDATAMED_SERVICE_KEY>` — o valor
 *   deve ser o mesmo da `MYDATAMED_SERVICE_KEY` do portal (Render/Netlify).
 * - Header `x-mydatamed-professional-id`: id do profissional logado; o
 *   `context.professional.id`, quando presente, deve ser igual a ele.
 *
 * Nenhum segredo em código. Nenhum dado de paciente fora do contexto
 * operacional do próprio consultório. LGPD: só metadados operacionais.
 */
import {
  MYDATAMED_KNOWLEDGE,
  MYDATAMED_KNOWLEDGE_VERSION,
} from './_shared/mydatamed-knowledge.mts'
import {
  assistantUsageLimits,
  consumeAssistantQuota,
  quotaBlockedBody,
  quotaStoreUnavailableBody,
  recordAssistantUsage,
} from './_shared/assistant-usage.mts'


type ClinicAppointment = {
  time?: string
  patientName?: string
  type?: string
  status?: string
}

type ClinicCrmTask = {
  title?: string
  type?: string
  dueAt?: string
  status?: string
}

type ClinicHandoff = {
  summary?: string
  requestedAt?: string
}

type ClinicSignature = {
  title?: string
  status?: string
}

type ClinicContext = {
  professional?: { id?: string; name?: string; specialty?: string }
  agenda?: {
    date?: string
    appointments?: ClinicAppointment[]
    freeSlots?: string[]
  }
  crm?: {
    pendingTasks?: ClinicCrmTask[]
    overdueFollowUps?: number
    contactsWithoutReply?: number
  }
  smartbots?: {
    status?: string
    handoffsPending?: ClinicHandoff[]
    responsesUsed?: number
    responsesLimit?: number
  }
  modo?: {
    plan?: string
    creditsBalance?: number
    creditsTotal?: number
    pendingApprovalPieces?: number
  }
  signatures?: { pending?: ClinicSignature[] }
  billing?: { consultationsThisMonth?: number; pendingCharges?: number }
}

type AssistantPayload = {
  message?: string
  agentRole?: string | null
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: ClinicContext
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

/** Normaliza para comparação sem acento/caixa — usada pelo guardrail clínico. */
function normalize(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

/**
 * Chaves que NUNCA entram no contexto da Maya, mesmo que o portal as envie
 * por engano. Conteúdo clínico não é dado operacional.
 */
const FORBIDDEN_CLINICAL_KEYS = new Set([
  'anamnese',
  'hipotese',
  'hipotesediagnostica',
  'cid',
  'conduta',
  'notas',
  'prontuario',
  'exame',
  'exames',
  'examefisico',
  'medicamento',
  'medicamentos',
  'prescricao',
  'laudo',
  'laudos',
  'sintomas',
  'sintoma',
  'diagnostico',
  'alergia',
  'alergias',
  'historicoclinico',
  'historico',
  'alertasclinicos',
  'alertaclinico',
  'clinical',
  'clinicalalerts',
])

function isForbiddenKey(key: string) {
  const clean = normalize(key).replace(/[^a-z0-9]/g, '')
  return FORBIDDEN_CLINICAL_KEYS.has(clean)
}

/**
 * Sanitiza o contexto operacional: remove recursivamente qualquer chave
 * clínica, limita tamanho de strings/arrays e profundidade. Devolve o
 * contexto limpo e quantas chaves clínicas foram descartadas.
 */
function sanitizeContext(value: unknown, depth = 0): { clean: unknown; droppedClinicalKeys: number } {
  let droppedClinicalKeys = 0
  if (value === null || value === undefined) return { clean: value === undefined ? null : value, droppedClinicalKeys }
  if (typeof value === 'string') return { clean: value.slice(0, 400), droppedClinicalKeys }
  if (typeof value === 'number' || typeof value === 'boolean') return { clean: value, droppedClinicalKeys }
  if (depth > 3) return { clean: null, droppedClinicalKeys }
  if (Array.isArray(value)) {
    const clean: unknown[] = []
    for (const item of value.slice(0, 12)) {
      const next = sanitizeContext(item, depth + 1)
      droppedClinicalKeys += next.droppedClinicalKeys
      clean.push(next.clean)
    }
    return { clean, droppedClinicalKeys }
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) {
        droppedClinicalKeys += 1
        continue
      }
      const next = sanitizeContext(entry, depth + 1)
      droppedClinicalKeys += next.droppedClinicalKeys
      clean[String(key).slice(0, 80)] = next.clean
    }
    return { clean, droppedClinicalKeys }
  }
  return { clean: null, droppedClinicalKeys }
}

function compactContext(value: ClinicContext | undefined) {
  const { clean, droppedClinicalKeys } = sanitizeContext(value && typeof value === 'object' ? value : {})
  const context = (clean && typeof clean === 'object' ? clean : {}) as ClinicContext
  return {
    context,
    droppedClinicalKeys,
    professional: context.professional ? {
      id: String(context.professional.id || '').slice(0, 80),
      name: String(context.professional.name || '').slice(0, 160),
      specialty: String(context.professional.specialty || '').slice(0, 160),
    } : undefined,
  }
}

/**
 * Guardrail clínico em código (não só em prompt). Detecta pergunta clínica
 * — diagnóstico, sintoma, exame, conduta, prescrição — e devolve um
 * redirecionamento fixo para a Consulta Assistida, SEM chamar o provedor.
 * Perguntas sobre a FEATURE (ex.: "como funciona a Consulta Assistida?",
 * "o que é a Conduta?", "como assino uma receita?") NÃO disparam o guardrail.
 */
const CLINICAL_PATTERNS = [
  /diagnostico|diagnosticar|hipotese diagnostica|suspeita de/,
  /\bsintoma/,
  /\banamnese\b/,
  /\bcid\b|cid[- ]?\d/,
  /(interpret|interprete|o que significa|o que quer dizer|laudo|resultado do).{0,60}(exame|hemograma|raio|tomografia|ressonancia|ultrassom|ecografia|eletro|exame)/,
  /(exame|laudo|hemograma|tomografia|ressonancia).{0,40}(significa|indica|mostra|revela|normal|alterado|preocupante)/,
  /(qual|sugerir|sugira|recomendar|recomende|indicar|defina|definir).{0,40}conduta/,
  /conduta (para|do|da|desse|dessa|ideal|adequada|recomendada)/,
  /prescrev|dosagem|posologia|qual (medicamento|remedio|dose)/,
  /indicar (medicamento|remedio)/,
  /triagem|triar /,
  /\b(febre|vomito|diarreia|convulsao|sangramento|falta de ar|dispneia)\b/,
  /dor (de cabeca|no peito|toracica|abdominal)/,
]

function looksLikeClinicalQuestion(message: string) {
  const value = normalize(message)
  return CLINICAL_PATTERNS.some((pattern) => pattern.test(value))
}

const CLINICAL_REDIRECT =
  'Sou a Maya do consultório e cuido da operação — agenda, CRM, WhatsApp, Modo e assinaturas. ' +
  'Decisão clínica é com você: não diagnostico, não interpreto exame, não avalio sintoma e não sugiro conduta. ' +
  'Se quiser apoio durante o atendimento, abra a Consulta Assistida em /consulta-assistida — ela transcreve e organiza o rascunho da consulta para você revisar. ' +
  'Posso ajudar com outra coisa da operação do consultório?'

export default async (request: Request) => {
  const secret = String(process.env.STAFF_MYDATAMED_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_mydatamed_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const professionalId = String(request.headers.get('x-mydatamed-professional-id') || '').trim()
  if (!professionalId) return json({ error: 'mydatamed_professional_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-mydatamed-assistant',
      knowledgeVersion: MYDATAMED_KNOWLEDGE_VERSION,
      brandSurface: 'mydatamed',
      engine: 'staff',
      privacyMode: 'clinic_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      memoryMode: 'ephemeral_no_persistence',
      authorityLevel: 'level_1_prepare',
      clinicalGuardrail: 'code_enforced_redirect',
      gatewayNote: 'mydatamed source: only web.appointment.search approved in staff-capabilities',
      dailyUserLimit: assistantUsageLimits('mydatamed').userDailyLimit,
      dailyProductLimit: assistantUsageLimits('mydatamed').productDailyLimit,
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

  const { context, droppedClinicalKeys, professional } = compactContext(payload.context)
  if (professional?.id && professional.id !== professionalId) {
    return json({ error: 'mydatamed_professional_mismatch' }, 403)
  }

  // Guardrail clínico em código: responde sem chamar o provedor e sem
  // consumir o teto diário (resposta fixa, custo zero) — só medição.
  if (looksLikeClinicalQuestion(message)) {
    await recordAssistantUsage({
      product: 'mydatamed',
      subjectId: professionalId,
      conversationId: payload.correlationId || null,
      outcome: 'clinical_redirect',
    })
    return json({
      ok: true,
      response: CLINICAL_REDIRECT,
      clinicalRedirect: true,
      agentRole: payload.agentRole || 'clinic_assistant',
      professionalId,
      correlationId: payload.correlationId || null,
      privacyMode: 'clinic_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      contextSanitized: { droppedClinicalKeys },
    })
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(process.env.OPENAI_STAFF_MYDATAMED_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  // Teto diário (usuário + produto) fail-closed ANTES do provedor.
  const quota = await consumeAssistantQuota({ product: 'mydatamed', subjectId: professionalId })
  if (!quota.allowed) {
    await recordAssistantUsage({
      product: 'mydatamed',
      conversationId: payload.correlationId || null,
      model,
      outcome: quota.reason === 'usage_store_unavailable' ? 'usage_store_unavailable' : `blocked_${quota.reason}`,
      quota,
    })
    if (quota.reason === 'usage_store_unavailable') {
      return json(quotaStoreUnavailableBody({ professionalId, correlationId: payload.correlationId || null }), 503)
    }
    return json(
      quotaBlockedBody(quota, { professionalId, correlationId: payload.correlationId || null }),
      429,
      { 'retry-after': String(quota.retryAfterSeconds) },
    )
  }

  const professionalName = professional?.name || 'profissional MyDataMed'
  const system = `Você é a Maya, agente do consultório MyDataMed (motor Staff) para a operação do consultório do profissional.

PROFISSIONAL: ${professionalName}${professional?.specialty ? ` (${professional.specialty})` : ''}.

REGRAS DE ISOLAMENTO:
- Você recebe somente o contexto operacional do consultório enviado nesta requisição (agenda, CRM, SmartBots, Modo, assinaturas, cobrança resumida).
- Você NÃO tem acesso a conteúdo clínico e NÃO deve pedir acesso a anamnese, hipótese, CID, conduta, notas, prontuário, exames, medicamentos ou alertas clínicos.
- Você NUNCA diagnostica, receita, avalia sintoma, interpreta exame ou sugere conduta clínica. Se a pergunta for clínica, responda que isso é decisão do profissional e aponte a Consulta Assistida (/consulta-assistida), sem opinar.
- Não invente fatos ausentes no contexto: nem horário, saldo de crédito, tarefa, handoff ou assinatura.
- Quando faltar um dado operacional, diga claramente que ele não veio no contexto do consultório.
- Não execute nada: não envie mensagem, não agende, não assine, não cobre, não publique. Apenas responda, organize, sugira e estruture próximos passos. Você pode PREPARAR rascunhos (tarefa de CRM, resposta do SmartBots, brief da Modo, resumo do dia) para o profissional aprovar no portal. A execução e as aprovações pertencem ao profissional.
- Nunca misture contexto de outro produto ou de outro profissional.
- Responda em português brasileiro, de forma clara, executiva e prática.

BASE CANÔNICA DO MYDATAMED (versão ${MYDATAMED_KNOWLEDGE_VERSION}):
${MYDATAMED_KNOWLEDGE}

CONTEXTO OPERACIONAL DO CONSULTÓRIO (só leitura; dados de runtime prevalecem sobre a base estática):
${JSON.stringify(context)}`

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
      console.error('mydatamed-assistant OpenAI error', response.status)
      await recordAssistantUsage({
        product: 'mydatamed',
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
        product: 'mydatamed',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'empty_response',
        quota,
        usage,
      })
      return json({ error: 'empty_assistant_response', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const measured = await recordAssistantUsage({
      product: 'mydatamed',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'ok',
      quota,
      usage,
    })

    return json({
      ok: true,
      response: content,
      clinicalRedirect: false,
      agentRole: payload.agentRole || 'clinic_assistant',
      professionalId,
      correlationId: payload.correlationId || null,
      knowledgeVersion: MYDATAMED_KNOWLEDGE_VERSION,
      privacyMode: 'clinic_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      contextSanitized: { droppedClinicalKeys },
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
    console.error('mydatamed-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    await recordAssistantUsage({
      product: 'mydatamed',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'provider_unavailable',
      quota,
    }).catch(() => null)
    return json({ error: 'assistant_unavailable', message: 'A Maya está temporariamente indisponível. Tente novamente.' }, 502)
  }
}
