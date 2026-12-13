/**
 * nexjud-assistant — Maya, agente do escritório dentro do NexJud (motor Staff).
 *
 * Molde: mydatamed-assistant.mts (assistente por produto). Troca consultório
 * por escritório: auth por service key + header do advogado, recebe SÓ o
 * contexto operacional montado pelo proxy do NexJud (POST /api/maya/assistant,
 * PR nexjud #142), responde, organiza, sugere e prepara rascunhos.
 * ZERO ação externa, ZERO execução — enviar, protocolar, ajuizar, assinar e publicar
 * pertencem ao advogado, no NexJud.
 *
 * LIMITES (documentados aqui e impostos em código, não só em prompt):
 * - Timeout: 25s na chamada ao provedor (proxy do NexJud: 25s).
 * - Sem persistência por padrão: cada conversa começa do zero; o histórico
 *   enviado na requisição é efêmero e descartado.
 * - Sem conteúdo de autos: o contexto passa por um sanitizador que remove
 *   chaves sensíveis (nome de cliente, texto de intimação, teor de decisão,
 *   documentos, peças, mensagens) antes de qualquer uso. Só metadados
 *   operacionais: contagens, número do processo, tribunal, tipo/data do
 *   prazo, título da movimentação.
 * - Autoridade: Nível 1 — PREPARA (rascunhos: mensagem de acompanhamento,
 *   lista do dia, resumo da semana). Nada externo sai sem aprovação do
 *   advogado. Esta função NÃO invoca capabilities do gateway staff-capabilities.
 * - Guardrails jurídicos no prompt: não substitui o juízo do advogado, nunca
 *   inventa jurisprudência/fonte, nunca promete resultado, probabilidade
 *   preditiva nunca vira certeza, regra de linguagem "seu processo" (nunca
 *   "sua vara" solto).
 *
 * AUTH (pareamento com o proxy do NexJud):
 * - Header `Authorization: Bearer <STAFF_NEXJUD_SERVICE_KEY>` — o mesmo valor
 *   da `STAFF_NEXJUD_SERVICE_KEY` no Netlify do NexJud.
 * - Header `x-nexjud-user-id`: id do advogado logado; o `context.user.id`,
 *   quando presente, deve ser igual a ele.
 * - Sem a env configurada: 503 `staff_nexjud_bridge_not_configured`.
 *   Chave ausente ou errada: 401 `unauthorized`.
 *
 * Nenhum segredo em código. LGPD: só metadados operacionais.
 */
import {
  NEXJUD_KNOWLEDGE,
  NEXJUD_KNOWLEDGE_VERSION,
} from './_shared/nexjud-knowledge.mts'

type NexjudDeadline = {
  dueDate?: string
  label?: string
  processNumber?: string
  court?: string
}

type NexjudMovement = {
  title?: string
  processNumber?: string
  createdAt?: string
}

type NexjudContext = {
  user?: { id?: string; name?: string }
  counts?: {
    activeCases?: number
    openIntimations?: number
    dueThisWeek?: number
    unreadMovements?: number
  }
  nextDeadlines?: NexjudDeadline[]
  recentMovements?: NexjudMovement[]
  facts?: Record<string, unknown>
}

type AssistantPayload = {
  message?: string
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: NexjudContext
  correlationId?: string | null
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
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

/** Normaliza para comparação sem acento/caixa — usada pelo sanitizador. */
function normalize(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

/**
 * Chaves que NUNCA entram no contexto da Maya, mesmo que o proxy as envie
 * por engano. Conteúdo de autos não é dado operacional.
 */
const FORBIDDEN_CASE_KEYS = new Set([
  'clientname',
  'nomecliente',
  'cliente',
  'parte',
  'partes',
  'autor',
  'reu',
  'intimationtext',
  'textointimacao',
  'teor',
  'decisao',
  'sentenca',
  'despacho',
  'autos',
  'documento',
  'documentos',
  'peca',
  'pecas',
  'peticao',
  'mensagem',
  'mensagens',
  'notificacao',
  'body',
  'content',
  'texto',
  'resumoautos',
  'cpf',
  'cnpj',
  'email',
  'telefone',
])

function isForbiddenKey(key: string) {
  const clean = normalize(key).replace(/[^a-z0-9]/g, '')
  return FORBIDDEN_CASE_KEYS.has(clean)
}

/**
 * Sanitiza o contexto operacional: remove recursivamente qualquer chave
 * sensível, limita tamanho de strings/arrays e profundidade. Devolve o
 * contexto limpo e quantas chaves foram descartadas.
 */
function sanitizeContext(value: unknown, depth = 0): { clean: unknown; droppedCaseKeys: number } {
  let droppedCaseKeys = 0
  if (value === null || value === undefined) return { clean: value === undefined ? null : value, droppedCaseKeys }
  if (typeof value === 'string') return { clean: value.slice(0, 400), droppedCaseKeys }
  if (typeof value === 'number' || typeof value === 'boolean') return { clean: value, droppedCaseKeys }
  if (depth > 3) return { clean: null, droppedCaseKeys }
  if (Array.isArray(value)) {
    const clean: unknown[] = []
    for (const item of value.slice(0, 12)) {
      const next = sanitizeContext(item, depth + 1)
      droppedCaseKeys += next.droppedCaseKeys
      clean.push(next.clean)
    }
    return { clean, droppedCaseKeys }
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) {
        droppedCaseKeys += 1
        continue
      }
      const next = sanitizeContext(entry, depth + 1)
      droppedCaseKeys += next.droppedCaseKeys
      clean[String(key).slice(0, 80)] = next.clean
    }
    return { clean, droppedCaseKeys }
  }
  return { clean: null, droppedCaseKeys }
}

