import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const assistant = await readFile(new URL('../netlify/functions/sindcopilot-assistant.mts', import.meta.url), 'utf8')
const gateway = await readFile(new URL('../netlify/functions/staff-capabilities.mts', import.meta.url), 'utf8')
const template = await readFile(new URL('../netlify/functions/nexoffice-assistant.mts', import.meta.url), 'utf8')

test('SindCopilot assistant mirrors the nexoffice-assistant product pattern', () => {
  assert.match(assistant, /STAFF_SINDCOPILOT_SERVICE_KEY/)
  assert.match(assistant, /x-sindcopilot-workspace-id/)
  assert.match(assistant, /staff_sindcopilot_bridge_not_configured/)
  assert.match(assistant, /workspace_mismatch/)
  assert.match(assistant, /sindcopilot_context_only/)
  assert.match(assistant, /personalMemoryAccess: false/)
  assert.match(assistant, /externalActions: false/)
  // Mesmo contrato do molde: GET de saúde + POST com histórico limitado.
  assert.match(assistant, /request\.method === 'GET'/)
  assert.match(assistant, /slice\(-12\)/)
  assert.match(template, /nexoffice-assistant/)
})

test('Maya do SindCopilot is authority level 1: drafts only, never sends', () => {
  assert.match(assistant, /authorityLevel: 1/)
  assert.match(assistant, /draft_preparation/)
  assert.match(assistant, /NUNCA envie comunicado ou mensagem a moradores/)
  assert.match(assistant, /só PREPARA rascunhos/)
  assert.match(assistant, /A execução e as aprovações pertencem ao síndico/)
  assert.doesNotMatch(assistant, /web\.restaurant\.reserve/)
  assert.doesNotMatch(assistant, /web\.appointment\.search/)
})

test('Maya do SindCopilot never gives a legal opinion nor promises a legal outcome', () => {
  assert.match(assistant, /NUNCA dê parecer jurídico/)
  assert.match(assistant, /NUNCA prometa resultado legal/)
  assert.match(assistant, /sem fonte interna citada/)
})

test('Maya knowledge states the real integration status (no invented availability)', () => {
  assert.match(assistant, /DocWallet EXISTE mas está DESLIGADA/)
  assert.match(assistant, /VITE_NEXOFFICE_ENABLED=false/)
  assert.match(assistant, /só link wa\.me manual/)
  assert.match(assistant, /Modo \(marketing\): ainda não integrado/)
  assert.match(assistant, /Starter R\$ 49,90\/mês, Pro R\$ 149,90\/mês/)
})

test('Gateway accepts the sindcopilot source with its own session URL', () => {
  assert.match(gateway, /'sindcopilot'/)
  assert.match(gateway, /STAFF_SINDCOPILOT_SESSION_URL/)
  assert.match(gateway, /https:\/\/sindcopilot\.com\/api\/staff\/session/)
  assert.match(gateway, /sindcopilot: 'assistant_only'/)
  assert.match(gateway, /auth\.sourceApp === 'sindcopilot'/)
  assert.match(gateway, /unsupported_scope/)
  assert.match(gateway, /sindcopilot-assistant\.mts/)
})

test('SindCopilot assistant receives only operational context, never personal memory', () => {
  assert.match(assistant, /NÃO tem acesso/)
  assert.match(assistant, /memórias pessoais/)
  assert.match(assistant, /Não invente fatos ausentes no contexto/)
  assert.match(assistant, /summary.*slice\(0, 6000\)/)
})
