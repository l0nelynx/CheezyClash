import { ipcMain } from 'electron'
import { readFileSync, rmSync, mkdirSync } from 'node:fs'
import yaml from 'js-yaml'
import { appliedExit, checkAppliedExit, reloadActiveConfig } from './core-manager'
import { activeConfigPath, getActiveProfileId, listProfiles, rebuildConfig } from './profiles'
import { bindingFor, exitSettings, publicExit, removeExit, saveExit, secureExitStorage, serializeExit } from './exit-store'
import { exitContext } from './exit-config'
import { prepareExitSnapshot } from './exit-runtime'
import { coreHome } from './paths'
import { invalidatePublicIp } from './public-ip'
import type { ExitBinding, ExitDraft, ExitState } from '../shared/exit-proxy'

function activePath(profileId: string) {
  const path = activeConfigPath()
  if (!path || getActiveProfileId() !== profileId) throw Error('The active profile changed.')
  return path
}
function state(profileId: string): ExitState {
  const context = exitContext(yaml.load(readFileSync(activePath(profileId), 'utf8')) as Record<string, unknown>)
  const settings = exitSettings()
  const profiles = listProfiles()
  return { ...context, binding: bindingFor(profileId), applied: appliedExit(profileId), catalog: settings.catalog.map(publicExit),
    secureStorage: secureExitStorage(), usedBy: Object.fromEntries(settings.catalog.map(exit =>
      [exit.id, profiles.filter(p => settings.bindings[p.id]?.exitId === exit.id).map(p => p.name)])) }
}
export function registerExitIpc() {
  ipcMain.handle('exit:get', (_event, profileId: string) => state(profileId))
  ipcMain.handle('exit:save', (_event, profileId: string, binding: ExitBinding, draft?: ExitDraft) => serializeExit(async () => {
    activePath(profileId)
    const wasEnabled = bindingFor(profileId).enabled
    await saveExit(profileId, binding, draft, async () => {
      if (!wasEnabled && !binding.enabled) return
      const path = rebuildConfig(profileId)
      // Offline saves receive the same final-core validation as a running reload.
      mkdirSync(coreHome(), { recursive: true })
      const prepared = await prepareExitSnapshot(profileId, readFileSync(path, 'utf8'))
      if (prepared) rmSync(prepared.path, { force: true })
      activePath(profileId)
      await reloadActiveConfig(path, profileId)
      activePath(profileId)
    })
    invalidatePublicIp()
    return state(profileId)
  }))
  ipcMain.handle('exit:delete', (_event, profileId: string, id: string) => serializeExit(async () => {
    activePath(profileId)
    removeExit(id)
    return state(profileId)
  }))
  ipcMain.handle('exit:check', (_event, profileId: string) => { activePath(profileId); return checkAppliedExit(profileId) })
}
