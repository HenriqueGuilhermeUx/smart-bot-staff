import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const assistant = await readFile(new URL('../netlify/functions/mindcompliance-assistant.mts', import.meta.url), 'utf8')
const knowledge = await readFile(new URL('../netlify/functions/_shared/mindcompliance-knowledge.mts', import.meta.url), 'utf8')
const gateway = await readFile(new URL('../netlify/functions/staff-capabilities.mts', import.meta.url), 'utf8')
const template = await readFile(new URL('../netlify/functions/nexoffice-assistant.mts', import.meta.url), 'utf8')

test('MindCompliance assistant mirrors the nexoffice-assistant mold', () => {
  assert.match(assistant, /STAFF_MINDCOMPLIANCE_SERVICE_KEY/)
  assert.match(assistant, /x-mindcompliance-company-id/)
  assert.match(assistant, /company_mismatch/)
  assert.match(assistant, /company_required/)
  assert.match(assistant, /staff_mindcompliance_bridge_not_configured/)
  assert.match(assistant, /company_context_only/)
  assert.match(assistant, /externalActions: false/)
  assert.match(assistant, /personalMemoryAccess: false/)
  assert.match(template, /STAFF_NEXOFFICE_SERVICE_KEY/)
})

test('MindCompliance assistant never executes and never promises legal adequacy', () => {
  assert.match(assistant, /Não execute envio, publicação, assinatura, agendamento, cobrança ou outra ação externa/)
  assert.match(assistant, /Nunca garanta que a empresa está adequada à NR-1/)
  assert.match(assistant, /não substitui parecer técnico ou jurídico/)
  assert.match(assistant, /Nunca peça nem use respostas individuais da avaliação psicossocial/)
  assert.doesNotMatch(assistant, /assessmentResponses/)
  assert.doesNotMatch(assistant, /answers/)
})

test('MindCompliance knowledge base carries verified product facts only', () => {
  assert.match(knowledge, /MINDCOMPLIANCE_KNOWLEDGE_VERSION/)
  assert.match(knowledge, /R\$ 79\/mês/)
  assert.match(knowledge, /R\$ 139\/mês/)
  assert.match(knowledge, /R\$ 199\/mês/)
  assert.match(knowledge, /nr1check-mindcompliance\.vercel\.app/)
  assert.match(knowledge, /NÃO substitui parecer técnico ou jurídico/)
  assert.match(knowledge, /NÃO vê respostas individuais/)
  assert.match(assistant, /MINDCOMPLIANCE_KNOWLEDGE/)
  assert.match(assistant, /knowledgeVersion: MINDCOMPLIANCE_KNOWLEDGE_VERSION/)
})

test('Gateway accepts the mindcompliance source and validates its own session URL', () => {
  assert.match(gateway, /'mindcompliance'/)
  assert.match(gateway, /STAFF_MINDCOMPLIANCE_SESSION_URL/)
  assert.match(gateway, /https:\/\/mindcompliance\.org\/api\/staff\/session/)
  assert.match(gateway, /mindcompliance: 'assistant_only'/)
})

test('Gateway exposes no web capability to MindCompliance (appointment search is health-only)', () => {
  assert.match(gateway, /auth\.sourceApp === 'mindcompliance'/)
  assert.match(gateway, /Nenhuma capability web habilitada para o MindCompliance/)
  assert.match(gateway, /mindcompliance-assistant\.mts/)
})
