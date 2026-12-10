import { spawn, type ChildProcess } from 'child_process'
import { mkdirSync, existsSync, copyFileSync, readFileSync, writeFileSync, statSync, renameSync, rmSync } from 'node:fs'
import { prepareExitSnapshot } from './exit-runtime'
import { checkExitTunnel } from './exit-probe'
import { syncEntrySelectors } from './exit-config'
import { join } from 'path'
import { platform } from 'os'
import { BrowserWindow } from 'electron'
import type { ConnectionMode, CoreStatus, TunStatus } from '../shared/types'
import type { CustomRuleDiagnostic } from '../shared/custom-rules'
import { CONTROLLER_HOST, CONTROLLER_PORT } from '../shared/types'
import {
  coreBinaryPath,
  coreHome,
  corePresent,
  wintunPath,
  bundledCoreDir,
  mihomoSafePaths,
  profilesRoot,
} from './paths'
import {
  store,
  getSettings,
  setSettings,
  getSelections,
  isSystemProxyOwned,
  setSystemProxyOwned,
} from './store'
import {
  rebuildConfig,
  activeConfigPath,
  getActiveProfileId,
  readEffectiveNetworkConfig,
  resolveProfileNetwork,
  setReloadActiveCoreHook,
  validateGeneratedConfig,
} from './profiles'
import { mihomoApi } from './mihomo-api'
import { setSystemProxy } from './system-proxy'
import {
  ensureHelper,
  pingHelper,
  queryWindowsService,
  startCoreByHelper,
  stopCoreByHelper,
  replaceCoreViaHelper,
  sha256File,
} from './helper'
import { authorizeForTun, privilegesOk } from './privileges'
import { linuxHelperError } from './linux-helper'
import { ensureMacHelper, macHelperError, macHelperInstalled, macHelperSetupState, maintainMacCoreLease, removeMacHelper } from './mac-helper'
import { log } from './logger'
import { LatestWinsCoordinator, type LifecycleTicket } from './lifecycle-coordinator'
import {
  controllerRequiresRestart,
  readControllerConfig,
  zashboardUrl,
  type ControllerRuntime,
} from './controller-config'

let child: ChildProcess | null = null
let mode: ConnectionMode = 'proxy'
let lastError: string | undefined
let crashCount = 0
let helperMaintenance = false
const intentionalStops = new WeakSet<ChildProcess>()
let controllerRuntime: ControllerRuntime | null = null

/** Restore only once, before IPC/auto-updates can rebuild profile files. */
export function restoreControllerAuth(): void {
  try {
    const saved = store.get('controllerRuntime')
    if (saved && typeof saved.profileId === 'string' && typeof saved.secret === 'string' &&
        typeof saved.externalUi === 'string' && typeof saved.externalUiName === 'string') {
      controllerRuntime = { ...saved }
    } else {
      // Upgrade compatibility: an already-running helper may still be using the
      // old generated config, not the current base.yaml. Never read the legacy
      // global controllerSecret or substitute it into a newly built profile.
      const profileId = getActiveProfileId()
      const path = activeConfigPath()
      if (profileId && path && existsSync(path)) {
        controllerRuntime = { profileId, ...readControllerConfig(readFileSync(path, 'utf8')) }
        store.set('controllerRuntime', controllerRuntime)
      }
    }
    if (controllerRuntime) {
      mihomoApi.setAuth(CONTROLLER_HOST, CONTROLLER_PORT, controllerRuntime.secret)
    }
  } catch {
    log('Could not restore controller credentials from the last applied configuration', 'warn')
  }
}

function useControllerConfig(configPath: string, profileId: string, configSize: number, exitRoute: Partial<ControllerRuntime>): void {
  const payload = readFileSync(configPath, 'utf8')
  const next = { profileId, ...readControllerConfig(payload), configSize, ...exitRoute }
  // Persist before spawn so a restarted UI can reconnect to the helper even if
  // a background subscription refresh later rewrites config.yaml without reload.
  store.set('controllerRuntime', next)
  controllerRuntime = next
  mihomoApi.setAuth(CONTROLLER_HOST, CONTROLLER_PORT, next.secret)
}

