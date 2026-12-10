import { safeStorage } from 'electron'
import { isIP } from 'node:net'
import { randomUUID } from 'node:crypto'
import { store } from './store'
import { emptyBinding, type ExitBinding, type ExitDraft, type ExitProxy } from '../shared/exit-proxy'

interface StoredExit extends ExitProxy { encrypted?: string }
export interface ExitSettings { catalog: StoredExit[]; bindings: Record<string, ExitBinding> }
const sessions = new Map<string, string>()
let pending: { profileId: string; settings: ExitSettings; passwords: Map<string, string> } | undefined
export function secureExitStorage() {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
}
export function exitSettings(): ExitSettings {
  return store.get('exitSettings') ?? { catalog: [], bindings: {} }
}
export function configuredExit(profileId: string) {
  const stage = pending?.profileId === profileId ? pending : undefined
  const settings = stage?.settings ?? exitSettings()
  const binding = settings.bindings[profileId]
  if (!binding?.enabled) return null
  const exit = settings.catalog.find(e => e.id === binding.exitId)
  if (!exit) throw Error('Choose a saved exit proxy.')
  let password = (stage?.passwords ?? sessions).get(exit.id) ?? ''
  if (exit.encrypted) {
    try { password = safeStorage.decryptString(Buffer.from(exit.encrypted, 'base64')) }
    catch { throw Error('Re-enter the exit proxy password.') }
  }
  if (exit.hasPassword && !password) throw Error('Re-enter the exit proxy password.')
  return { binding, exit, password }
}
export function publicExit(exit: StoredExit): ExitProxy {
  const { encrypted: _secret, ...rest } = exit
  return rest
}
function checkedDraft(input: ExitDraft): ExitProxy {
  const address = input.server.trim()
  const server = address.startsWith('[') && address.endsWith(']') && isIP(address.slice(1,-1)) === 6
    ? address.slice(1,-1) : address
  const validHost = isIP(server) || (server.length <= 253 && !/^[\d.]+$/.test(server) &&
    server.replace(/\.$/, '').split('.').every(s => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(s)))
  if (!validHost || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535 ||
      !['http', 'socks5'].includes(input.type) || !input.name.trim()) throw Error('Check the proxy name, address and port.')
  if ((input.password && !input.username) || /[\r\n]/.test(input.username)) throw Error('Check the proxy username.')
  return { id: input.id || randomUUID(), name: input.name.trim(), server, port: input.port,
    type: input.type, username: input.username, udp: input.type === 'socks5' && input.udp === true, hasPassword: false }
}
let tail: Promise<unknown> = Promise.resolve()
export function serializeExit<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation)
  tail = result.catch(() => {})
  return result
}
export async function saveExit(profileId: string, input: ExitBinding, draft: ExitDraft | undefined,
  apply: () => Promise<void>) {
  const settings = structuredClone(exitSettings())
  const passwords = new Map(sessions)
  const binding = { enabled: input.enabled === true, groups: [...new Set(input.groups)], exitId: input.exitId }
  if (draft) {
    const checked = checkedDraft(draft)
    const previous = settings.catalog.find(e => e.id === checked.id)
    if (draft.id && !previous) throw Error('Choose a saved exit proxy.')
    const next: StoredExit = { ...previous, ...checked, hasPassword: !!previous?.hasPassword }
    if (!next.username || draft.password) {
      delete next.encrypted
      passwords.delete(next.id)
      next.hasPassword = !!draft.password
      if (draft.password) {
        if (secureExitStorage()) next.encrypted = safeStorage.encryptString(draft.password).toString('base64')
        else passwords.set(next.id, draft.password)
      }
    }
    settings.catalog = previous ? settings.catalog.map(e => e.id === next.id ? next : e) : [...settings.catalog, next]
    binding.exitId = next.id
  }
  if ((binding.enabled || binding.exitId) && !settings.catalog.some(e => e.id === binding.exitId)) {
    throw Error('Choose a saved exit proxy.')
  }
  settings.bindings = { ...settings.bindings, [profileId]: binding }
  pending = { profileId, settings, passwords }
  try {
    await apply()
    try { store.set('exitSettings', settings) }
    catch (error) {
      pending = undefined
      await apply()
      throw error
    }
    sessions.clear()
    passwords.forEach((value, key) => sessions.set(key, value))
  } finally { pending = undefined }
}
export function removeExit(id: string) {
  const settings = exitSettings()
  const used = store.get('profiles').filter(p => settings.bindings[p.id]?.exitId === id)
  if (used.length) throw Error('Unlink the exit proxy from these profiles first: ' + used.map(p => p.name).join(', '))
  store.set('exitSettings', { ...settings, catalog: settings.catalog.filter(e => e.id !== id) })
  sessions.delete(id)
}
export function bindingFor(profileId: string) { return exitSettings().bindings[profileId] ?? emptyBinding }
