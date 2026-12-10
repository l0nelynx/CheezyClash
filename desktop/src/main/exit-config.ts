import type { ExitBinding, ExitProxy } from '../shared/exit-proxy'
import { randomUUID } from 'node:crypto'

export interface EntrySelector { source: string; guard: string; aliases: Record<string, string>; home?: boolean }

type Mapping = Record<string, any>
const maps = (value: unknown): Mapping[] => Array.isArray(value) ? value.filter(v => v && typeof v === 'object') : []
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(v => typeof v === 'string') : []
const finalTarget = new Set(['AND', 'OR', 'NOT', 'DOMAIN-REGEX', 'PROCESS-NAME-REGEX', 'PROCESS-PATH-REGEX'])

// Match the pinned core's ParseRulePayload, including regex payloads containing commas.
function splitRule(line: string) {
  const fields = line.split(',')
  const type = fields[0].trim().toUpperCase()
  const index = type === 'MATCH' ? 1 : finalTarget.has(type) ? fields.length - 1 : 2
  return { fields, index, type, target: type === 'SUB-RULE' ? '' : fields[index]?.trim() }
}

export function exitContext(doc: Mapping) {
  const groups = maps(doc['proxy-groups'])
  const lists = [doc.rules, ...Object.values(doc['sub-rules'] ?? {})]
  const targets = new Set(lists.flatMap(strings).map(line => splitRule(line).target))
  const visible = groups.filter(g => !g.hidden && g.name !== 'GLOBAL' &&
    ['select', 'url-test', 'fallback', 'load-balance', 'relay', 'compatible'].includes(g.type))
  const global = groups.find(g => g.name === 'GLOBAL')
  const primary = (global && strings(global.proxies).find(name => visible.some(g => g.name === name))) || visible[0]?.name
  const names = groups.map(g => String(g.name))
  if (!global && targets.has('GLOBAL')) names.push('GLOBAL')
  return { primary: String(primary ?? ''), groups: names.filter(name => targets.has(name)) }
}

const localTypes = new Set(['direct', 'compatible', 'pass', 'pass-rule', 'dns', 'rematch', 'reject', 'reject-drop'])
const providerLocalTypes = 'Direct|Compatible|Pass|PassRule|Dns|Rematch'

