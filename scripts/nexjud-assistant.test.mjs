import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const assistant = await readFile(new URL('../netlify/functions/nexjud-assistant.mts', import.meta.url), 'utf8')
const gateway = await readFile(new URL('../netlify/functions/staff-capabilities.mts', import.meta.url), 'utf8')
const template = await readFile(new URL('../netlify/functions/nexoffice-assistant.mts', import.meta.url), 'utf8')

test('NexJud assistant mirrors the nexoffice-assistant template, fail-closed', () => {
  assert.match(template, /STAFF_NEXOFFICE_SERVICE_KEY/)
  assert.match(assistant, /STAFF_NEXJUD_SERVICE_KEY/)
  assert.match(assistant, /staff_nexjud_bridge_not_configured/)
  assert.match(assistant, /x-nexjud-user-id/)
  assert.match(assistant, /user_mismatch/)
  assert.match(assistant, /nexjud_context_only/)
  assert.match(assistant, /personalMemoryAccess: false/)
  assert.match(assistant, /externalActions: false/)
  assert.match(assistant, /authorityLevel: 1/)
  assert.match(assistant, /draft_preparation/)
})

test('NexJud guardrails: seu processo anchor, no definitive legal advice', () => {
  assert.match(assistant, /seu processo/)
  assert.match(assistant, /Nunca dê aconselhamento jurídico definitivo/)
  assert.match(assistant, /Nunca prometa nem preveja resultado/)
  assert.match(assistant, /só PREPARA rascunhos/)
  assert.match(assistant, /Pro R\$ 129\/mês/)
  assert.doesNotMatch(assistant, /web\.appointment\.search/)
  assert.doesNotMatch(assistant, /web\.restaurant\.reserve/)
})

test('NexJud source is assistant-only in the gateway (403, no clinic search)', () => {
  assert.match(gateway, /'nexjud'/)
  assert.match(gateway, /STAFF_NEXJUD_SERVICE_KEY/)
  assert.match(gateway, /auth\.sourceApp === 'nexjud'/)
  assert.match(gateway, /nexjud: 'assistant_only'/)
})
