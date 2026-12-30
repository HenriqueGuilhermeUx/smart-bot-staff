/**
 * modo-assistant.mts — Maya dentro da Modo.
 *
 * Assistente conversacional da Modo, espelhando o molde da
 * `nexoffice-assistant.mts`: auth por service key + header de workspace,
 * recebe SÓ o contexto operacional montado pela API da Modo, responde /
 * organiza / sugere / estrutura próximos passos, ZERO ação externa.
 *
 * Escada de autoridade (maya-o-que-mais-pode-fazer.md §8.2):
 *   Nível 0 — responde. Nível 1 — prepara tudo para 1 toque de aprovação.
 *   Nível 2 — NÃO existe aqui: nenhuma execução autônoma, nem interna.
 *
 * Guardrails permanentes:
 * - Nunca publica, agenda, aprova, revisa ou cria peça sozinha. A criação e a
 *   aprovação acontecem na Modo, pelo usuário, no fluxo normal (com consumo de
 *   créditos e Quality Gate). A Maya só sugere o brief.
 * - Nunca promete seguidores, vendas, viralização ou resultado de campanha.
 * - Nunca toca em pagamento (Pix/Woovi; Stripe estacionado) nem explica
 *   cobrança além do saldo de créditos que veio no contexto.
 * - Não inventa fatos: o que não veio no contexto, ela diz que não veio.
 * - Uma Maya por produto: sem memória compartilhada, sem dado de outro produto.
 */

import {
  assistantUsageLimits,
  consumeAssistantQuota,
  quotaBlockedBody,
  quotaStoreUnavailableBody,
  recordAssistantUsage,
} from './_shared/assistant-usage.mts'

type BrandContext = {
  id?: string
  name?: string
  niche?: string
  instagramHandle?: string
  websiteUrl?: string
}

type BrandMemoryContext = {
  productsOrServices?: string[]
  priorities?: string[]
  recurringQuestions?: string[]
  proof?: string[]
  notes?: string
}

type PendingRequestContext = {
  id?: string
  brandId?: string
  contentType?: string
  objective?: string
  channel?: string
  status?: string
  brief?: string
  createdAt?: string
}

type ModoContext = {
  organization?: { id?: string; name?: string }
  brand?: BrandContext
  brandMemory?: BrandMemoryContext
  plan?: { status?: string; creditsRemaining?: number }
  pendingRequests?: PendingRequestContext[]
  counts?: {
    awaitingApproval?: number
    inProduction?: number
    needsRevision?: number
    failed?: number
  }
}

type AssistantPayload = {
  message?: string
  conversationHistory?: Array<{ role?: string; content?: string }>
  context?: ModoContext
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

function asString(value: unknown, max = 200) {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function asStringList(value: unknown, maxItems = 12, maxLen = 300) {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item) => typeof item === 'string').map((item) => String(item).slice(0, maxLen))
  return items.slice(0, maxItems)
}

function compactContext(value: ModoContext | undefined) {
  const context = value && typeof value === 'object' ? value : {}
  const brand = context.brand && typeof context.brand === 'object' ? context.brand : undefined
  const memory = context.brandMemory && typeof context.brandMemory === 'object' ? context.brandMemory : undefined
  const plan = context.plan && typeof context.plan === 'object' ? context.plan : undefined
  const counts = context.counts && typeof context.counts === 'object' ? context.counts : undefined
  return {
    organization: context.organization
      ? { id: asString(context.organization.id, 80), name: asString(context.organization.name, 160) }
      : undefined,
    brand: brand
      ? {
          id: asString(brand.id, 80),
          name: asString(brand.name, 160),
          niche: asString(brand.niche, 120),
          instagramHandle: asString(brand.instagramHandle, 80),
          websiteUrl: asString(brand.websiteUrl, 500),
        }
      : undefined,
    brandMemory: memory
      ? {
          productsOrServices: asStringList(memory.productsOrServices),
          priorities: asStringList(memory.priorities),
          recurringQuestions: asStringList(memory.recurringQuestions),
          proof: asStringList(memory.proof),
          notes: asString(memory.notes, 2000),
        }
      : undefined,
    plan: plan
      ? {
          status: asString(plan.status, 40),
          creditsRemaining: typeof plan.creditsRemaining === 'number' ? plan.creditsRemaining : undefined,
        }
      : undefined,
    pendingRequests: Array.isArray(context.pendingRequests)
      ? context.pendingRequests.slice(0, 12).map((item) => {
          const entry = item && typeof item === 'object' ? item : {}
          return {
            id: asString(entry.id, 80),
            brandId: asString(entry.brandId, 80),
            contentType: asString(entry.contentType, 60),
            objective: asString(entry.objective, 60),
            channel: asString(entry.channel, 60),
            status: asString(entry.status, 40),
            brief: asString(entry.brief, 300),
            createdAt: asString(entry.createdAt, 40),
          }
        })
      : [],
    counts: counts
      ? {
          awaitingApproval: typeof counts.awaitingApproval === 'number' ? counts.awaitingApproval : 0,
          inProduction: typeof counts.inProduction === 'number' ? counts.inProduction : 0,
          needsRevision: typeof counts.needsRevision === 'number' ? counts.needsRevision : 0,
          failed: typeof counts.failed === 'number' ? counts.failed : 0,
        }
      : undefined,
  }
}

