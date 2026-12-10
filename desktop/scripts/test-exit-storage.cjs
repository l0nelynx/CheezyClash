const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, rmSync, mkdirSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, dirname, resolve } = require('node:path')
const { randomUUID } = require('node:crypto')
const { spawnSync } = require('node:child_process')

if (!process.versions.electron) {
  const root = mkdtempSync(join(tmpdir(), 'cheezy-exit-store-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const run = spawnSync(require('electron'), [__filename,root], {env, stdio:'inherit',windowsHide:true,timeout:60000})
    if (run.error) throw run.error
    process.exitCode = run.status ?? 1
  } finally {
    assert.equal(dirname(resolve(root)),resolve(tmpdir()))
    rmSync(root,{recursive:true,force:true})
  }
} else {
  const { app } = require('electron')
  const root = process.argv[2]
  app.setPath('userData',root)
  app.whenReady().then(async () => {
    const ts = require('typescript')
    require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(readFileSync(filename,'utf8'), {
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true},
    }).outputText,filename)
    const paths = require('../src/main/paths.ts')
    if (process.env.MIHOMO_BIN) paths.coreBinaryPath = () => process.env.MIHOMO_BIN
    assert.ok(existsSync(paths.coreBinaryPath()), 'Fetch the Desktop core or set MIHOMO_BIN.')
    const { store } = require('../src/main/store.ts')
    const { saveExit, configuredExit, publicExit, exitSettings, removeExit, secureExitStorage } = require('../src/main/exit-store.ts')
    const { prepareExitSnapshot } = require('../src/main/exit-runtime.ts')
    const id = randomUUID()
    const password = randomUUID()
    const draft = { id:'', name:'fixture',server:'::1',port:1080,type:'socks5',username:'test',password,udp:false }
    const binding = { enabled:true,groups:['Work'],exitId:'' }
    store.set('profiles',[{id,name:'First'},{id:'other',name:'Second'}])
    let snapshot
    const base = JSON.stringify({proxies:[{name:'Entry',type:'socks5',server:'127.0.0.1',port:12345}],
      'proxy-groups':[{name:'Work',type:'select',proxies:['Entry']}],rules:['MATCH,Work']})
    mkdirSync(paths.coreHome(),{recursive:true})
    await saveExit(id,binding,draft,async()=>{
      snapshot=await prepareExitSnapshot(id,base)
      assert.ok(readFileSync(snapshot.path,'utf8').includes(password))
      assert.ok(!readFileSync(store.path,'utf8').includes(password))
      if (process.platform === 'win32') {
        const acl=spawnSync('icacls.exe',[snapshot.path],{encoding:'utf8',windowsHide:true})
        assert.equal(acl.status,0)
        assert.ok(!acl.stdout.includes('(I)'), 'working file must have no inherited ACEs')
      }
    })
    rmSync(snapshot.path)
    const saved=exitSettings().catalog[0]
    assert.equal(publicExit(saved).hasPassword,true)
    assert.equal(publicExit(saved).encrypted,undefined)
    assert.equal(configuredExit(id).password,password)
    assert.equal(configuredExit('other'),null)
    assert.equal(Boolean(saved.encrypted),secureExitStorage())
    await saveExit(id,{...binding,exitId:saved.id},{...draft,id:saved.id,name:'Updated',password:''},async()=>{})
    assert.equal(configuredExit(id).password,password)
    await assert.rejects(saveExit(id,{...binding,exitId:saved.id},{...draft,id:saved.id,name:'Bad'},async()=>{throw Error('Rejected')}))
    assert.equal(exitSettings().catalog[0].name,'Updated')
    assert.ok(!readFileSync(store.path,'utf8').includes(password))
    assert.throws(()=>removeExit(saved.id),/First/)
    await saveExit(id,{enabled:false,groups:[],exitId:''},undefined,async()=>{})
    removeExit(saved.id)
    assert.equal(exitSettings().catalog.length,0)
    // Load the store module like a fresh Electron process without a keyring.
    function sessionOnly() {
      const Module=require('node:module')
      const original=Module._load
      const filename=require.resolve('../src/main/exit-store.ts')
      delete require.cache[filename]
      Module._load=function(spec,parent,...args) {
        if (spec==='electron' && parent?.filename===filename) return {safeStorage:{isEncryptionAvailable:()=>false}}
        return original.call(this,spec,parent,...args)
      }
      try { return require(filename) } finally { Module._load=original }
    }
    const volatile=sessionOnly()
    await volatile.saveExit(id,binding,draft,async()=>{})
    assert.equal(volatile.configuredExit(id).password,password)
    assert.ok(!volatile.exitSettings().catalog[0].encrypted)
    assert.ok(!readFileSync(store.path,'utf8').includes(password))
    assert.throws(()=>sessionOnly().configuredExit(id),/Re-enter/)
    console.log('Isolated Electron storage, working snapshot validation, password retention, rollback and deletion passed.')
  }).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)})
}
