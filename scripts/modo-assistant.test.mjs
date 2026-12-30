import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const assistant = await readFile(new URL('../netlify/functions/modo-assistant.mts', import.meta.url), 'utf8')
const gateway = await readFile(new URL('../netlify/functions/staff-capabilities.mts', import.meta.url), 'utf8')
const nexoffice = await readFile(new URL('../netlify/functions/nexoffice-assistant.mts', import.meta.url), 'utf8')

test('Modo assistant mirrors the nexoffice-assistant template', () => {
  assert.match(assistant, /STAFF_MODO_SERVICE_KEY/)
  assert.match(assistant, /x-modo-workspace-id/)
  assert.match(assistant, /workspace_mismatch/)
  assert.match(assistant, /OPENAI_API_KEY/)
  assert.match(assistant, /compactContext/)
  assert.match(assistant, /safeHistory/)
  assert.match(nexoffice, /STAFF_NEXOFFICE_SERVICE_KEY/)
})

test('Modo assistant never takes external actions and never publishes', () => {
  assert.match(assistant, /externalActions: false/)
  assert.match(assistant, /personalMemoryAccess: false/)
  assert.match(assistant, /privacyMode: 'modo_context_only'/)
  assert.match(assistant, /Nunca publica/)
  assert.match(assistant, /Nunca prometa seguidores, vendas, viralização/)
  assert.match(assistant, /Nível 2 — NÃO existe aqui/)
  assert.doesNotMatch(assistant, /web\.restaurant\.reserve/)
  assert.doesNotMatch(assistant, /web\.appointment\.search/)
})

test('Modo assistant knowledge covers plans, credits and the approval flow', () => {
  assert.match(assistant, /Essencial R\$97/)
  assert.match(assistant, /Presença R\$197/)
  assert.match(assistant, /Agência R\$397/)
  assert.match(assistant, /Nada é publicado sem aprovação/)
  assert.match(assistant, /Meta App Review/)
  assert.match(assistant, /só Pix\/Woovi/)
  assert.match(assistant, /MODO_KNOWLEDGE/)
})

test('Modo assistant receives only operational Modo context', () => {
  assert.match(assistant, /pendingRequests/)
  assert.match(assistant, /brandMemory/)
  assert.match(assistant, /creditsRemaining/)
  assert.match(assistant, /Não invente fatos ausentes no contexto/)
  assert.doesNotMatch(assistant, /medical_records/)
  assert.doesNotMatch(assistant, /medications/)
  assert.doesNotMatch(assistant, /health_scores/)
  assert.doesNotMatch(assistant, /STAFF_NEXA_SERVICE_KEY/)
  assert.doesNotMatch(assistant, /STAFF_NEXOFFICE_SERVICE_KEY/)
})

test('Gateway knows the modo source but offers it no capability', () => {
  assert.match(gateway, /'modo'/)
  assert.match(gateway, /STAFF_MODO_SERVICE_KEY/)
  assert.match(gateway, /modo: 'brand_context_only'/)
  assert.match(gateway, /auth\.sourceApp === 'modo'/)
  assert.match(gateway, /unsupported_scope/)
})