function configUpdateAvailable(): boolean {
  const applied = controllerRuntime
  if (typeof applied?.configSize !== 'number' || !Number.isSafeInteger(applied.configSize) ||
      applied.configSize < 0 || applied.profileId !== getActiveProfileId()) return false
  const path = activeConfigPath()
  if (!path) return false
  try {
    return statSync(path).size !== applied.configSize
  } catch {
    return false
  }
}

export async function getDashboardUrl(): Promise<string> {
  const status = await getStatus()
  if (!status.running || !controllerRuntime) throw new Error('Start the VPN before opening Zashboard')
  return zashboardUrl(controllerRuntime)
}

export async function checkAppliedExit(profileId: string) {
  const applied = controllerRuntime
  if (!applied?.exitProbePort || applied.profileId !== profileId || !(await getStatus()).running) {
    throw Error('Apply the exit proxy and connect first.')
  }
  const result = await checkExitTunnel(applied.exitProbePort)
  if (applied !== controllerRuntime || profileId !== getActiveProfileId() || !(await getStatus()).running) {
    throw Error('The active route changed. Check again.')
  }
  return result
}

export function appliedExit(profileId: string) {
  if (controllerRuntime?.profileId !== profileId || !controllerRuntime.exitProbePort) return null
  return { name: controllerRuntime.exitName ?? '', blockedGroups: controllerRuntime.blockedExitGroups ?? [] }
}

export function getConnections() {
  return mihomoApi.getConnections(controllerRuntime?.exitConnectionLabels)
}

export async function selectWithExit(group: string, name: string) {
  const selector = controllerRuntime?.entrySelectors?.find(s => s.source === group)
  if (selector) await mihomoApi.selectProxy(selector.guard, 'REJECT')
  try { await mihomoApi.selectProxy(group, name) }
  finally { if (selector) await syncEntrySelectors(mihomoApi, [selector]) }
}

export async function refreshExitSelections() {
  await syncEntrySelectors(mihomoApi, controllerRuntime?.entrySelectors)
}

type ConfigApplyReason = 'cold-start' | 'profile-switch' | 'live-reload'

interface LifecycleTarget {
  running: boolean
  mode: ConnectionMode
  profileId: string | null
  reason: ConfigApplyReason
  rebuildWhenStopped?: boolean
  clearProxy?: boolean
  preparedConfigPath?: string
}

async function setManagedSystemProxy(port: number): Promise<void> {
  await setSystemProxy(true, port)
  setSystemProxyOwned(true)
}

async function clearManagedSystemProxy(): Promise<void> {
  if (!isSystemProxyOwned()) return
  await setSystemProxy(false, getSettings().mixedPort)
  setSystemProxyOwned(false)
}

function configuredMode(profileId: string | null, requested: ConnectionMode): ConnectionMode {
  const settings = getSettings()
  if (settings.networkOverrideEnabled || !profileId) return requested
  return resolveProfileNetwork(profileId, settings).mode
}

const statusListeners = new Set<(status: CoreStatus) => void>()

export function onCoreStatus(listener: (status: CoreStatus) => void): () => void {
  statusListeners.add(listener)
  return () => { statusListeners.delete(listener) }
}

function broadcast(status: CoreStatus): void {
  for (const listener of statusListeners) listener(status)
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('core:statusChanged', status)
  }
}

export function broadcastCustomRuleDiagnostics(diagnostics: CustomRuleDiagnostic[]): void {
  if (diagnostics.length === 0) return
  for (const diagnostic of diagnostics) {
    log(
      `skipped Custom Rule ${diagnostic.type} (${diagnostic.ruleId}) for profile=${diagnostic.profileId}: ${diagnostic.reason}`,
      'warn',
    )
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.webContents.isDestroyed()) {
      win.webContents.send('customRules:diagnostics', diagnostics)
    }
  }
}