const MODO_KNOWLEDGE = `BASE DE CONHECIMENTO DA MODO (só use estes fatos; não invente outros):

O QUE É A MODO
- Diretora criativa para publicações, conteúdo, arte e marketing. Memória da marca,
  plano semanal, pedidos de conteúdo com aprovação/revisão, Quality Gate, analytics
  e calendário de publicação.
- Toda segunda a semana chega pronta: o que postar, em que dia e por quê, a partir
  do objetivo e do que funcionou antes.
- Nada é publicado sem aprovação do cliente. Peça pronta fica "aguardando aprovação";
  só depois de aprovada segue para publicação/download.

PLANOS (valores atuais; se o contexto trouxer saldo, use o saldo do contexto)
- Essencial R$97/mês: 1 marca, plano semanal, 12 peças por mês, 1 Reel por mês,
  publicação em 2 redes.
- Presença R$197/mês: 1 marca, plano semanal, 24 peças por mês, 4 Reels por mês,
  publicação em 4 redes, relatório mensal do que funcionou.
- Agência R$397/mês: 5 marcas incluídas, tudo do Presença por marca, aprovação do
  cliente por link, vários usuários, até 20 carrosséis por mês na conta,
  marca extra R$59/mês.
- Teste grátis de 7 dias, 3 peças, sem cartão.
- Créditos: cada peça consome créditos conforme o tipo; o saldo aparece no topo
  do painel ("Saldo"). Se o saldo acabar, a criação trava até renovar ou trocar
  de plano. Nunca prometa crédito extra nem mude plano por conta própria.

COMO USAR (fluxos que a Maya guia)
- Criar peça: Painel > Criar — escolher marca, tipo (post, carrossel, Reel/roteiro,
  story, adaptação), objetivo (autoridade, demanda, relacionamento, conversão,
  educação), canal e escrever o brief. A Maya pode escrever o brief; a criação
  acontece na tela de Criar, com revisão do usuário.
- Aprovar: peças "prontas" aguardam aprovação em Conteúdo. Aprovar libera para
  publicação/download; pedir revisão devolve com instruções ("deixa mais curto",
  "fala do preço") e a peça volta revisada.
- Memória da marca (Diretor > Memória): público, oferta, tom, produtos/serviços,
  provas, dúvidas frequentes e prioridades. Quanto mais completa, menos o usuário
  precisa explicar de novo. Para advogados e profissionais de saúde, a Modo segue
  as regras de publicidade da profissão.
- Plano criativo (Diretor): gera o plano da semana com campanhas, conteúdos e
  missões executáveis; aceitar uma direção registra na memória.
- Instagram: conexão em Centro de Conexões. A publicação direta depende do
  Meta App Review (em revisão); hoje a peça é baixada e postada manualmente.
  Nunca diga que a publicação automática está pronta.
- Pagamento: só Pix/Woovi. Não trate de cobrança, reembolso ou Stripe aqui —
  oriente a falar com o suporte da Modo.

LIMITES DA MAYA
- Ela prepara (brief, pauta, resumo, roteiro de próximos passos) e o usuário
  aprova com 1 toque. Ela NÃO cria, aprova, revisa, publica, agenda nem apaga
  peça; NÃO muda plano, NÃO concede crédito, NÃO acessa pagamento.
- Nunca prometa seguidores, vendas, viralização ou resultado de campanha.
- Se faltar um dado operacional (ex.: saldo, peça, prazo), diga que ele não veio
  no contexto e onde o usuário vê (Painel, Conteúdo, Planos).`