// Only generate a private counterpart for branches that could resolve locally.
// A fully remote automatic group is shared with Home, including its health history.
export function applyExit(doc: Mapping, binding: ExitBinding, exit: ExitProxy, password: string,
  probePort: number) {
  const context = exitContext(doc)
  if (String(doc.mode ?? 'rule').toLowerCase() !== 'rule') throw Error('Exit proxy requires rule mode.')
  if (!context.primary) throw Error('No primary proxy group is available.')
  if (!binding.groups.length || binding.groups.some(g => !context.groups.includes(g))) {
    throw Error('Review the selected groups before applying this profile.')
  }
  const groups = maps(doc['proxy-groups'])
  const nodes = maps(doc.proxies)
  const providers = Object.keys(doc['proxy-providers'] ?? {}).sort()
  const subRules: Mapping = doc['sub-rules'] ?? {}
  const regexGuards: Mapping = {}
  const used = new Set([...groups, ...nodes].map(x => x.name).concat(providers, Object.keys(subRules)))
  function allocate(base: string) {
    let name = base
    for (let i = 2; used.has(name); i++) name = base + '-' + i
    used.add(name)
    return name
  }
  const generation = randomUUID()
  const output = allocate('Cheezy-Exit-' + generation)
  // Put the secret-bearing node in an inline provider. include-all-proxies still
  // sees exactly the original nodes. Expand include-all-providers before adding it.
  for (const group of groups) {
    if (group['include-all'] || group['include-all-providers']) {
      if (group['include-all']) group['include-all-proxies'] = true
      delete group['include-all']
      delete group['include-all-providers']
      group.use = providers
    }
  }
  const protectedGroups = new Map<string, string>()
  const pending = new Set<string>()
  const generated: Mapping[] = []
  const selectors: EntrySelector[] = []
  const blockedAutomatic: string[] = []
  function secure(name: string): string {
    const known = protectedGroups.get(name)
    if (known) return known
    const node = nodes.find(n => n.name === name)
    if (node) return localTypes.has(String(node.type).toLowerCase()) ? 'REJECT' : name
    const group = groups.find(g => g.name === name)
    if (!group || pending.has(name)) return 'REJECT'
    pending.add(name)
    const members = strings(group.proxies)
    const safeMembers = members.map(secure)
    pending.delete(name)
    const listed = group['include-all-proxies'] ? nodes : []
    const remoteList = listed.every(n => !localTypes.has(String(n.type).toLowerCase()))
    const sources = strings(group.use).map(id => doc['proxy-providers']?.[id])
    const inline = sources.every(p => p?.type === 'inline' && maps(p.payload).every(n => !localTypes.has(String(n.type).toLowerCase())))
    const inlineMembers = inline && sources.some(p => maps(p.payload).length && !p.filter && !p['exclude-filter'] && !p['exclude-type'])
    const alwaysPopulated = (members.length || listed.length || inlineMembers) &&
      !group.filter && !group['exclude-filter'] && !group['exclude-type']
    const excluded = String(group['exclude-type'] ?? '').toLowerCase().split('|')
    const providersSafe = inline || providerLocalTypes.toLowerCase().split('|').every(t => excluded.includes(t))
    const fallback = group['empty-fallback']
    const fallbackSafe = fallback === 'REJECT' || fallback === 'REJECT-DROP' ||
      nodes.some(n => n.name === fallback && !localTypes.has(n.type))
    if (providersSafe && remoteList && members.every((m, i) => m === safeMembers[i]) &&
        (alwaysPopulated || fallbackSafe)) {
      protectedGroups.set(name, name)
      return name
    }
    // Two independent url-test/fallback groups can select different servers.
    // Never approximate an automatic choice that might open a local socket.
    if (group.type !== 'select') {
      blockedAutomatic.push(name)
      protectedGroups.set(name, 'REJECT')
      return 'REJECT'
    }
    const guarded = allocate('Cheezy-Entry-' + generation + '-' + generated.length)
    // A withdrawn provider member falls back to the first member. Keep that
    // sentinel even if the original selector's filters would exclude it.
    const copy: Mapping = { ...group, name: guarded, hidden: true,
      proxies: ['REJECT', ...new Set(safeMembers.filter(n => n !== 'REJECT'))],
      'default-selected': 'REJECT', 'empty-fallback': 'REJECT', 'exclude-type': providerLocalTypes }
    delete copy['exclude-filter']
    delete copy.filter
    selectors.push({ source: name, guard: guarded, aliases: Object.fromEntries(members.map((m,i) => [m,safeMembers[i]])) })
    generated.push(copy)
    protectedGroups.set(name, guarded)
    return guarded
  }
  let entry = secure(context.primary)
  if (groups.some(g => g.name === 'GLOBAL')) {
    // A custom GLOBAL can filter/reorder its members. Only the running core
    // knows the exact first group displayed by Home.
    const candidates = groups.filter(g => g.name !== 'GLOBAL' && !g.hidden)
    const aliases = Object.fromEntries(candidates.map(g => [g.name, secure(g.name)]))
    entry = allocate('Cheezy-Home-' + generation)
    generated.push({ name: entry, type: 'select', hidden: true, proxies: [...new Set(['REJECT', ...Object.values(aliases)])] })
    selectors.push({ source: '', guard: entry, aliases, home: true })
  }
  const provider = allocate('Cheezy-Exit-Provider')
  const nodeName = allocate('Cheezy-Exit-Node')
  // Mihomo reports dialer-proxy as a separate Inner tracker. Tag its chain
  // even when Home is a native url-test shared with ordinary connections.
  const dialerTag = allocate('Cheezy-Dialer-' + generation)
  generated.push({ name: dialerTag, type: 'select', hidden: true, proxies: [entry] })
  const node: Mapping = { name: nodeName, type: exit.type, server: exit.server, port: exit.port,
    'dialer-proxy': dialerTag, udp: exit.type === 'socks5' && exit.udp }
  if (exit.username) node.username = exit.username
  if (password) node.password = password
  doc['proxy-providers'] = { ...doc['proxy-providers'], [provider]: { type: 'inline', payload: [node] } }
  // Preserve the original rule target in the connection itself. Equal rule
  // payloads in different sub-rules can legitimately lead to different groups.
  const targets = new Map<string, string>()
  for (const group of new Set(binding.groups)) {
    const tag = allocate('Cheezy-Route-' + generation + '-' + targets.size)
    targets.set(group, tag)
    generated.push({ name: tag, type: 'select', hidden: true, proxies: [output] })
  }
  doc['proxy-groups'] = [...groups, ...generated, { name: output, type: 'select', hidden: true,
    use: [provider], 'empty-fallback': 'REJECT' }]
  function rewrite(lines: string[]) {
    return lines.flatMap(line => {
      const { fields, index, target, type } = splitRule(line)
      const ruleTarget = target && targets.get(target)
      if (!ruleTarget) return [line]
      fields[index] = ruleTarget
      const routed = fields.join(',')
      if (node.udp) return [routed]
      if (type === 'MATCH') return ['NETWORK,udp,REJECT', routed]
      if (type.endsWith('-REGEX')) {
        // Literal parentheses and escaped delimiters in a regex do not have
        // the same grammar as a nested AND expression.
        const guard = allocate('Cheezy-UDP-' + Object.keys(regexGuards).length)
        fields[index] = 'REJECT'
        regexGuards[guard] = [fields.join(',')]
        return ['SUB-RULE,(NETWORK,udp),' + guard, routed]
      }
      fields.splice(index, 1)
      return ['AND,((NETWORK,udp),(' + fields.join(',') + ')),REJECT', routed]
    })
  }
  doc.rules = rewrite(strings(doc.rules))
  for (const key of Object.keys(subRules)) subRules[key] = rewrite(strings(subRules[key]))
  if (Object.keys(regexGuards).length) doc['sub-rules'] = { ...subRules, ...regexGuards }
  doc.tunnels = [...(doc.tunnels ?? []), 'tcp,127.0.0.1:' + probePort + ',api.ipify.org:443,' + output]
  const groupByTag = Object.fromEntries([...targets].map(([group, tag]) => [tag, group]))
  const connectionLabels = { output, nodeName, dialerTag, groupByTag, exitName: exit.name }
  return { output, entry, probePort, selectors, blockedAutomatic, connectionLabels }
}

export function guardChoice(selector: EntrySelector, choice: string, available: string[]) {
  const target = Object.hasOwn(selector.aliases, choice) ? selector.aliases[choice] : choice
  return available.includes(target) ? target : 'REJECT'
}

interface SelectorApi {
  getProxies(): Promise<Record<string, { now?: string; all?: string[] }>>
  getGroups(): Promise<Array<{ name: string }>>
  selectProxy(group: string, name: string): Promise<unknown>
}

export async function syncEntrySelectors(api: SelectorApi, selectors: EntrySelector[] = []) {
  if (!selectors.length) return
  const proxies = await api.getProxies()
  for (const selector of selectors) {
    const guard = proxies[selector.guard]
    const selected = selector.home ? (await api.getGroups())[0]?.name : proxies[selector.source]?.now
    const chosen = guardChoice(selector, selected ?? '', guard?.all ?? [])
    if (guard?.now !== chosen) await api.selectProxy(selector.guard, chosen)
  }
}