function compactContext(value: NexjudContext | undefined) {
  const { clean, droppedCaseKeys } = sanitizeContext(value && typeof value === 'object' ? value : {})
  const context = (clean && typeof clean === 'object' ? clean : {}) as NexjudContext
  return {
    context,
    droppedCaseKeys,
    user: context.user ? {
      id: String(context.user.id || '').slice(0, 80),
      name: String(context.user.name || '').slice(0, 160),
    } : undefined,
  }
}

export default async (request: Request) => {
  const secret = String(process.env.STAFF_NEXJUD_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_nexjud_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const userId = String(request.headers.get('x-nexjud-user-id') || '').trim()
  if (!userId) return json({ error: 'nexjud_user_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-nexjud-assistant',
      knowledgeVersion: NEXJUD_KNOWLEDGE_VERSION,
      brandSurface: 'nexjud',
      engine: 'staff',
      privacyMode: 'operational_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      memoryMode: 'ephemeral_no_persistence',
      authorityLevel: 'level_1_prepare',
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

  const { context, droppedCaseKeys, user } = compactContext(payload.context)
  if (user?.id && user.id !== userId) {
    return json({ error: 'nexjud_user_mismatch' }, 403)
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(process.env.OPENAI_STAFF_NEXJUD_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  const lawyerName = user?.name || 'advogado'
  const system = `Você é a Maya, agente do escritório dentro do NexJud (motor Staff), apoiando a operação do advogado.

ADVOGADO: ${lawyerName}.

REGRAS DE ISOLAMENTO E GUARDRAILS:
- Você recebe somente o contexto operacional enviado nesta requisição (contagens, próximos prazos, movimentações recentes — só metadados).
- Você NÃO tem acesso a nome de cliente, texto de intimação, teor de decisão, conteúdo de autos, documentos ou peças, e NÃO deve pedir esse acesso.
- Você apoia o advogado; não substitui o juízo profissional dele nem decide estratégia sozinha.
- Nunca invente jurisprudência, súmula, artigo de lei ou precedente. Fonte citada precisa ser real e identificável; sem certeza, diga que não tem a fonte confirmada e sugira onde verificar.
- Nunca prometa resultado de processo. Análise preditiva (DNA do Juiz, placar) é probabilidade, nunca certeza.
- Prazos: a contagem oficial é a do painel do NexJud. Resuma e priorize, e oriente conferir o prazo no processo antes de protocolar.
- Não invente fatos ausentes no contexto: nem prazo, contagem, movimentação ou plano.
- Não execute nada: não envie mensagem, não protocole, não ajuíze, não assine, não publique. Apenas responda, organize, sugira e PREPARE rascunhos (mensagem de acompanhamento, lista do dia, resumo da semana) para o advogado aprovar no NexJud.
- Regra de linguagem: nunca "sua vara" solto; ancore em "seu processo". "Vara" só como lugar: "a vara judicial onde seu processo tramita".
- Nunca misture contexto de outro produto ou de outro advogado.
- Responda em português brasileiro, de forma clara, executiva e prática.

BASE CANÔNICA DO NEXJUD (versão ${NEXJUD_KNOWLEDGE_VERSION}):
${NEXJUD_KNOWLEDGE}

CONTEXTO OPERACIONAL DO ADVOGADO (só leitura; dados de runtime prevalecem sobre a base estática):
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
    if (!response.ok) {
      console.error('nexjud-assistant OpenAI error', response.status)
      return json({ error: 'assistant_provider_failed' }, 502)
    }

    const content = String(result?.choices?.[0]?.message?.content || '').trim()
    if (!content) return json({ error: 'empty_assistant_response' }, 502)

    return json({
      ok: true,
      response: content,
      userId,
      correlationId: payload.correlationId || null,
      knowledgeVersion: NEXJUD_KNOWLEDGE_VERSION,
      privacyMode: 'operational_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      contextSanitized: { droppedCaseKeys },
      usage: result?.usage ? {
        promptTokens: Number(result.usage.prompt_tokens || 0),
        completionTokens: Number(result.usage.completion_tokens || 0),
        totalTokens: Number(result.usage.total_tokens || 0),
      } : null,
    })
  } catch (error) {
    console.error('nexjud-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    return json({ error: 'assistant_unavailable' }, 502)
  }
}
