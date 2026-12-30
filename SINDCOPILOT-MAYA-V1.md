# Maya no SindCopilot — Staff v1 (Ecossistema Alternative Ventures, Fase 1)

> Status: PR em draft, sem merge. Nível de autoridade 1 — prepara tudo para
> 1 toque de aprovação. Nada é enviado, agendado, assinado ou publicado pela
> Maya. Guardrails do SindCopilot: nunca parecer jurídico, nunca prometer
> resultado legal, nunca enviar comunicado a moradores sem aprovação do síndico.

## O que foi criado (repo smart-bot-staff)

| Arquivo | Papel |
|---|---|
| `netlify/functions/sindcopilot-assistant.mts` | Função conversacional da Maya do SindCopilot, espelhando `nexoffice-assistant.mts` (molde por produto). Auth por `STAFF_SINDCOPILOT_SERVICE_KEY` + header `x-sindcopilot-workspace-id`. Recebe só o contexto operacional montado pelo SindCopilot, responde/organiza/sugere/estrutura próximos passos e prepara rascunhos. Zero ação externa. |
| `netlify/functions/staff-capabilities.mts` | Gateway passa a aceitar a fonte `sindcopilot` (`SourceApp`), com URL de sessão própria (`STAFF_SINDCOPILOT_SESSION_URL`, default `https://sindcopilot.com/api/staff/session`) e `privacyModes.sindcopilot = 'assistant_only'` e bloqueio `403 unsupported_scope` para qualquer capability web (a busca de horários de clínica não pode ser disparada por fonte de condomínio). A conversa da Maya **não** passa pelo gateway — vai direto para `sindcopilot-assistant.mts`. O gateway só roteia capabilities web, e `web.appointment.search` não se aplica ao SindCopilot (responde `403 unsupported_scope`). |
| `scripts/sindcopilot-assistant.test.mjs` | Testes estáticos (node:test, mesmo estilo de `staff-capabilities.test.mjs`): molde, nível 1, guardrails, conhecimento real das integrações, fonte no gateway. Rodar com `npm run test:sindcopilot-assistant`. |

## Contrato da função `sindcopilot-assistant`

- `GET` → `{ ok, status: 'connected', service: 'staff-sindcopilot-assistant', privacyMode: 'sindcopilot_context_only', personalMemoryAccess: false, externalActions: false, authorityLevel: 1, capabilities: ['conversation', 'context_reasoning', 'next_step_structuring', 'draft_preparation'] }`
- `POST` (Bearer `STAFF_SINDCOPILOT_SERVICE_KEY`, header `x-sindcopilot-workspace-id`) com `{ message, agentRole?, conversationHistory? (máx 12), context?, correlationId? }`
  - `context`: `{ workspace?, condominium?, portfolio?: { condominiums: [{ id, name, openObligations, overdueObligations, openOccurrences, urgentOccurrences, pendingExpenses }] }, summary? (texto operacional, máx 6000), integrations?: { docWalletEnabled, smartBotsMode, modoEnabled }, priorities?, facts? }`
  - Resposta: `{ ok, response, agentRole, workspaceId, condominiumId, correlationId, privacyMode, personalMemoryAccess: false, externalActions: false, authorityLevel: 1, usage? }`
  - Erros: sem service key → `503 staff_sindcopilot_bridge_not_configured`; sem Bearer válido → `401 unauthorized`; sem workspace → `400 workspace_required`; workspace divergente → `403 workspace_mismatch`; sem OpenAI → `503 openai_not_configured`.
- Modelo: `OPENAI_STAFF_SINDCOPILOT_MODEL` → `OPENAI_STAFF_MODEL` → `gpt-4o-mini`.

## Conhecimento embutido (só fatos verificados — nada inventado)

- SindCopilot: copiloto do síndico profissional (condomínios, obrigações/compliance, ocorrências, documentos, comunicados, financeiro, fornecedores, visitas, assinaturas). Planos Starter R$ 49,90/mês / Pro R$ 149,90/mês.
- DocWallet EXISTE mas está DESLIGADA (via NexOffice, fora do ar, `VITE_NEXOFFICE_ENABLED=false`). A Maya guia o fluxo próprio em `/assinaturas` e nunca afirma que a DocWallet está ativa.
- SmartBots/WhatsApp: só `wa.me` manual — sem envio automático.
- Modo: ainda não integrado ao SindCopilot.
- O Assistente 360 continua existindo (legislação federal + regras internas indexadas). A Maya é a superfície conversacional por cima dele, com o mesmo contexto operacional.

## O que falta para ligar (fora do código — Henrique / deploy)

1. Criar `STAFF_SINDCOPILOT_SERVICE_KEY` no Netlify do smart-bot-staff (site `app.smartbots.club`) — valor gerado na hora, nunca em chat/PR.
2. Criar a MESMA chave no Render do SindCopilot como `STAFF_SINDCOPILOT_SERVICE_KEY` + `STAFF_SINDCOPILOT_ASSISTANT_URL=https://app.smartbots.club/.netlify/functions/sindcopilot-assistant` e redeployar.
3. Revisar e mergear as duas PRs draft (esta + a do repo `sindcopilot`).
4. Teste e2e com sessão real: abrir `/assistente` → "Me resume o dia" → resposta com dados da carteira; confirmar que nada é enviado sem aprovação.

## Dependências que NÃO destravam esta entrega

- NexOffice no ar: só destrava a DocWallet (a Maya já guia o fluxo próprio e avisa que a DocWallet está desligada). Não bloqueia a Maya.
- Kapso Pro: só destrava envio real de WhatsApp. Não bloqueia a Maya (rascunhos continuam).
- Modo: só destrava marketing. Não bloqueia a Maya.
