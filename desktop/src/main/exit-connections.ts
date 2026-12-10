import type { ConnectionInfo } from '../shared/types'

export interface ExitConnectionLabels {
  output: string
  nodeName: string
  dialerTag: string
  groupByTag: Record<string, string>
  exitName: string
}

// Each Inner tracker records the server actually dialled (including automatic
// choices), but Mihomo does not give the outer tracker its Inner tracker's ID.
// Index the active candidates by network, peer and earliest start per server.
class DialledServers {
  private peers = new Map<string, Map<string, number>>()

  add(key: string, server: string, start: number) {
    let servers = this.peers.get(key)
    if (!servers) this.peers.set(key, servers = new Map())
    servers.set(server, Math.min(servers.get(server) ?? Infinity, start))
  }

  resolve(key: string, start: number): string | null {
    if (!Number.isFinite(start)) return null
    let found: string | null = null
    for (const [server, opened] of this.peers.get(key) ?? []) {
      if (opened > start) continue
      if (found !== null) return null
      found = server
    }
    return found
  }
}

export class ExitConnectionRoutes {
  private generation?: string
  private observed = new Map<string, { start: string; firstHop: string | null }>()

  describe(rows: ConnectionInfo[], labels?: ExitConnectionLabels): ConnectionInfo[] {
    if (this.generation !== labels?.dialerTag) {
      this.observed.clear()
      this.generation = labels?.dialerTag
    }
    if (!labels) return rows
    const dialled = new DialledServers()
    const isEntry = (row: ConnectionInfo) =>
      row.metadata.type?.toLowerCase() === 'inner' && row.chains?.at(-1) === labels.dialerTag
    for (const row of rows) {
      if (!isEntry(row)) continue
      const { network, remoteDestination, host, destinationIP } = row.metadata
      if (!network || !row.chains[0]) continue
      const started = Date.parse(row.start)
      if (!Number.isFinite(started)) continue
      dialled.add(network, row.chains[0], started)
      if (remoteDestination) dialled.add(network + '/' + remoteDestination, row.chains[0], started)
      // Some multiplexed transports expose the address requested from the
      // dialer as RemoteAddr. It is the Inner tracker's destination.
      const destination = host || destinationIP
      if (destination) dialled.add(network + '/' + destination, row.chains[0], started)
    }
    const live = new Map<string, { start: string; firstHop: string | null }>()
    const described = rows.map(row => {
      if (isEntry(row)) return { ...row, displayRoute: [row.chains[0], labels.exitName] }
      const chain = row.chains ?? []
      if (chain[0] !== labels.nodeName || chain[1] !== labels.output) return row
      const group = chain.length === 3 && Object.hasOwn(labels.groupByTag, chain[2])
        ? labels.groupByTag[chain[2]] : undefined
      if (!group && chain.length !== 2) return row
      let observation = this.observed.get(row.id)
      if (!observation || observation.start !== row.start) {
        const { network = '', remoteDestination } = row.metadata
        const start = Date.parse(row.start)
        // TCP wrappers generally preserve the physical peer. SOCKS5 packet
        // trackers report the exit's address instead; use their UDP candidates.
        const key = network === 'tcp' && remoteDestination ? network + '/' + remoteDestination : network
        const firstHop = dialled.resolve(key, start)
        observation = { start: row.start, firstHop }
      }
      live.set(row.id, observation)
      const hops = [observation.firstHop, labels.exitName]
      return { ...row, displayRoute: group ? [group, ...hops] : hops }
    })
    this.observed = live
    return described
  }
}
