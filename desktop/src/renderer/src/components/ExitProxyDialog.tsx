import { useEffect, useState } from 'react'
import { CircleHelp } from 'lucide-react'
import { emptyBinding, parseExitUrl, type ExitBinding, type ExitDraft, type ExitState } from '../../../shared/exit-proxy'
import { useI18n } from '../lib/i18n'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from './ui/dialog'
import { Input } from './ui/input'

const blank: ExitDraft = { id: '', type: 'socks5', name: '', server: '', port: 1080, username: '', password: '', udp: false }
interface Props { profileId: string; running: boolean; entry?: string; entryType?: string; entryPath: Set<string> }

function ExitProxyLabel() {
  const { t } = useI18n()
  return <span className="inline-flex items-center gap-1.5">
    {t('Exit proxy')}{' '}
    <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none tracking-normal text-muted-foreground">{t('Beta')}</span>
  </span>
}

export function ExitProxyDialog(props: Props) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button size="sm" variant="outline"><ExitProxyLabel /></Button></DialogTrigger>
    {open && <Editor {...props} />}
  </Dialog>
}
function Editor({ profileId, running, entry, entryType, entryPath }: Props) {
  const { t } = useI18n()
  const [state, setState] = useState<ExitState>()
  const [binding, setBinding] = useState<ExitBinding>(emptyBinding)
  const [draft, setDraft] = useState<ExitDraft>()
  const [error, setError] = useState('')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  function accept(next: ExitState) {
    setState(next)
    setBinding(next.binding)
    setDraft(undefined)
    setResult('')
  }
  function message(e: unknown) {
    return String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  }
  useEffect(() => {
    let current = true
    window.cheezy.getExitState(profileId).then(next => { if (current) accept(next) })
      .catch(e => { if (current) setError(message(e)) })
    const unsubscribe = window.cheezy.onProfilesChanged(() => {
      window.cheezy.getExitState(profileId).then(next => { if (current) setState(next) })
        .catch(e => { if (current) setError(message(e)) })
    })
    return () => { current = false; unsubscribe() }
  }, [profileId])
  useEffect(() => { setResult('') }, [running, entry, binding, draft])
  const selected = state?.catalog.find(e => e.id === binding.exitId)
  const dirty = Boolean(draft) || JSON.stringify(binding) !== JSON.stringify(state?.binding)
  const missing = binding.groups.filter(g => !state?.groups.includes(g))
  const blocked = state?.applied?.blockedGroups.filter(name => entryPath.has(name)) ?? []
  const localEntry = ['direct','compatible','reject','rejectdrop','reject-drop','pass','passrule','pass-rule','dns','rematch']
    .includes((entryType || entry || '').toLowerCase())
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    setResult('')
    try { await action() }
    catch (e) {
      setError(message(e))
      await window.cheezy.getExitState(profileId).then(setState).catch(() => {})
    }
    finally { setBusy(false) }
  }
  const field = (label: string, key: 'name' | 'server' | 'username' | 'password', type = 'text') =>
    <label className="grid gap-1">{t(label)}<Input type={type} autoComplete="off" value={draft?.[key] ?? ''}
      placeholder={key === 'password' && selected?.hasPassword && draft?.id === selected.id ? t('Keep saved password') : ''}
      onChange={event => setDraft({ ...draft!, [key]: event.target.value })} /></label>
  function importUrl(value: string) {
    try { setDraft({ ...parseExitUrl(value), id: draft?.id ?? '' }); setError('') }
    catch (e) { setError(message(e)) }
  }
  return <DialogContent closeLabel={t('Close')} className="max-h-[90vh] overflow-y-auto">
    <div className="flex items-center gap-2 pr-6">
      <DialogTitle><ExitProxyLabel /></DialogTitle>
      <Button type="button" size="icon" variant="ghost" className="h-7 w-7 rounded-full"
        aria-label={t('Exit proxy help')} title={t('Exit proxy help')} aria-expanded={helpOpen}
        aria-controls="exit-proxy-help" onClick={() => setHelpOpen(open => !open)}>
        <CircleHelp aria-hidden="true" />
      </Button>
    </div>
    <DialogDescription>{t('Choose which groups in this profile use the exit proxy.')}</DialogDescription>
    <section id="exit-proxy-help" hidden={!helpOpen} aria-label={t('Exit proxy help')}
      className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm">
      <p>{t('For the groups you select, traffic goes through the server chosen on Home and then through your exit proxy. Sites see the exit proxy’s IP.')}</p>
      <ol className="list-decimal space-y-2 pl-5 text-muted-foreground">
        <li>{t('Click Add proxy and paste your provider’s URL, for example')} <code className="break-all text-xs">socks5://user:pass@proxy.example:1080</code>.</li>
        <li>{t('Choose any name. For manual setup, enter the protocol (HTTP or SOCKS5), hostname or IP, and port supplied by your provider. Fill in the username and password if required.')}</li>
        <li>{t('Enable UDP for SOCKS5 only if both the first server and the exit proxy support it.')}</li>
        <li>{t('Turn on Use exit proxy, select the groups and click Apply. Once connected, click Check exit IP to verify the route.')}</li>
      </ol>
    </section>
    {state && <fieldset disabled={busy} className="grid gap-4 text-sm">
      <label className="flex items-center gap-2"><input type="checkbox" checked={binding.enabled}
        onChange={e => setBinding({ ...binding, enabled: e.target.checked })} />{t('Use exit proxy')}</label>
      <label className="grid gap-1">{t('Saved proxies')}<select className="rounded border bg-background p-2"
        value={binding.exitId} onChange={e => { setBinding({ ...binding, exitId: e.target.value }); setDraft(undefined) }}>
        <option value="">{t('Choose a proxy')}</option>
        {state.catalog.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setDraft({ ...blank })}>{t('Add proxy')}</Button>
        {selected && <Button size="sm" variant="outline" onClick={() => setDraft({ ...selected, password: '' })}>{t('Edit')}</Button>}
        {selected && <Button size="sm" variant="ghost" onClick={() => run(async () => {
          const used = state.usedBy[selected.id] ?? []
          if (used.length) { setError(t('Unlink the exit proxy from these profiles first: {names}', { names: used.join(', ') })); return }
          accept(await window.cheezy.deleteExit(profileId, selected.id))
        })}>{t('Delete')}</Button>}
      </div>
      {draft && <div className="grid gap-3 rounded border p-3">
        <label className="grid gap-1">{t('Paste proxy URL')}<Input type="password" autoComplete="off" placeholder="socks5://…"
          onBlur={event => {
            if (event.target.value) { importUrl(event.target.value); event.target.value = '' }
          }}
          onPaste={event => {
            event.preventDefault()
            importUrl(event.clipboardData.getData('text'))
          }} /></label>
        <div className="grid grid-cols-2 gap-2">
          {field('Name', 'name')}
          <label className="grid gap-1">{t('Protocol')}<select className="rounded border bg-background p-2" value={draft.type}
            onChange={e => setDraft({ ...draft, type: e.target.value as ExitDraft['type'], udp: false })}>
            <option value="http">HTTP CONNECT</option><option value="socks5">SOCKS5</option></select></label>
          {field('Server address', 'server')}
          <label className="grid gap-1">{t('Port')}<Input type="number" min={1} max={65535} value={draft.port || ''}
            onChange={e => setDraft({ ...draft, port: Number(e.target.value) })} /></label>
          {field('Username', 'username')}{field('Password', 'password', 'password')}
        </div>
        {draft.type === 'socks5' && <label><input type="checkbox" checked={draft.udp}
          onChange={e => setDraft({ ...draft, udp: e.target.checked })} /> {t('Enable UDP (requires support on both hops)')}</label>}
        {!state.secureStorage && <p>{t('Passwords are available for this session only.')}</p>}
      </div>}
      <fieldset className="grid gap-1.5"><legend className="mb-1 font-medium">{t('Apply to groups')}</legend>
        {[...state.groups, ...missing].map(group => <label key={group} className="flex gap-2">
          <input type="checkbox" checked={binding.groups.includes(group)} onChange={e => setBinding({ ...binding,
            groups: e.target.checked ? [...binding.groups, group] : binding.groups.filter(g => g !== group) })} />
          {group}{missing.includes(group) && ' · ' + t('Missing from profile')}</label>)}
        {!state.groups.length && <span>{t('No rules target a proxy group.')}</span>}
      </fieldset>
      <p className="text-muted-foreground">{entry || state.primary || '—'} → {draft?.name || selected?.name || '…'}
        {' · '}{t('Selected groups: {count}', { count: binding.groups.length })}</p>
      {running && state.applied && <p>{t('Applied exit: {name}', {name: state.applied.name})}</p>}
      {running && !!blocked.length && <p role="status">{t('These automatic groups may select a local route. Choose a server to use the exit proxy: {names}',
        { names: blocked.join(', ') })}</p>}
      {binding.enabled && localEntry &&
        <p role="status">{t('Choose a remote first hop to use the exit proxy.')}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!dirty || (binding.enabled && (!binding.groups.length || !!missing.length || (!selected && !draft)))}
          onClick={() => run(async () => { accept(await window.cheezy.saveExit(profileId, binding, draft)) })}>{t('Apply')}</Button>
        <Button variant="outline" disabled={!running || !state.binding.enabled || dirty}
          onClick={() => run(async () => { const r = await window.cheezy.checkExitIp(profileId)
            setResult(r.ip + ' · ' + new Date(r.at).toLocaleTimeString()) })}>{t('Check exit IP')}</Button>
      </div>
    </fieldset>}
    {result && <p role="status">{result}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{t(error)}</p>}
  </DialogContent>
}