function childAlive(): boolean {
  return child != null && child.exitCode === null && child.signalCode === null
}

let connectedAt: number | undefined

export async function getStatus(): Promise<CoreStatus> {
  const secret = mihomoApi.getSecret()
  const helperReady = await pingHelper()
  const settings = getSettings()
  let running = false
  if (childAlive()) {
    running = true
  } else if (helperReady) {
    running = await mihomoApi.ping()
  }
  const desired = lifecycle.desiredTarget
  let statusMode = running && childAlive() ? mode : settings.connectionMode
  try {
    statusMode =
      running && childAlive()
        ? mode
        : configuredMode(desired?.profileId ?? getActiveProfileId(), settings.connectionMode)
  } catch {
    // Config validation is reported during rebuild/connect; keep status available.
  }
  if (running && !childAlive()) mode = statusMode
  if (platform() === 'darwin' && running && !childAlive() && statusMode === 'tun') maintainMacCoreLease()
  const priv = await privilegesOk(statusMode === 'tun')
  return {
    running,
    connectedAt: running ? connectedAt : undefined,
    configUpdateAvailable: running && configUpdateAvailable(),
    mode: statusMode,
    pid: child?.pid,
    controller: `${CONTROLLER_HOST}:${CONTROLLER_PORT}`,
    secret,
    lastError,
    helperReady,
    privilegesOk: priv,
  }
}

export async function getTunStatus(): Promise<TunStatus> {
  const settings = getSettings()
  const svc = platform() === 'win32' ? await queryWindowsService() : 'none'
  const helperRunning = await pingHelper()
  const running = childAlive() || (helperRunning && (await mihomoApi.ping()))
  const desired = lifecycle.desiredTarget
  let effectiveMode = running ? mode : settings.connectionMode
  try {
    if (!running) {
      effectiveMode = configuredMode(
        desired?.profileId ?? getActiveProfileId(),
        settings.connectionMode,
      )
    }
  } catch {
    // Config validation is reported during rebuild/connect; keep status available.
  }
  return {
    enabled: effectiveMode === 'tun',
    helperInstalled: svc !== 'none' || helperRunning || (platform() === 'darwin' && macHelperInstalled()),
    helperRunning,
    privilegesOk: await privilegesOk(true),
    helperSetupAvailable: ['win32', 'linux', 'darwin'].includes(platform()),
    helperManagementAvailable: platform() === 'darwin',
    macSetup: platform() === 'darwin' ? macHelperSetupState() : undefined,
    lastError: lastError || (platform() === 'darwin' && effectiveMode === 'tun' ? macHelperError() : undefined),
  }
}

function ensureWintun(): void {
  if (platform() !== 'win32') return
  const src = wintunPath()
  const dest = join(bundledCoreDir(), 'wintun.dll')
  if (existsSync(src) && src !== dest) {
    try {
      copyFileSync(src, dest)
    } catch {
      /* already there */
    }
  }
  const homeDll = join(coreHome(), 'wintun.dll')
  if (existsSync(src) && !existsSync(homeDll)) {
    try {
      mkdirSync(coreHome(), { recursive: true })
      copyFileSync(src, homeDll)
    } catch {
      /* ignore */
    }
  }
}

async function spawnCoreDirect(configPath: string): Promise<void> {
  const home = coreHome()
  mkdirSync(home, { recursive: true })
  mkdirSync(profilesRoot(), { recursive: true })
  ensureWintun()
  const bin = coreBinaryPath()
  if (!existsSync(bin)) throw new Error(`mihomo binary missing: ${bin}. Run npm run fetch-core.`)

  const coreProcess = spawn(bin, ['-d', home, '-f', configPath], {
    cwd: bundledCoreDir(),
    env: {
      ...process.env,
      SAFE_PATHS: mihomoSafePaths(),
    },
    windowsHide: true,
  })
  child = coreProcess
  coreProcess.stdout?.on('data', (d) => log(`[core] ${String(d).trim()}`))
  coreProcess.stderr?.on('data', (d) => log(`[core] ${String(d).trim()}`, 'warn'))
  coreProcess.on('exit', (code) => {
    log(`core exited code=${code}`)
    if (child === coreProcess) child = null
    if (!intentionalStops.has(coreProcess)) void onCrash()
  })
  await mihomoApi.waitReady()
}

