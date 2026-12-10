# Staff ↔ MindCompliance (NR1Check) — Maya da empresa

O bridge `netlify/functions/mindcompliance-assistant.mts` permite que o NR1Check
use o Staff como engine conversacional para o contexto **da empresa** — a Maya
do MindCompliance. Molde: `nexoffice-assistant.mts`.

## Privacidade por desenho

O endpoint não consulta `staff_memories`, `staff_documents`, Smart Inbox,
saúde, família ou finanças pessoais do usuário. O único contexto permitido é o
snapshot operacional enviado pelo próprio NR1Check na requisição: dados da
empresa, contagens agregadas, níveis de risco por dimensão, status de
documentos/PGR e próximos passos.

Regra de LGPD do mapeamento Fase 1: **nunca** atravessam respostas individuais
da avaliação psicossocial — só o documento/resultado agregado final. A função
não tem acesso à tabela de respostas e o prompt proíbe pedir ou usar
respostas individuais.

## Guardrails de NR-1 (em código e em prompt)

- Nunca garante adequação legal à NR-1 nem dá parecer jurídico/técnico definitivo.
- Sempre que fala do diagnóstico gratuito ou do índice de prontidão, lembra que
  ele não substitui parecer técnico ou jurídico.
- Zero ação externa: não envia, publica, assina, agenda ou cobra nada. A Maya
  responde, organiza, sugere e prepara rascunhos; a execução e as aprovações
  pertencem à empresa, dentro do NR1Check.
- Uma Maya por produto, sem memória compartilhada entre produtos e sem memória
  persistente: cada conversa começa do contexto da requisição.

## Autenticação

A função exige:

- `Authorization: Bearer <segredo de serviço>`
- `X-MindCompliance-Company-ID: <id numérico da empresa no NR1Check>`

No runtime do Staff (Netlify), configure `STAFF_MINDCOMPLIANCE_SERVICE_KEY`.
O valor correspondente fica somente no backend do NR1Check (Render) como
`STAFF_MINDCOMPLIANCE_SERVICE_KEY`. Nunca exponha essa credencial no frontend.

## Rotas

A função Netlify é publicada em:

`/.netlify/functions/mindcompliance-assistant`

`GET` autenticado retorna health/capabilities do bridge.
`POST` recebe `message`, `conversationHistory`, `agentRole`, `context` e
`correlationId`. O `context.company.id`, quando presente, deve coincidir com
`X-MindCompliance-Company-ID`.

Base de conhecimento do produto:
`netlify/functions/_shared/mindcompliance-knowledge.mts`
(`MINDCOMPLIANCE_KNOWLEDGE_VERSION`).

## Gateway (staff-capabilities)

A fonte `mindcompliance` está liberada em `staff-capabilities.mts` com sessão
validada no próprio produto (`STAFF_MINDCOMPLIANCE_SESSION_URL`, padrão
`https://mindcompliance.org/api/staff/session` — rota criada no repo nr1check
nesta mesma fase). Nenhuma capability web está habilitada para esta fonte: a
busca de horários `web.appointment.search` é específica de saúde e responde
`403 unsupported_scope`. A conversa da Maya não passa por este gateway.

## Testes

```bash
npm run test:mindcompliance-assistant   # 5 testes (molde, guardrails, base, gateway)
npm run test:capabilities               # 8 testes do gateway (não podem regredir)
```

## Ligar em produção (fora do código — precisa do Henrique)

1. Criar `STAFF_MINDCOMPLIANCE_SERVICE_KEY` no Netlify do Staff (app.smartbots.club)
   e o mesmo valor no Render da API NR1Check.
2. Revisar e mergear as PRs draft (esta + a do repo nr1check).
3. Validar com uma empresa real: abrir o Dashboard, perguntar à Maya sobre
   prontidão e próximos passos, confirmar que nenhuma resposta individual vaza.
