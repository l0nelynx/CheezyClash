/** Local integration test. Set MIHOMO_BIN to the Desktop sidecar. Requires OpenSSL
 * or PowerShell 7 (Windows). Only ephemeral loopback ports and temp homes are used. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tlsApi from 'node:tls'
import net from 'node:net'
import dgram from 'node:dgram'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import yaml from 'js-yaml'
import { applyExit, syncEntrySelectors } from '../src/main/exit-config.ts'
import { checkExitTunnel } from '../src/main/exit-probe.ts'
import { ExitConnectionRoutes } from '../src/main/exit-connections.ts'
import { connectionRoute, matchesConnection } from '../src/renderer/src/lib/connections.ts'

const testTun = process.argv.includes('--tun')
const bin = resolve(process.env.MIHOMO_BIN || ('resources/core/mihomo' + (process.platform === 'win32' ? '.exe' : '')))
const root = mkdtempSync(join(tmpdir(), 'cheezy-exit-test-'))
const children = [], servers = []
const host = '127.0.0.1', uuid = randomUUID(), password = randomUUID()
const users = [{ username: 'test', password }]
async function listen(server, ip = host, port = 0) {
  server.listen(port, ip)
  await once(server, 'listening')
  servers.push(server)
  return server.address().port
}
async function port() {
  const s = net.createServer()
  s.listen(0, host); await once(s, 'listening')
  const number = s.address().port
  await new Promise(resolve => s.close(resolve))
  return number
}
function testCertificate() {
  if (process.platform === 'win32') {
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
      $rsa=[Security.Cryptography.RSA]::Create(2048)
      $req=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$rsa,'SHA256',[Security.Cryptography.RSASignaturePadding]::Pkcs1)
      $san=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
      $san.AddDnsName('localhost')
      $san.AddDnsName('api.ipify.org')
      $req.CertificateExtensions.Add($san.Build())
      $cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-1),[DateTimeOffset]::UtcNow.AddDays(1))
      [IO.File]::WriteAllText('cert.pem',$cert.ExportCertificatePem())
      [IO.File]::WriteAllText('key.pem',$rsa.ExportPkcs8PrivateKeyPem())
    `], { cwd: root, windowsHide: true })
  } else {
    writeFileSync(join(root,'openssl.cnf'),'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,DNS:api.ipify.org\n')
    execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
      '-config','openssl.cnf','-keyout','key.pem','-out','cert.pem'], {cwd:root, stdio:'ignore'})
  }
  return { certificate: readFileSync(join(root,'cert.pem'),'utf8'), 'private-key': readFileSync(join(root,'key.pem'),'utf8') }
}
async function start(name, doc) {
  const dir = join(root, name)
  mkdirSync(dir)
  const controller = await port()
  const base = { 'external-controller': host + ':' + controller, secret: password, 'log-level': 'info', ipv6:false,
    profile: { 'store-selected': false }, ...doc }
  const path = join(dir,'config.yaml')
  writeFileSync(path, yaml.dump(base))
  const child = spawn(bin, ['-d',dir,'-f',path], {windowsHide:true})
  const done = once(child, 'close')
  children.push({child,done})
  let log = ''
  for (const stream of [child.stdout,child.stderr]) stream.on('data', data => { log = (log + data).slice(-20000) })
  const api = async (path, method='GET', body) => {
    const response = await fetch('http://' + host + ':' + controller + path, { method,
      signal: AbortSignal.timeout(3000), headers: { Authorization:'Bearer ' + password, 'Content-Type':'application/json' },
      body: body && JSON.stringify(body) })
    if (!response.ok) throw Error(await response.text())
    return response
  }
  for (let i=0;i<80;i++) {
    try { await api('/version'); return { api, base, logs: () => log } } catch {}
    if (child.exitCode !== null) break
    await sleep(60)
  }
  throw Error(name + ' failed: ' + log)
}
async function through(port, name, target) {
  return new Promise((resolve,reject) => {
    const dest = name + ':' + target
    http.get({host,port,path:'http://' + dest + '/',headers:{Host:dest},agent:false,signal:AbortSignal.timeout(4000)}, res => {
      let body=''
      res.on('data', data=>body+=data).on('error',reject).on('end',()=>resolve(body))
    }).on('error',reject)
  })
}
async function udpCheck(port) {
  const socket = dgram.createSocket('udp4')
  try {
    socket.bind(0,host); await once(socket,'listening')
    const message = once(socket,'message',{signal:AbortSignal.timeout(1500)})
    socket.send('route-test',port,host)
    return (await message)[0].toString()
  } finally { socket.close() }
}
try {
  const tls = testCertificate()
  const realityHost = await listen(https.createServer({cert:tls.certificate,key:tls['private-key'],ALPNProtocols:['h2','http/1.1']}, (_q,r)=>r.end()))
  const keys=generateKeyPairSync('x25519').privateKey.export({format:'jwk'})
  const adapters=[], listeners=[]
  async function add(name,type,inbound,outbound,listenerType=type) {
    const p=await port()
    listeners.push({name,type:listenerType,listen:host,port:p,...inbound})
    adapters.push({name,type,server:host,port:p,udp:true,...outbound})
  }
  const vlessIn={users:[{uuid}], 'allow-insecure':true}
  await add('VLESS TCP','vless',vlessIn,{uuid})
  await add('VLESS WS','vless',{...vlessIn,'ws-path':'/ws'},{uuid,network:'ws','ws-opts':{path:'/ws'}})
  await add('VLESS gRPC','vless',{...vlessIn,...tls,'grpc-service-name':'rpc'},
    {uuid,network:'grpc',tls:true,'skip-cert-verify':true,'grpc-opts':{'grpc-service-name':'rpc'}})
  await add('VLESS REALITY','vless',{users:[{uuid}],'reality-config':{dest:host+':'+realityHost,
    'private-key':keys.d,'short-id':['aabbccdd'],'server-names':['localhost']}},
    {uuid,tls:true,servername:'localhost','client-fingerprint':'chrome','reality-opts':{'public-key':keys.x,'short-id':'aabbccdd'}})
  await add('VMess','vmess',{users:[{uuid}]},{uuid,alterId:0,cipher:'auto'})
  await add('Trojan','trojan',{...tls,users},{password,'skip-cert-verify':true})
  await add('Shadowsocks','ss',{password,cipher:'aes-128-gcm',udp:true},{password,cipher:'aes-128-gcm'},'shadowsocks')
  await add('Hysteria2','hysteria2',{...tls,users:{test:password}},{password,'skip-cert-verify':true})
  await add('TUIC','tuic',{...tls,users:{[uuid]:password},alpn:['h3']},{uuid,password,sni:'localhost',alpn:['h3'],'skip-cert-verify':true})
  const tcpOnlyPort = await port()
  listeners.push({name:'tcp-only',type:'http',listen:host,port:tcpOnlyPort})
  let observedRequests = 0
  const origin=await listen(http.createServer((req,res)=>{ observedRequests++; res.end(req.socket.remoteAddress) }))
  // Each test egress has a distinct source IP. The observer sees the peer
  // socket address; it does not trust a forwarded header.
  async function gateway(ip,p=0,destination=origin) {
    return listen(net.createServer(socket=>{
      const dest=net.connect({host,port:destination,localAddress:ip})
      socket.on('error',()=>dest.destroy());dest.on('error',()=>socket.destroy())
      socket.pipe(dest).pipe(socket)
    }),ip,p)
  }
  const firstIp='127.0.0.2',exitIp='127.0.0.3'
  const gatewayPort=await gateway(firstIp)
  await gateway(exitIp,gatewayPort)
  const ipService = await listen(https.createServer({cert:tls.certificate,key:tls['private-key']}, (req,res) => {
    assert.equal(req.headers.host,'api.ipify.org')
    res.end(req.socket.remoteAddress)
  }))
  const probeServicePort=await gateway(exitIp,0,ipService)
  tlsApi.setDefaultCACertificates([...tlsApi.getCACertificates(),tls.certificate])
  const residential=await port()
  const upstream=await start('upstream',{listeners,hosts:{'exit.test':host,'work.test':firstIp,'other.test':firstIp},rules:['MATCH,DIRECT']})
  const resident = await start('residential',{'mixed-port':residential,authentication:['test:'+password],
    'skip-auth-prefixes':[],hosts:{'work.test':exitIp,'other.test':exitIp,'api.ipify.org':exitIp},rules:['MATCH,DIRECT']})
  let exitDials = 0
  const exitPort = await listen(net.createServer(socket => {
    exitDials++
    const remote = net.connect(residential,host)
    socket.on('error',()=>remote.destroy()); remote.on('error',()=>socket.destroy())
    socket.pipe(remote).pipe(socket)
  }))
  const mixed=await port(), probe=await port(), udpIn=await port()
  const echo=dgram.createSocket('udp4')
  echo.bind(0,host); await once(echo,'listening')
  servers.push(echo)
  echo.on('message',(msg,peer)=>echo.send(msg,peer.port,peer.address))
  const echoPort=echo.address().port
  const binding={enabled:true,exitId:'fixture',groups:['Work']}
  let route
  function build(name,type,options={},configure=()=>{}) {
    const doc={'mixed-port':mixed, proxies:adapters,
      'proxy-groups':[{name:'Home',type:'select',proxies:[...adapters.map(p=>p.name),'DIRECT'],'default-selected':name},
        {name:'Work',type:'select','include-all':true}],
      hosts:{},
      rules:['DOMAIN,work.test,Work','DST-PORT,'+echoPort+',Work','DST-PORT,'+origin+',Work','MATCH,Home'],
      tunnels:['udp,'+host+':'+udpIn+','+host+':'+echoPort]}
    configure(doc)
    route = applyExit(doc,binding,{name:'Residential',type,server:'exit.test',port:exitPort,username:'test',udp:false,...options},
      options.password ?? password,probe)
    // Keep the emitted tunnel and outbound, moving only the HTTPS service
    // port so the fixture can run unprivileged alongside other software.
    doc.tunnels=doc.tunnels.map(t=>t.replace('api.ipify.org:443','api.ipify.org:'+probeServicePort))
    return doc
  }
  const client=await start('client',build(adapters[0].name,'socks5'))
  const selectorApi = {
    getProxies: async () => (await (await client.api('/proxies')).json()).proxies,
    selectProxy: (group,name) => client.api('/proxies/'+encodeURIComponent(group),'PUT',{name}),
  }
  async function reload(doc) {
    await client.api('/configs?force=true','PUT',{payload:yaml.dump({...client.base,...doc})})
    await syncEntrySelectors(selectorApi, route.selectors)
    await client.api('/connections','DELETE')
  }
  // Hold a real request open so the controller has both outer and dialer
  // trackers. Check the same route formatter and search used by Connections.
  async function checkDisplayedRoute(site, expected, whileOpen) {
    const socket = net.connect(mixed, host)
    const authority = site + ':' + gatewayPort
    try {
      await once(socket, 'connect', {signal: AbortSignal.timeout(3000)})
      socket.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n')
      await once(socket, 'data', {signal: AbortSignal.timeout(3000)})
      socket.write('GET / HTTP/1.1\r\nHost: ' + site + '\r\n')
      const routes = new ExitConnectionRoutes()
      for (let i = 0; i < 30; i++) {
        const { connections } = await (await client.api('/connections')).json()
        const rows = routes.describe(connections ?? [], route.connectionLabels)
        const row = rows.find(c => c.metadata.host === site)
        if (row) {
          assert.deepEqual(connectionRoute(row), expected)
          for (const name of expected) assert.ok(matchesConnection(row, name))
          if (whileOpen) {
            await whileOpen()
            const refreshed = await (await client.api('/connections')).json()
            const same = routes.describe(refreshed.connections, route.connectionLabels).find(c => c.id === row.id)
            assert.deepEqual(same?.displayRoute, expected)
          }
          return
        }
        await sleep(50)
      }
      assert.fail('Missing live connection for ' + site)
    } finally { socket.destroy() }
  }
  binding.groups = ['Work', 'Home']
  await reload(build('VLESS TCP','socks5'))
  await checkDisplayedRoute('work.test', ['Work','VLESS TCP','Residential'], async () => {
    await selectorApi.selectProxy('Home', 'VLESS WS')
    await syncEntrySelectors(selectorApi, route.selectors)
  })
  await checkDisplayedRoute('other.test', ['Home','VLESS WS','Residential'])
  binding.groups = ['Work']
  await reload(build('VLESS WS','http'))
  await checkDisplayedRoute('work.test', ['Work','VLESS WS','Residential'])
  await checkDisplayedRoute('other.test', ['Home','VLESS WS'])
  console.log('Live connection labels passed for two rule groups, both exit protocols and ordinary traffic.')
  for (const adapter of adapters) {
    for (const type of ['socks5','http']) {
      await reload(build(adapter.name,type))
      const [work, other]=await Promise.all([through(mixed,'work.test',gatewayPort),through(mixed,'other.test',gatewayPort)])
      assert.equal(work,exitIp,adapter.name+' '+type+' selected route\n'+client.logs().slice(-1100)+'\n'+upstream.logs().slice(-700))
      assert.equal(other,firstIp,adapter.name+' unselected route')
      await checkDisplayedRoute('work.test', ['Work',adapter.name,'Residential'])
      console.log(adapter.name+' → '+type+' passed')
    }
  }
  for (const type of ['url-test','fallback']) {
    await reload(build('Automatic','socks5',{},doc=>{
      doc['proxy-groups'][0].proxies=['Automatic','DIRECT']
      doc['proxy-groups'].push({type,name:'Automatic',proxies:['VLESS TCP','VLESS WS'],
        url:'http://other.test:'+gatewayPort+'/',interval:600})
      doc['rule-providers']={work:{type:'inline',behavior:'classical',payload:['DOMAIN,work.test']}}
      doc['sub-rules']={web:['RULE-SET,work,Work','DOMAIN-REGEX,^work[.]test$,Work']}
      doc.rules=['SUB-RULE,(NETWORK,tcp),web','MATCH,Home']
    }))
    assert.equal(await through(mixed,'work.test',gatewayPort),exitIp)
    assert.equal(await through(mixed,'other.test',gatewayPort),firstIp)
  }
  for (const empty of [false,true]) {
    await reload(build('Provider node','socks5',{server:host},doc=>{
      doc['proxy-providers']={source:{type:'inline',payload:[{...adapters[0],name:'Provider node'}]}}
      doc['proxy-groups'][0]={name:'Home',type:'select',use:['source'],...(empty?{filter:'^absent$'}:{})}
    }))
    const before=exitDials
    const body=await through(mixed,'work.test',gatewayPort).catch(()=>'')
    if (empty) assert.equal(exitDials,before)
    else assert.equal(body,exitIp)
  }
  await reload(build('VLESS TCP','socks5',{server:host,udp:true}))
  assert.equal((await checkExitTunnel(probe)).ip,exitIp)
  await selectorApi.selectProxy('Home','VLESS WS')
  await syncEntrySelectors(selectorApi, route.selectors)
  assert.equal(await through(mixed,'work.test',gatewayPort),exitIp)
  assert.equal((await selectorApi.getProxies())[route.entry].now,'VLESS WS')
  assert.equal(await udpCheck(udpIn),'route-test')
  const udpSnapshot = await (await client.api('/connections')).json()
  const udpRow = new ExitConnectionRoutes().describe(udpSnapshot.connections, route.connectionLabels)
    .find(c => c.metadata.network === 'udp' && Number(c.metadata.destinationPort) === echoPort && c.metadata.type !== 'Inner')
  assert.deepEqual(udpRow?.displayRoute, ['Work','VLESS WS','Residential'])
  assert.ok(resident.logs().split('\n').some(line => line.includes('[UDP]') && line.includes(':'+echoPort)))
  for (const opts of [{type:'http'},{type:'socks5',udp:false}]) {
    await reload(build('VLESS TCP',opts.type,opts))
    await assert.rejects(udpCheck(udpIn))
  }
  await reload(build('TCP only','socks5',{server:host,udp:true}, doc=>{
    doc.proxies=[...doc.proxies,{name:'TCP only',type:'http',server:host,port:tcpOnlyPort}]
    doc['proxy-groups'][0].proxies=['TCP only']
  }))
  await assert.rejects(udpCheck(udpIn))
  // Give DIRECT its own endpoint so retries from earlier UDP associations
  // cannot be counted as connection attempts made by this configuration.
  let directAttempts = 0
  const directExitPort = await listen(net.createServer(socket => {
    directAttempts++
    socket.destroy()
  }))
  for (const [entry,opts] of [['DIRECT',{server:host,port:directExitPort}],['VLESS TCP',{password:'incorrect'}],['VLESS TCP',{port:await port()}]]) {
    await reload(build(entry,'socks5',opts))
    const before = observedRequests
    if (entry === 'DIRECT') {
      const groups = await selectorApi.getProxies()
      assert.equal(groups.Home.now,'DIRECT')
      assert.equal(groups[route.entry].now,'REJECT')
    }
    // Both DIRECT and the subscription can reach this numeric target. A broken
    // guard would deliver a real request even if the proxy response were lost.
    await through(mixed,host,origin).catch(()=>'')
    assert.equal(observedRequests,before)
    if (entry === 'DIRECT') assert.equal(directAttempts,0)
  }
  console.log('SOCKS UDP, TCP-only rejection, DIRECT entry, authentication and unreachable exit passed.')
  if (testTun) {
    // Capture one documentation-only host route. The OS socket below does not
    // use an HTTP/SOCKS listener. The HTTP sniffer supplies the original domain.
    const tunnelHost = '198.51.100.9'
    await reload(build('VLESS TCP','socks5',{}, doc => {
      doc.tun = {enable:true,stack:'gvisor','auto-route':true,'auto-detect-interface':true,
        'strict-route':false,'route-address':[tunnelHost+'/32'],'dns-hijack':[]}
      doc.sniffer = {enable:true,'parse-pure-ip':true,sniff:{HTTP:{ports:[gatewayPort],'override-destination':true}}}
    }))
    const fetchThroughTun = name => new Promise((resolve,reject) => {
      http.get({host:tunnelHost,port:gatewayPort,headers:{Host:name+':'+gatewayPort},agent:false,signal:AbortSignal.timeout(3000)},res=>{
        let body=''
        res.on('data',data=>body+=data).on('error',reject).on('end',()=>resolve(body))
      }).on('error',reject)
    })
    let result
    for (let i=0;i<5;i++) {
      try { result=await fetchThroughTun('work.test'); if (result===exitIp) break } catch {}
      await sleep(250)
    }
    assert.equal(result,exitIp,'native TUN selected route')
    assert.equal(await fetchThroughTun('other.test'),firstIp,'native TUN unselected route')
    console.log('Native TUN selected and unselected routes passed.')
  }
} finally {
  for (const {child} of children) child.kill()
  await Promise.allSettled(children.map(c=>c.done))
  for (const server of servers) server.close()
  assert.equal(dirname(resolve(root)),resolve(tmpdir()))
  rmSync(root,{recursive:true,force:true})
}