async function spawnCoreElevated(configPath: string): Promise<void> {
  const home = coreHome()
  mkdirSync(home, { recursive: true })
  mkdirSync(profilesRoot(), { recursive: true })
  ensureWintun()
  const arg = `-d "${home}" -f "${configPath}"`
  const ok = await startCoreByHelper(arg, home, mihomoSafePaths(), configPath)
  if (!ok) throw new Error(platform() === 'darwin' ? macHelperError() : platform() === 'linux' ? linuxHelperError() || 'Linux helper failed to start core' : 'helper failed to start core')
  await mihomoApi.waitReady()
  if (platform() === 'darwin') await mihomoApi.waitTunReady()
}

async function cleanupCore(clearProxy: boolean): Promise<void> {
  connectedAt = undefined
  mihomoApi.stopTraffic()
  try {
    await stopCoreByHelper()
  } catch {
    /* ignore */
  }
  if (child) {
    const coreProcess = child
    child = null
    intentionalStops.add(coreProcess)
    coreProcess.kill()
  }
  if (clearProxy) {
    try {
      await clearManagedSystemProxy()
    } catch {
      /* ignore */
    }
  }
}

async function onCrash(): Promise<void> {
  crashCount++
  lastError = 'core crashed'
  if (crashCount > 5) {
    log('crash loop — giving up', 'error')
    broadcast(await getStatus())
    return
  }
  log(`restarting core after crash (#${crashCount})`)
  const desired = lifecycle.desiredTarget
  if (!desired?.running || !desired.profileId) return
  void lifecycle.request({ ...desired, reason: 'cold-start' }).catch(async (error) => {
    lastError = String(error)
    broadcast(await getStatus())
  })
}

