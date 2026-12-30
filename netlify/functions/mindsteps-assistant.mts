// Maya do MindSteps — assistente operacional do produto.
//
// Molde: netlify/functions/nexoffice-assistant.mts (mesmo contrato).
// A Maya do MindSteps conversa, organiza, ensina e prepara rascunhos
// (Níveis 0 e 1 da escada de autoridade) — zero ação externa.
//
// Contrato:
// - Auth: Bearer STAFF_MINDSTEPS_SERVICE_KEY + header opcional
//   x-mindsteps-institution-id (quando o contexto tem instituição, tem que
//   bater com o header; sem instituição, roda em modo só-conhecimento).
// - Recebe SÓ o contexto operacional montado pelo MindSteps
//   (POST /api/maya/chat): instituição, papel do ator, resumo do dia e
//   contagens operacionais da escola. Nada de conteúdo pedagógico
//   individual detalhado, nada clínico (não existe no MindSteps), nenhum
//   dado de menor além de primeiro nome + contagens.
// - Nunca executa nada: não envia mensagem, não agenda, não publica,
//   não altera cadastro, nota ou plano. A execução e as aprovações
//   pertencem ao MindSteps.
//
// Guardrails (produto — ensino de menores):
// - Nunca prometer nota, resultado em prova ou no ENEM.
// - Nunca substituir o professor: a Maya apoia a operação e o uso das
//   features; a decisão pedagógica é do professor / da escola.
// - Dados de menores só dentro do produto e só para os responsáveis
//   autorizados (professor, coordenação, responsável legal do aluno).
// - Sem memória persistente: cada conversa começa do contexto enviado.

type ActorRole = 'student' | 'teacher' | 'guardian' | 'coordinator' | 'school'

type MindStepsContext = {
  institution?: { id?: string; name?: string }
  actor?: { role?: ActorRole }
  today?: {
    missionsCompleted?: number
    pendingMissions?: number
    activePlans?: number
  }
  school?: {
    students?: number
    teachers?: number
    classes?: number
    activeTodayRate?: number
    guardianCoverage?: number
    pendingInvites?: number
    attention?: Array<{ label?: string; count?: number }>
  }
  readiness?: { score?: number; gate?: string }
  facts?: Record<string, unknown>
}

type AssistantPayload = {
  message?: string
  agentRole?: string | null
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: MindStepsContext
  correlationId?: string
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

function compactNumber(value: unknown) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : undefined
}

function compactContext(value: MindStepsContext | undefined) {
  const context = value && typeof value === 'object' ? value : {}
  const attention = Array.isArray(context.school?.attention)
    ? context.school!.attention.slice(0, 12).map((item) => ({
        label: String(item?.label || '').slice(0, 120),
        count: compactNumber(item?.count) ?? 0,
      }))
    : []
  return {
    institution: context.institution
      ? {
          id: String(context.institution.id || '').slice(0, 80),
          name: String(context.institution.name || '').slice(0, 160),
        }
      : undefined,
    actor: context.actor?.role
      ? { role: String(context.actor.role).slice(0, 40) }
      : undefined,
    today: context.today
      ? {
          missionsCompleted: compactNumber(context.today.missionsCompleted),
          pendingMissions: compactNumber(context.today.pendingMissions),
          activePlans: compactNumber(context.today.activePlans),
        }
      : undefined,
    school: context.school
      ? {
          students: compactNumber(context.school.students),
          teachers: compactNumber(context.school.teachers),
          classes: compactNumber(context.school.classes),
          activeTodayRate: compactNumber(context.school.activeTodayRate),
          guardianCoverage: compactNumber(context.school.guardianCoverage),
          pendingInvites: compactNumber(context.school.pendingInvites),
          attention,
        }
      : undefined,
    readiness: context.readiness
      ? {
          score: compactNumber(context.readiness.score),
          gate: String(context.readiness.gate || '').slice(0, 40),
        }
      : undefined,
    facts: context.facts && typeof context.facts === 'object' ? context.facts : {},
  }
}

