import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Regressão do gateway (auditoria Maya 30/12): as PRs de cada produto tocam
// as mesmas linhas de staff-capabilities.mts. Merge fora de sequência (ou
// resolução de conflito apagando uma linha) pode remover a source de outro
// produto silenciosamente. Este teste trava o conjunto completo de sources:
// se qualquer uma sumir do tipo, do roteamento, da privacidade ou do
// bloqueio 403, o CI fica vermelho antes do merge.

const gateway = await readFile(new URL('../netlify/functions/staff-capabilities.mts', import.meta.url), 'utf8')

const ALL_SOURCES = [
  'nexa',
  'healthwallet',
  'mydatamed',
  'mindsteps',
  'sindcopilot',
  'mindcompliance',
  'modo',
  'nexjud',
]

// Fontes cuja conversa vive na função dedicada <produto>-assistant.mts.
// Nenhuma capability web do gateway é habilitada para elas.
const ASSISTANT_ONLY_SOURCES = ['mindsteps', 'sindcopilot', 'mindcompliance', 'modo', 'nexjud']

test('gateway SourceApp union keeps every product source', () => {
  const union = gateway.match(/type SourceApp = (.+)/)?.[1] || ''
  for (const source of ALL_SOURCES) {
    assert.match(union, new RegExp(`'${source}'`), `SourceApp perdeu '${source}'`)
  }
})

test('sourceFromRequest accepts every product source', () => {
  const fn = gateway.match(/function sourceFromRequest[\s\S]*?\n\}/)?.[0] || ''
  for (const source of ALL_SOURCES) {
    assert.match(fn, new RegExp(`source === '${source}'`), `sourceFromRequest perdeu '${source}'`)
  }
})

test('privacyModes declares every product source', () => {
  for (const source of ALL_SOURCES) {
    assert.match(gateway, new RegExp(`${source}: '[a-z_]+'`), `privacyModes perdeu '${source}'`)
  }
})

test('assistant-only sources are blocked with 403 before appointment search', () => {
  const appointmentGate = gateway.indexOf("capability !== 'web.appointment.search'")
  assert.ok(appointmentGate > 0)
  for (const source of ASSISTANT_ONLY_SOURCES) {
    const block = gateway.indexOf(`auth.sourceApp === '${source}'`)
    assert.ok(block > 0, `falta bloqueio 403 para '${source}'`)
    assert.ok(block < appointmentGate, `bloqueio de '${source}' precisa vir antes da busca de horários`)
    const snippet = gateway.slice(block, block + 160)
    assert.match(snippet, /403/)
    assert.match(snippet, /unsupported_scope/)
  }
})

test('each assistant-only source has its own auth path (fail-closed)', () => {
  // Sessão validada no próprio produto:
  assert.match(gateway, /STAFF_MINDSTEPS_SESSION_URL/)
  assert.match(gateway, /STAFF_SINDCOPILOT_SESSION_URL/)
  assert.match(gateway, /https:\/\/sindcopilot\.com\/api\/staff\/session/)
  assert.match(gateway, /STAFF_MINDCOMPLIANCE_SESSION_URL/)
  assert.match(gateway, /https:\/\/mindcompliance\.org\/api\/staff\/session/)
  // Service key própria (sem chave, authorize devolve null):
  assert.match(gateway, /STAFF_MODO_SERVICE_KEY/)
  assert.match(gateway, /STAFF_NEXJUD_SERVICE_KEY/)
  // MindSteps sem URL default: falha fechada até a produção ser definida.
  assert.doesNotMatch(gateway, /mindsteps.*onrender\.com\/api\/staff\/session/)
})
