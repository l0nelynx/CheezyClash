import assert from 'node:assert/strict'
import { applyExit, exitContext, guardChoice } from '../src/main/exit-config.ts'
import { parseExitUrl } from '../src/shared/exit-proxy.ts'

const exit = parseExitUrl('socks5://u%40test:p%3Ass@[::1]:1081')
assert.deepEqual([exit.username, exit.password, exit.server, exit.port], ['u@test', 'p:ss', '::1', 1081])
assert.throws(() => parseExitUrl('file:///etc/hosts'))
const profile = {
  proxies: [{ type: 'vless', name: 'VLESS' }],
  'proxy-groups': [
    { type: 'select', name: 'Home', proxies: ['Auto', 'DIRECT'] },
    { type: 'url-test', name: 'Auto', proxies: ['VLESS'] },
    { type: 'select', name: 'Work', 'include-all': true },
  ],
  'proxy-providers': { source: { type: 'inline', payload: [] } },
  rules: ['RULE-SET,work,Work', 'SUB-RULE,(NETWORK,tcp),Work', 'MATCH,Home'],
  'sub-rules': { Work: ['DOMAIN-REGEX,^work{1,2},Work', 'IP-CIDR,1.2.3.4/32,Work,no-resolve', 'MATCH,DIRECT'] },
}
const binding = { enabled: true, groups: ['Work'], exitId: 'test' }
assert.deepEqual(exitContext(profile), { primary: 'Home', groups: ['Home','Work'] })
assert.deepEqual(exitContext({ ...profile, rules: ['MATCH,GLOBAL'] }).groups, ['Work','GLOBAL'])
for (const chosen of ['Auto','DIRECT']) {
  const doc = structuredClone(profile)
  const route = applyExit(doc, binding, exit, 'password', 20000)
  const guard = doc['proxy-groups'].find(g => g.name === route.entry)
  assert.equal(guard.proxies[0], 'REJECT')
  assert.equal(guardChoice(route.selectors[0], chosen, guard.proxies), chosen === 'DIRECT' ? 'REJECT' : 'Auto')
  assert.deepEqual(doc['proxy-groups'][2].use, ['source'])
  assert.deepEqual(doc.rules.slice(-2), profile.rules.slice(-2))
  const [tag] = Object.keys(route.connectionLabels.groupByTag)
  assert.equal(route.connectionLabels.groupByTag[tag], 'Work')
  assert.equal(doc.rules[1], 'RULE-SET,work,' + tag)
  assert.equal(doc['sub-rules'].Work[1], 'DOMAIN-REGEX,^work{1,2},' + tag)
  assert.equal(doc['sub-rules'].Work[3], 'IP-CIDR,1.2.3.4/32,' + tag + ',no-resolve')
}
assert.throws(() => applyExit(structuredClone(profile), { ...binding, groups: ['Removed'] }, exit, '', 1234))
const mixedAuto = structuredClone(profile)
mixedAuto['proxy-groups'][1].proxies.push('DIRECT')
assert.deepEqual(applyExit(mixedAuto,binding,exit,'',1234).blockedAutomatic,['Auto'])
console.log('Exit URL, rule targets, nested groups, provider isolation and blocked first hop passed.')
