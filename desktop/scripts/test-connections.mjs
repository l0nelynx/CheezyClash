import assert from 'node:assert/strict'
import { connectionRates, connectionDuration, connectionRoute, matchesConnection } from '../src/renderer/src/lib/connections.ts'
import fixture from './connections-fixture.cjs'
import { ExitConnectionRoutes } from '../src/main/exit-connections.ts'

const previous = fixture.snapshot()
const current = structuredClone(previous)
current.sampledAt += 2500
current.connections[0].download += 5000
current.connections[0].upload += 1000
let rows = connectionRates(current, previous)
assert.equal(rows[0].downRate, 2000)
assert.equal(rows[0].upRate, 400)
assert.equal(connectionRates(current, null)[0].downRate, null, 'first sample cannot report speed')
assert.equal(connectionRates(previous, previous)[0].downRate, null, 'zero sampling interval')
current.connections[0].download = 0
assert.equal(connectionRates(current, previous)[0].downRate, null, 'reset counters must not produce a negative speed')
current.connections[0].start = new Date().toISOString()
assert.equal(connectionRates(current, previous)[0].upRate, null, 'a reused ID with a different start is a new connection')
assert.equal(connectionRates({connections:[],sampledAt:current.sampledAt}, previous).length, 0, 'closed connections disappear')
assert.deepEqual(connectionRoute(previous.connections[0]), ['Streaming', 'Auto', 'NL · Amsterdam'])
assert.deepEqual(previous.connections[0].chains, ['NL · Amsterdam', 'Auto', 'Streaming'], 'do not mutate the snapshot')
assert.equal(matchesConnection(previous.connections[0], 'CHROME.EXE'), true)
assert.equal(matchesConnection(previous.connections[0], 'youtube.com'), true)
assert.equal(matchesConnection(previous.connections[0], 'streaming'), true)
assert.equal(matchesConnection(previous.connections[0], 'not-present'), false)
assert.equal(connectionDuration('2026-01-01T00:00:00Z', Date.parse('2026-01-01T01:02:03Z')), '1:02:03')
assert.equal(connectionDuration('2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:01:09Z')), '1:09')
assert.equal(connectionDuration('invalid', Date.now()), '—')
assert.equal(connectionDuration('2026-01-02T00:00:00Z', Date.parse('2026-01-01T00:00:00Z')), '0:00')
const labels = { output:'out', nodeName:'node', dialerTag:'entry', groupByTag:{category:'Работа'}, exitName:'Residential UK' }
const routes = new ExitConnectionRoutes()
const first = (name, peer) => ({ id:name, chains:[name,'entry'], start:'2026-01-01T00:00:00Z',
  metadata:{network:'tcp',type:'Inner',remoteDestination:peer} })
const site = { id:'site', chains:['node','out','category'], start:'2026-01-01T00:00:01Z', metadata:{network:'tcp',remoteDestination:'192.0.2.1'} }
const de = first('VLESS DE','192.0.2.1'), nl = first('VLESS NL','192.0.2.2')
const resolved = routes.describe([site,nl,de],labels)[0]
assert.deepEqual(connectionRoute(resolved),['Работа','VLESS DE','Residential UK'])
assert.ok(matchesConnection(resolved,'работа'))
assert.deepEqual(routes.describe([site,nl],labels)[0].displayRoute,resolved.displayRoute)
const samePeer = first('VLESS FR','192.0.2.1')
const newSite = {...site,id:'second'}
const ambiguous = routes.describe([newSite,de,samePeer],labels)[0]
assert.deepEqual(connectionRoute(ambiguous,'Входной узел не определён'),['Работа','Входной узел не определён','Residential UK'])
assert.deepEqual(routes.describe([newSite,de],labels)[0].displayRoute,ambiguous.displayRoute)
assert.equal(routes.describe([site,de],undefined)[0].displayRoute,undefined)
assert.deepEqual(routes.describe([site,{...de,start:'2026-01-01T00:00:02Z'}],labels)[0].displayRoute,['Работа',null,'Residential UK'])
assert.deepEqual(routes.describe([{...site,chains:['DIRECT']}],labels)[0].chains,['DIRECT'])
console.log('Connections: sample timing, resets, new/closed trackers, route order, search and duration passed')
