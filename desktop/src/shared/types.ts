import { normalizeCustomRules, type CustomRule } from './custom-rules.ts'

export type ConnectionMode = 'proxy' | 'tun'

/** @deprecated Persisted shape migrated to CustomRule. */
export interface AccessControlRule {
  id: string
  processName: string
  /** Clash policy: DIRECT | PROXY | REJECT | proxy-group name */
  policy: string
}

export interface AppSettings {
  systemProxy: boolean
  mixedPort: number
  allowLan: boolean
  /** @deprecated migrated to connectionMode; kept for YAML tun.enable sync */
  tunEnabled: boolean
  connectionMode: ConnectionMode
  tunStack: 'system' | 'gvisor' | 'mixed' | 'mips'
  /** Override profile YAML network and TUN settings with Desktop values. */
  networkOverrideEnabled: boolean
  /** TUN interface MTU used when Desktop network override is enabled. */
  tunMtu: number
  autoStart: boolean
  autoConnect: boolean
  xrayMuxEnabled: boolean
  xrayMuxConcurrency: number
  /** 0 means omitted from generated YAML / unlimited (pack-first). */
  xrayMuxMaxConnections: number
  /** 0 means omitted from generated YAML / unlimited. */
  xrayMuxMaxDialsPerMinute: number
  customRules: CustomRule[]
}

export interface ProfileMeta {
  id: string
  name: string
  url?: string
  updatedAt: number
  createdAt: number
  subscription?: SubscriptionInfo
  /** From profile-update-interval header (hours). 0 / omit = no auto-update. */
  updateIntervalHours?: number
  /** Stable account-managed identity. Omitted for manual/imported profiles. */
  managedKey?: string
}

export interface SubscriptionInfo {
  title?: string
  announce?: string
  tag?: string
  /** Optional support page from the subscription `support-url` header. */
  supportUrl?: string
  /** Optional graph color from the subscription `cheezy-accent` header. */
  accentColor?: string
  upload: number
  download: number
  total: number
  /** Unix seconds; 0 = unknown */
  expire: number
}

export interface TrafficSnapshot {
  up: number
  down: number
  upTotal: number
  downTotal: number
}

export interface PublicIpSnapshot {
  state: 'disconnected' | 'pending' | 'ready'
  ip?: string
  countryCode?: string
  provider?: string
  retryAt?: number
}

/** Live tracker fields exposed by Mihomo's GET /connections. */
export interface ConnectionInfo {
  id: string
  metadata: {
    network?: string
    type?: string
    host?: string
    sourceIP?: string
    sourcePort?: string
    destinationIP?: string
    destinationPort?: string
    remoteDestination?: string
    process?: string
    processPath?: string
  }
  upload: number
  download: number
  start: string
  /** Mihomo stores the outbound first, followed by its enclosing groups. */
  chains: string[]
  /** Resolved Desktop labels in client-to-destination order. */
  displayRoute?: (string | null)[]
  rule: string
  rulePayload: string
}

export interface ConnectionsSnapshot {
  connections: ConnectionInfo[]
  sampledAt: number
}

export interface ProxyNodeInfo {
  type?: string
  network?: string
  serverDescription?: string
}

export interface ProxyGroupInfo {
  name: string
  type: string
  now: string
  all: string[]
  /** Display metadata for group members, without connection credentials. */
  members?: Record<string, ProxyNodeInfo>
  /** Optional group icon URL from YAML `icon:` (https only). */
  icon?: string
  /**
   * Last known delays from core proxy history (ms).
   * `-1` = last check failed; omit = never tested.
   */
  delays?: Record<string, number>
}

export interface CoreStatus {
  /** Standalone live UI observes a core owned by another client. */
  readOnly?: boolean
  /** Unknown when recovering an already-running helper. */
  connectedAt?: number
  running: boolean
  /** The active saved config has a different byte size from the running core's config. */
  configUpdateAvailable?: boolean
  mode: ConnectionMode
  pid?: number
  controller: string
  secret: string
  lastError?: string
  helperReady: boolean
  privilegesOk: boolean
}