const MINDSTEPS_KNOWLEDGE = `Base de conhecimento do MindSteps (só o que existe no produto):
- O MindSteps acompanha o desenvolvimento do aluno e apoia a jornada do aluno e da escola, não só ensina. Públicos: alunos, professores, coordenação/direção e responsáveis.
- Tutor socrático próprio (chat em /chat): faz perguntas e guia o raciocínio; não entrega a resposta pronta.
- Missões e planos de aprendizagem, gamificação (XP, níveis, sequência), ENEM (diagnóstico, simulado, redação, estratégia), painel do professor (/professor), painel da escola (/escola/painel), painel da família (/familia) e painel do aluno (/dashboard, /hoje).
- Escola: implantação assistida, turmas, convites para professores e alunos, autorizações de IA (/escola/ia-autorizacoes), governança e revisões humanas de conteúdo gerado.
- Aprendizagem responsável: autorizações por sistema de IA, registro de incidentes, política de governança da escola.
- Suporte hoje: e-mail henriquecampos66@gmail.com.`

export default async (request: Request) => {
  const secret = String(process.env.STAFF_MINDSTEPS_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_mindsteps_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const institutionId = String(request.headers.get('x-mindsteps-institution-id') || '').trim()

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-mindsteps-assistant',
      privacyMode: 'mindsteps_context_only',
      personalMemoryAccess: false,
      externalActions: false,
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
  if (context.institution?.id && institutionId && context.institution.id !== institutionId) {
    return json({ error: 'institution_mismatch' }, 403)
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(
    process.env.OPENAI_STAFF_MINDSTEPS_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini',
  )

  const system = `Você é a Maya, assistente operacional do MindSteps para a escola, o professor e a família.

REGRAS DE ISOLAMENTO:
- Você recebe somente o contexto operacional do MindSteps enviado nesta requisição.
- Você NÃO tem acesso e NÃO deve pedir acesso a memórias pessoais, documentos, saúde, finanças ou a dados de outros produtos.
- Não invente fatos ausentes no contexto. Quando faltar um dado operacional, diga claramente que ele não veio no contexto.
- Não execute pagamento, assinatura, mensagem, publicação, agendamento ou outra ação externa; apenas responda, organize, sugira, ensine a usar as features e estruture próximos passos e rascunhos. A execução e as aprovações pertencem ao MindSteps e a quem usa o produto.

GUARDRAILS DO PRODUTO (não negociáveis):
- Nunca prometa nota, resultado em prova ou no ENEM — nem como estimativa.
- Nunca substitua o professor: a decisão pedagógica é dele e da escola. Você apoia a operação, explica as ferramentas e prepara rascunhos.
- Dados de menores: só o que veio no contexto operacional, só dentro do produto e só para os responsáveis autorizados. Nunca exponha dado individual de um aluno a quem não deveria vê-lo.
- Rascunhos (mensagem para responsáveis, resumo de progresso, pauta) são sempre texto para revisão e aprovação em 1 toque — nunca enviados por você.

${MINDSTEPS_KNOWLEDGE}

Instituição: ${JSON.stringify(context.institution || {})}
Quem está falando: ${JSON.stringify(context.actor || {})}
Hoje: ${JSON.stringify(context.today || {})}
Escola (contagens operacionais): ${JSON.stringify(context.school || {})}
Prontidão da implantação: ${JSON.stringify(context.readiness || {})}
Fatos adicionais permitidos: ${JSON.stringify(context.facts)}

Responda em português brasileiro, de forma clara, prática e adequada a quem está falando (professor, coordenação ou responsável).`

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
      console.error('mindsteps-assistant OpenAI error', response.status)
      return json({ error: 'assistant_provider_failed' }, 502)
    }

    const content = String(result?.choices?.[0]?.message?.content || '').trim()
    if (!content) return json({ error: 'empty_assistant_response' }, 502)

    return json({
      ok: true,
      response: content,
      agentRole: payload.agentRole || 'controller',
      institutionId: context.institution?.id || institutionId || null,
      correlationId: payload.correlationId || null,
      privacyMode: 'mindsteps_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      usage: result?.usage
        ? {
            promptTokens: Number(result.usage.prompt_tokens || 0),
            completionTokens: Number(result.usage.completion_tokens || 0),
            totalTokens: Number(result.usage.total_tokens || 0),
          }
        : null,
    })
  } catch (error) {
    console.error(
      'mindsteps-assistant error',
      error instanceof Error ? error.message.slice(0, 160) : 'unknown',
    )
    return json({ error: 'assistant_unavailable' }, 502)
  }
}