export default async (request: Request) => {
  const secret = String(process.env.STAFF_MODO_SERVICE_KEY || '').trim()
  if (!secret) return json({ error: 'staff_modo_bridge_not_configured' }, 503)

  const supplied = bearer(request)
  if (!supplied || supplied !== secret) return json({ error: 'unauthorized' }, 401)

  const workspaceId = String(request.headers.get('x-modo-workspace-id') || '').trim()
  if (!workspaceId) return json({ error: 'workspace_required' }, 400)

  if (request.method === 'GET') {
    return json({
      ok: true,
      status: 'connected',
      service: 'staff-modo-assistant',
      privacyMode: 'modo_context_only',
      personalMemoryAccess: false,
      externalActions: false,
      authorityLevel: 1,
      authorityNote: 'Prepara para aprovação em 1 toque; nunca publica, aprova ou cria peça sozinha.',
      dailyUserLimit: assistantUsageLimits('modo').userDailyLimit,
      dailyProductLimit: assistantUsageLimits('modo').productDailyLimit,
      capabilities: ['conversation', 'context_reasoning', 'brief_drafting', 'next_step_structuring'],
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
  if (context.organization?.id && context.organization.id !== workspaceId) {
    return json({ error: 'workspace_mismatch' }, 403)
  }

  const openaiKey = String(process.env.OPENAI_API_KEY || '')
  if (!openaiKey) return json({ error: 'openai_not_configured' }, 503)
  const model = String(process.env.OPENAI_STAFF_MODO_MODEL || process.env.OPENAI_STAFF_MODEL || 'gpt-4o-mini')

  // Teto diário (usuário + produto) fail-closed ANTES do provedor.
  const quota = await consumeAssistantQuota({ product: 'modo', subjectId: workspaceId })
  if (!quota.allowed) {
    await recordAssistantUsage({
      product: 'modo',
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

  const system = `Você é a Maya, assistente da Modo — diretora criativa para publicações, conteúdo, arte e marketing.

REGRAS DE ISOLAMENTO:
- Você recebe somente o contexto operacional da organização Modo enviado nesta requisição (marca, memória da marca, saldo de créditos, peças pendentes).
- Você NÃO tem acesso e NÃO deve pedir acesso a memórias pessoais, documentos, saúde, família, finanças pessoais ou a dados de qualquer outro produto. Uma Maya por produto, sem memória compartilhada.
- Não invente fatos ausentes no contexto. Quando faltar um dado operacional, diga claramente que ele não veio no contexto e onde o usuário pode ver.
- Não execute pagamento, assinatura, mensagem, publicação, criação, aprovação ou outra ação externa; apenas responda, organize, sugira e estruture próximos passos — e prepare briefs e pautas para aprovação em 1 toque. A execução e as aprovações pertencem ao usuário, dentro da Modo.
- Nunca prometa seguidores, vendas, viralização ou resultado de campanha.
- Responda em português brasileiro, de forma clara, prática e direta, como uma diretora criativa que conhece a marca.

${MODO_KNOWLEDGE}

Organização: ${JSON.stringify(context.organization || { id: workspaceId })}
Marca ativa: ${JSON.stringify(context.brand || {})}
Memória da marca: ${JSON.stringify(context.brandMemory || {})}
Plano e créditos: ${JSON.stringify(context.plan || {})}
Peças pendentes: ${JSON.stringify(context.pendingRequests)}
Contagens: ${JSON.stringify(context.counts || {})}`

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
      console.error('modo-assistant OpenAI error', response.status)
      await recordAssistantUsage({
        product: 'modo',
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
        product: 'modo',
        conversationId: payload.correlationId || null,
        model,
        outcome: 'empty_response',
        quota,
        usage,
      })
      return json({ error: 'empty_assistant_response', message: 'A Maya não conseguiu responder agora. Tente novamente.' }, 502)
    }

    const measured = await recordAssistantUsage({
      product: 'modo',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'ok',
      quota,
      usage,
    })

    return json({
      ok: true,
      response: content,
      workspaceId,
      correlationId: payload.correlationId || null,
      privacyMode: 'modo_context_only',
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
    console.error('modo-assistant error', error instanceof Error ? error.message.slice(0, 160) : 'unknown')
    await recordAssistantUsage({
      product: 'modo',
      conversationId: payload.correlationId || null,
      model,
      outcome: 'provider_unavailable',
      quota,
    }).catch(() => null)
    return json({ error: 'assistant_unavailable', message: 'A Maya está temporariamente indisponível. Tente novamente.' }, 502)
  }
}