async function reconcileLifecycle(
  ticket: LifecycleTicket<LifecycleTarget>,
  isCurrent: () => boolean,
): Promise<void> {
  const target = ticket.target
  if (!target.running) {
    await cleanupCore(target.clearProxy === true)
    if (controllerRuntime?.exitProbePort) {
      rmSync(join(coreHome(), 'running-config.yaml'), { force: true })
      const { exitProbePort, entrySelectors, exitName, blockedExitGroups, exitConnectionLabels, ...controller } = controllerRuntime
      controllerRuntime = controller
      store.set('controllerRuntime', controller)
    }
    if (!isCurrent()) return
    mode = target.mode
    if (target.rebuildWhenStopped && target.profileId) {
      rebuildConfig(target.profileId)
      log(`applying config profile=${target.profileId} reason=profile-switch (stopped)`)
    }
    lastError = undefined
    log('disconnected')
    const status = await getStatus()
    if (isCurrent()) broadcast(status)
    return
  }

  if (helperMaintenance) throw new Error('TUN service maintenance is in progress.')
  lastError = undefined
  const settings = getSettings()
  const profileId = target.profileId
  if (!profileId) {
    lastError = 'no active profile'
    throw new Error(lastError)
  }

  let effectiveMode = configuredMode(profileId, target.mode)
  if (effectiveMode === 'tun') {
    const auth = await authorizeForTun()
    if (!isCurrent()) return
    if (!auth) {
      lastError = platform() === 'darwin'
        ? macHelperError() || 'TUN service setup is required.'
        : platform() === 'linux' ? linuxHelperError() || 'Linux TUN requires the system helper' : 'privileges required for TUN'
      log(lastError, 'error')
      if (platform() === 'darwin') {
        await cleanupCore(true)
        if (!isCurrent()) return
        broadcast(await getStatus())
        throw new Error(lastError)
      }
      if (!settings.networkOverrideEnabled) throw new Error(lastError)
      effectiveMode = 'proxy'
      log('falling back to mixed-port proxy mode for this session', 'warn')
    }
  }

  if (effectiveMode === 'tun' && platform() === 'win32' && !(await pingHelper())) {
    lastError = 'TUN on Windows requires the helper service — install helper or use Proxy mode'
    throw new Error(lastError)
  }

  const rebuildSettings = settings.networkOverrideEnabled
    ? effectiveMode === 'tun'
      ? { ...settings, tunEnabled: true, connectionMode: 'tun' as const }
      : { ...settings, tunEnabled: false, connectionMode: 'proxy' as const }
    : settings

  const generatedConfigPath =
    target.preparedConfigPath && effectiveMode === target.mode
      ? target.preparedConfigPath
      : rebuildConfig(profileId, rebuildSettings)
  if (!existsSync(generatedConfigPath)) {
    lastError = 'config rebuild failed'
    throw new Error(lastError)
  }

  broadcastCustomRuleDiagnostics(await validateGeneratedConfig(generatedConfigPath, profileId))

  if (!isCurrent()) return
  // Background refreshes rebuild the profile's config.yaml. Give the core a
  // separate snapshot so it cannot read a newer file midway through startup.
  const payload = readFileSync(generatedConfigPath, 'utf8')
  mkdirSync(coreHome(), { recursive: true })
  const configPath = join(coreHome(), 'running-config.yaml')
  const configSize = Buffer.byteLength(payload, 'utf8')
  const exit = await prepareExitSnapshot(profileId, payload)
  const exitRoute = exit ? { exitProbePort: exit.probePort, entrySelectors: exit.selectors,
    exitName: exit.name, blockedExitGroups: exit.blockedAutomatic, exitConnectionLabels: exit.connectionLabels } : {}
  const candidate = exit?.path ?? join(coreHome(), 'next-config.yaml')
  try {
    if (!isCurrent()) return
    if (!exit) writeFileSync(candidate, payload, { encoding: 'utf8', mode: 0o600 })
    const nextController = readControllerConfig(payload)
    if (target.reason === 'live-reload' && effectiveMode === mode &&
        !controllerRequiresRestart(controllerRuntime, profileId, nextController) &&
        await mihomoApi.ping()) {
      if (!isCurrent()) return
      // Serialized with start/stop/profile switches; authenticate using the
      // applied controller snapshot, not a just-rebuilt YAML or global setting.
      log(`applying config profile=${profileId} reason=live-reload`)
      const switchingExit = Boolean(exit || controllerRuntime?.exitProbePort)
      try {
        await mihomoApi.putConfigs(candidate)
        if (switchingExit) {
          await mihomoApi.applySelections(getSelections(profileId))
          await syncEntrySelectors(mihomoApi, exit?.selectors)
          await mihomoApi.closeAllConnections(true)
        }
        renameSync(candidate, configPath)
      }
      catch (error) {
        if (!switchingExit) throw error
        // The controller can apply a PUT before the client observes a timeout.
        // Reapply the last committed snapshot before reporting the old route.
        try {
          await mihomoApi.putConfigs(configPath)
          await mihomoApi.applySelections(getSelections(profileId))
          await syncEntrySelectors(mihomoApi, controllerRuntime?.entrySelectors)
          await mihomoApi.closeAllConnections(true)
        } catch {
          await cleanupCore(true)
          throw Error('Could not restore the previous route. Connection stopped.')
        }
        throw Error('The previous route is still active.')
      }
      if (platform() === 'darwin' && effectiveMode === 'tun') {
        try { await mihomoApi.waitTunReady() }
        catch (error) { lastError = String(error); await cleanupCore(true); throw error }
      }
      // Only a successful apply advances the baseline, even if a later lifecycle
      // request superseded this one while PUT /configs was in flight.
      controllerRuntime = { profileId, ...nextController, configSize, ...exitRoute }
      store.set('controllerRuntime', controllerRuntime)
      if (!isCurrent()) return
      if (!switchingExit) {
        await mihomoApi.applySelections(getSelections(profileId))
        if (isCurrent()) await mihomoApi.closeAllConnections()
      }
      return
    }

    await cleanupCore(false)
    if (!isCurrent()) return
    if (!settings.networkOverrideEnabled || effectiveMode === 'tun') {
      await clearManagedSystemProxy()
    }
    if (!isCurrent()) return

    try {
      log(`lifecycle generation=${ticket.generation} profile=${profileId} reason=${target.reason}`)
      const helperReady = effectiveMode === 'tun' && (await pingHelper())
      if (!isCurrent()) return
      renameSync(candidate, configPath)
      useControllerConfig(configPath, profileId, configSize, exitRoute)
      if (helperReady) {
        await spawnCoreElevated(configPath)
      } else {
        if (effectiveMode === 'tun' && ['linux', 'darwin'].includes(platform())) throw new Error('TUN service became unavailable. Reconnect to repair it.')
        await spawnCoreDirect(configPath)
      }
      if (!isCurrent()) return
      await mihomoApi.applySelections(getSelections(profileId))
      await syncEntrySelectors(mihomoApi, exit?.selectors)
      if (!isCurrent()) return

      if (settings.networkOverrideEnabled && effectiveMode === 'proxy' && settings.systemProxy) {
        await setManagedSystemProxy(settings.mixedPort)
      }
      if (!isCurrent()) return
      mode = effectiveMode
      connectedAt = Date.now()
      crashCount = 0
      log(`connected mode=${effectiveMode} profile=${profileId}`)
    } catch (e) {
      if (!isCurrent()) return
      lastError = String(e)
      log(`connect failed: ${e}`, 'error')
      await cleanupCore(true)
      throw e
    }

    if (isCurrent()) {
      const status = await getStatus()
      if (isCurrent()) broadcast(status)
    }
  } finally { rmSync(candidate, { force: true }) }
}

