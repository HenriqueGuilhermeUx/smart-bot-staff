import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const assistant = await readFile(new URL('../netlify/functions/mydatamed-assistant.mts', import.meta.url), 'utf8')
const knowledge = await readFile(new URL('../netlify/functions/_shared/mydatamed-knowledge.mts', import.meta.url), 'utf8')
const gateway = await readFile(new URL('../netlify/functions/staff-capabilities.mts', import.meta.url), 'utf8')

test('MyDataMed assistant follows the NexOffice per-product mold', () => {
  assert.match(assistant, /STAFF_MYDATAMED_SERVICE_KEY/)
  assert.match(assistant, /x-mydatamed-professional-id/)
  assert.match(assistant, /mydatamed_professional_required/)
  assert.match(assistant, /mydatamed_professional_mismatch/)
  assert.match(assistant, /MYDATAMED_KNOWLEDGE/)
  assert.match(assistant, /MYDATAMED_KNOWLEDGE_VERSION/)
  assert.match(assistant, /clinic_context_only/)
  assert.match(assistant, /personalMemoryAccess: false/)
  assert.match(assistant, /externalActions: false/)
  assert.match(assistant, /ephemeral_no_persistence/)
  assert.match(assistant, /level_1_prepare/)
})

test('Assistant never executes and never persists by default', () => {
  assert.match(assistant, /ZERO ação externa, ZERO/)
  assert.match(assistant, /AbortSignal\.timeout\(25000\)/)
  assert.match(assistant, /OPENAI_STAFF_MYDATAMED_MODEL/)
  assert.doesNotMatch(assistant, /web\.restaurant\.reserve/)
  assert.doesNotMatch(assistant, /localStorage|sessionStorage/)
  assert.doesNotMatch(assistant, /memory\.write|memory\.read/)
  assert.doesNotMatch(assistant, /staff-capabilities-worker/)
})

test('Clinical guardrail is enforced in code, not only in the prompt', () => {
  assert.match(assistant, /FORBIDDEN_CLINICAL_KEYS/)
  assert.match(assistant, /sanitizeContext/)
  assert.match(assistant, /looksLikeClinicalQuestion/)
  assert.match(assistant, /CLINICAL_REDIRECT/)
  assert.match(assistant, /consulta-assistida/)
  assert.match(assistant, /clinicalRedirect: true/)
  assert.match(assistant, /droppedClinicalKeys/)
  assert.match(assistant, /anamnese/)
  assert.match(assistant, /hipotese/)
  assert.match(assistant, /prontuario/)
  // Feature questions must NOT trip the guardrail: no bare /receita/ or
  // /prescricao/ pattern exists — only clinical-intent verbs do.
  assert.doesNotMatch(assistant, /\/receita\//)
  assert.doesNotMatch(assistant, /\/prescricao\//)})

test('Only operational clinic context is accepted', () => {
  assert.match(assistant, /agenda\?/)
  assert.match(assistant, /crm\?/)
  assert.match(assistant, /smartbots\?/)
  assert.match(assistant, /modo\?/)
  assert.match(assistant, /signatures\?/)
  assert.match(assistant, /handoffsPending/)
  assert.match(assistant, /creditsBalance/)
  assert.match(assistant, /pendingApprovalPieces/)
})

test('MyDataMed knowledge covers agenda, SmartBots, Modo, DocWallet and plans', () => {
  assert.match(knowledge, /MYDATAMED_KNOWLEDGE_VERSION = '2026-12-10\.1'/)
  assert.match(knowledge, /60 minutos/)
  assert.match(knowledge, /30 minutos/)
  assert.match(knowledge, /9h às 18h/)
  assert.match(knowledge, /9h às 13h/)
  assert.match(knowledge, /R\$97/)
  assert.match(knowledge, /R\$197/)
  assert.match(knowledge, /R\$397/)
  assert.match(knowledge, /500 respostas/)
  assert.match(knowledge, /1\.000 respostas/)
  assert.match(knowledge, /1 crédito = 1 peça/)
  assert.match(knowledge, /12 peças/)
  assert.match(knowledge, /28 peças/)
  assert.match(knowledge, /powered by Modo/)
  assert.match(knowledge, /409/)
  assert.match(knowledge, /ClickSign/)
  assert.match(knowledge, /follow-up, pós-consulta/)
  assert.match(knowledge, /Nunca diagnostica/)
  assert.doesNotMatch(knowledge, /process\.env|API_KEY|SECRET|PASSWORD|TOKEN/)
})

test('Gateway still only approves appointment search for mydatamed', () => {
  assert.match(gateway, /mydatamed/)
  assert.match(gateway, /web\.appointment\.search/)
  assert.match(gateway, /unsupported_scope/)
})
