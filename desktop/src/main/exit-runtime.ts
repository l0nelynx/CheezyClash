import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { applyExit } from './exit-config'
import { configuredExit } from './exit-store'
import { coreHome } from './paths'
import { testCoreConfig } from './profiles'

function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(Error('Local port unavailable.')))
    })
  })
}

let userSid: string | undefined
function protectEmptyFile(path: string) {
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' })
  if (process.platform !== 'win32') return
  const options = { encoding: 'utf8' as const, windowsHide: true }
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  userSid ??= execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options).match(/S-1-[\d-]+/i)?.[0]
  if (!userSid) throw Error('Cannot protect the working configuration.')
  execFileSync(join(system, 'icacls.exe'), [path, '/inheritance:r', '/grant:r', '*' + userSid + ':F', '*S-1-5-18:F', '*S-1-5-32-544:F'], options)
}

export async function prepareExitSnapshot(profileId: string, payload: string) {
  const configured = configuredExit(profileId)
  if (!configured) return null
  const path = join(coreHome(), 'exit-' + randomUUID() + '.yaml')
  const doc = yaml.load(payload) as Record<string, unknown>
  const route = applyExit(doc, configured.binding, configured.exit, configured.password, await availablePort())
  try {
    protectEmptyFile(path)
    writeFileSync(path, yaml.dump(doc, { noRefs: true, lineWidth: -1 }))
    if (!(await testCoreConfig(path)).ok) throw Error('The core rejected the exit proxy configuration.')
    return { path, ...route, name: configured.exit.name }
  } catch (error) {
    rmSync(path, { force: true })
    throw error
  }
}
