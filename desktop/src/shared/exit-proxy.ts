export interface ExitProxy {
  id: string
  name: string
  type: 'http' | 'socks5'
  server: string
  port: number
  username: string
  udp: boolean
  hasPassword: boolean
}

export type ExitDraft = Omit<ExitProxy, 'hasPassword'> & { password?: string }
export interface ExitBinding { enabled: boolean; exitId: string; groups: string[] }
export const emptyBinding: ExitBinding = { enabled: false, exitId: '', groups: [] }

export interface ExitState {
  catalog: ExitProxy[]
  binding: ExitBinding
  groups: string[]
  primary: string
  secureStorage: boolean
  usedBy: Record<string, string[]>
  applied: { name: string; blockedGroups: string[] } | null
}

export interface ExitApi {
  getExitState(profileId: string): Promise<ExitState>
  saveExit(profileId: string, binding: ExitBinding, draft?: ExitDraft): Promise<ExitState>
  deleteExit(profileId: string, id: string): Promise<ExitState>
  checkExitIp(profileId: string): Promise<{ ip: string; at: number }>
}

export function parseExitUrl(input: string): ExitDraft {
  try {
    const url = new URL(input.trim())
    const type = url.protocol.slice(0, -1)
    if ((type !== 'http' && type !== 'socks5') || !url.hostname ||
      (url.pathname && url.pathname !== '/') || url.search || url.hash) throw Error()
    const server = url.hostname.replace(/^\[|\]$/g, '')
    return { id: '', type, server, name: server, port: Number(url.port || (type === 'http' ? 80 : 1080)),
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password), udp: false }
  } catch { throw new Error('Enter an HTTP or SOCKS5 proxy URL.') }
}