export type MacTunSetup = 'needed' | 'approval' | 'installing' | 'ready' | 'cancelled' | 'error' | 'removing'

export interface TunStatus {
  macSetup?: MacTunSetup
  helperManagementAvailable?: boolean
  helperSetupAvailable?: boolean
  enabled: boolean
  helperInstalled: boolean
  helperRunning: boolean
  privilegesOk: boolean
  lastError?: string
}

export const DEFAULT_SETTINGS: AppSettings = {
  systemProxy: true,
  mixedPort: 7890,
  allowLan: false,
  tunEnabled: false,
  connectionMode: 'proxy',
  tunStack: 'mixed',
  networkOverrideEnabled: false,
  tunMtu: 1500,
  autoStart: false,
  autoConnect: false,
  xrayMuxEnabled: false,
  xrayMuxConcurrency: 32,
  xrayMuxMaxConnections: 3,
  xrayMuxMaxDialsPerMinute: 3,
  customRules: [],
}

/** Normalize persisted settings and migrate legacy tunEnabled values. */
export function normalizeSettings(
  raw: Partial<AppSettings> & { accessControlRules?: unknown },
): AppSettings {
  const { accessControlRules: legacyAccessControlRules, ...canonicalRaw } = raw
  const merged: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...canonicalRaw,
    customRules: normalizeCustomRules(raw.customRules, legacyAccessControlRules),
  }

  if (raw.connectionMode === 'proxy' || raw.connectionMode === 'tun') {
    merged.connectionMode = raw.connectionMode
  } else if (typeof raw.tunEnabled === 'boolean') {
    merged.connectionMode = raw.tunEnabled ? 'tun' : 'proxy'
  }

  merged.tunEnabled = merged.connectionMode === 'tun'
  merged.autoStart = raw.autoStart === true
  merged.autoConnect = raw.autoConnect === true
  merged.networkOverrideEnabled = raw.networkOverrideEnabled === true
  merged.tunMtu =
    typeof raw.tunMtu === 'number' &&
    Number.isInteger(raw.tunMtu) &&
    raw.tunMtu >= 576 &&
    raw.tunMtu <= 9000
      ? raw.tunMtu
      : DEFAULT_SETTINGS.tunMtu
  merged.xrayMuxEnabled =
    typeof raw.xrayMuxEnabled === 'boolean' ? raw.xrayMuxEnabled : DEFAULT_SETTINGS.xrayMuxEnabled
  merged.xrayMuxConcurrency =
    typeof raw.xrayMuxConcurrency === 'number' &&
    Number.isInteger(raw.xrayMuxConcurrency) &&
    raw.xrayMuxConcurrency >= 1
      ? raw.xrayMuxConcurrency
      : DEFAULT_SETTINGS.xrayMuxConcurrency
  merged.xrayMuxMaxConnections =
    typeof raw.xrayMuxMaxConnections === 'number' &&
    Number.isInteger(raw.xrayMuxMaxConnections) &&
    raw.xrayMuxMaxConnections >= 0
      ? raw.xrayMuxMaxConnections
      : DEFAULT_SETTINGS.xrayMuxMaxConnections
  merged.xrayMuxMaxDialsPerMinute =
    typeof raw.xrayMuxMaxDialsPerMinute === 'number' &&
    Number.isInteger(raw.xrayMuxMaxDialsPerMinute) &&
    raw.xrayMuxMaxDialsPerMinute >= 0
      ? raw.xrayMuxMaxDialsPerMinute
      : DEFAULT_SETTINGS.xrayMuxMaxDialsPerMinute
  return merged
}

export const HELPER_PORT = 47991
export const HELPER_IDENTITY = 'CheezyHelper/1'
export const CONTROLLER_HOST = '127.0.0.1'
export const CONTROLLER_PORT = 9090

/** UI label BLOCK → Clash REJECT */
export { clashToPolicyLabel, policyToClash } from './custom-rules.ts'