const lifecycle = new LatestWinsCoordinator<LifecycleTarget>(reconcileLifecycle)

/** Startup must not supersede an explicit connect/disconnect/profile request. */
export function hasLifecycleRequest(): boolean {
  return lifecycle.desiredTarget !== null
}

async function requestLifecycle(target: LifecycleTarget): Promise<CoreStatus> {
  await lifecycle.request(target)
  return getStatus()
}

export async function connect(
  requested?: ConnectionMode,
  reason: ConfigApplyReason = 'cold-start',
  profileId: string | null = getActiveProfileId(),
): Promise<CoreStatus> {
  if (helperMaintenance) throw new Error('TUN service maintenance is in progress.')
  const settings = getSettings()
  return requestLifecycle({
    running: true,
    mode: requested ?? settings.connectionMode,
    profileId,
    reason,
  })
}

export async function disconnect(): Promise<CoreStatus> {
  const desired = lifecycle.desiredTarget
  return requestLifecycle({
    running: false,
    mode: desired?.mode ?? getSettings().connectionMode,
    profileId: desired?.profileId ?? getActiveProfileId(),
    reason: 'cold-start',
    clearProxy: true,
  })
}

export async function switchProfile(profileId: string): Promise<CoreStatus> {
  const desired = lifecycle.desiredTarget
  const running = desired?.running ?? (await getStatus()).running
  return requestLifecycle({
    running,
    mode: desired?.mode ?? getSettings().connectionMode,
    profileId,
    reason: 'profile-switch',
    rebuildWhenStopped: !running,
  })
}

export async function setTunEnabled(enabled: boolean): Promise<TunStatus> {
  return setConnectionMode(enabled ? 'tun' : 'proxy')
}

