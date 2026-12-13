import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const assistant = await readFile(new URL('../netlify/functions/nexjud-assistant.mts', import.meta.url), 'utf8')
const knowledge = await readFile(new URL('../netlify/functions/_shared/nexjud-knowledge.mts', import.meta.url), 'utf8')

test('NexJud assistant follows the per-product Maya mold', () => {
  assert.match(assistant, /STAFF_NEXJUD_SERVICE_KEY/)
  assert.match(assistant, /x-nexjud-user-id/)
  assert.match(assistant, /nexjud_user_required/)
  assert.match(assistant, /nexjud_user_mismatch/)
  assert.match(assistant, /staff_nexjud_bridge_not_configured/)
  assert.match(assistant, /unauthorized/)
  assert.match(assistant, /NEXJUD_KNOWLEDGE/)
  assert.match(assistant, /NEXJUD_KNOWLEDGE_VERSION/)
  assert.match(assistant, /operational_context_only/)
  assert.match(assistant, /personalMemoryAccess: false/)
  assert.match(assistant, /externalActions: false/)
  assert.match(assistant, /ephemeral_no_persistence/)
  assert.match(assistant, /level_1_prepare/)
})

test('Assistant never executes and never persists by default', () => {
  assert.match(assistant, /ZERO ação externa, ZERO/)
  assert.match(assistant, /AbortSignal\.timeout\(25000\)/)
  assert.match(assistant, /OPENAI_STAFF_NEXJUD_MODEL/)
  assert.doesNotMatch(assistant, /localStorage|sessionStorage/)
  assert.doesNotMatch(assistant, /memory\.write|memory\.read/)
  assert.doesNotMatch(assistant, /staff-capabilities-worker/)
})

test('Case-content guardrail is enforced in code, not only in the prompt', () => {
  assert.match(assistant, /FORBIDDEN_CASE_KEYS/)
  assert.match(assistant, /sanitizeContext/)
  assert.match(assistant, /droppedCaseKeys/)
  assert.match(assistant, /nomecliente/)
  assert.match(assistant, /textointimacao/)
  assert.match(assistant, /autos/)
  assert.match(assistant, /peticao/)
})

test('Only operational NexJud context is accepted', () => {
  assert.match(assistant, /activeCases/)
  assert.match(assistant, /openIntimations/)
  assert.match(assistant, /dueThisWeek/)
  assert.match(assistant, /nextDeadlines/)
  assert.match(assistant, /recentMovements/)
  assert.match(assistant, /processNumber/)
})

test('Legal guardrails and language rule are present', () => {
  assert.match(assistant, /não substitui o juízo/)
  assert.match(assistant, /Nunca invente jurisprudência/)
  assert.match(assistant, /Nunca prometa resultado/)
  assert.match(knowledge, /seu processo/)
  assert.match(knowledge, /a vara judicial onde seu processo tramita/)
  // "sua vara" só pode aparecer dentro da proibição, nunca como chamada.
  const loose = knowledge.split('\n').filter((line) => line.includes('sua vara') && !/Nunca|nunca/.test(line))
  assert.deepEqual(loose, [])
})

test('Knowledge covers features and plans', () => {
  assert.match(knowledge, /DNA do Juiz/)
  assert.match(knowledge, /Teste gratuito por CNJ/)
  assert.match(knowledge, /Prazo automático/)
  assert.match(knowledge, /R\$197/)
  assert.match(knowledge, /R\$397/)
})