export async function setConnectionMode(next: ConnectionMode): Promise<TunStatus> {
  setSettings({ connectionMode: next })
  if (!getSettings().networkOverrideEnabled) return getTunStatus()
  const desired = lifecycle.desiredTarget
  const running = desired?.running ?? (await getStatus()).running
  if (running) {
    try {
      await connect(next, 'cold-start', desired?.profileId ?? getActiveProfileId())
    } catch (e) {
      lastError = String(e)
    }
  }
  return getTunStatus()
}

export async function syncManagedSystemProxy(running: boolean): Promise<void> {
  const settings = getSettings()
  if (running && settings.networkOverrideEnabled && settings.systemProxy && mode === 'proxy') {
    await setManagedSystemProxy(settings.mixedPort)
  } else {
    await clearManagedSystemProxy()
  }
}

export async function ensureHelperAndStatus(): Promise<TunStatus> {
  const ok = await ensureHelper()
  if (!ok && platform() === 'darwin') {
    lastError = macHelperError()
    throw new Error(lastError)
  }
  if (!ok && platform() === 'linux') {
    lastError = linuxHelperError() || 'Linux TUN helper setup failed'
    throw new Error(lastError)
  }
  if (ok) lastError = undefined
  return getTunStatus()
}

export async function manageMacHelper(remove: boolean): Promise<TunStatus> {
  if (platform() !== 'darwin') throw new Error('This action is only available on macOS')
  if (helperMaintenance) throw new Error('TUN service maintenance is in progress.')
  helperMaintenance = true
  try {
    await disconnect()
    const ok = remove ? await removeMacHelper() : await ensureMacHelper(true)
    lastError = ok ? undefined : macHelperError()
    if (!ok) throw new Error(lastError)
    return getTunStatus()
  } finally { helperMaintenance = false }
}

/** Explicit user action: Proxy uses the saved Desktop network values. */
export async function connectThroughProxy(): Promise<CoreStatus> {
  if (helperMaintenance) throw new Error('TUN service maintenance is in progress.')
  setSettings({ networkOverrideEnabled: true, connectionMode: 'proxy' })
  return connect('proxy')
}

export async function resumeMacTun(): Promise<void> {
  const target = lifecycle.desiredTarget
  if (platform() !== 'darwin' || helperMaintenance || !target?.running || lastError ||
      configuredMode(target.profileId, target.mode) !== 'tun') return
  log('macOS resumed; reconnecting TUN to refresh interfaces and DNS')
  await lifecycle.request({ ...target, reason: 'cold-start', preparedConfigPath: undefined })
}

/** B6 — replace core binary via helper when installed in Program Files. */
export async function updateCoreBinary(pendingPath: string): Promise<boolean> {
  const target = coreBinaryPath()
  if (await pingHelper()) {
    const ok = await replaceCoreViaHelper(pendingPath, target)
    if (ok) {
      log(`core updated via helper → ${target}`)
      return true
    }
  }
  try {
    copyFileSync(pendingPath, target)
    log(`core updated directly → ${target}`)
    return true
  } catch (e) {
    log(`core update failed: ${e}`, 'error')
    return false
  }
}

export function coreBinarySha256(): string | null {
  if (!corePresent()) return null
  return sha256File(coreBinaryPath())
}

// re-export for index
export { corePresent }

/** All soft reloads share lifecycle serialization; controller changes restart. */
export async function reloadActiveConfig(configPath: string, profileId: string): Promise<void> {
  if (getActiveProfileId() !== profileId) return
  const desired = lifecycle.desiredTarget
  const running = desired?.running ?? (await getStatus()).running
  if (!running || lifecycle.desiredTarget?.running === false || getActiveProfileId() !== profileId) return
  const network = readEffectiveNetworkConfig(configPath)
  await lifecycle.request({
    running: true,
    mode: network.mode,
    profileId,
    reason: 'live-reload',
    preparedConfigPath: configPath,
  })
}

// Break profiles ↔ core-manager cycle.
setReloadActiveCoreHook(reloadActiveConfig)
