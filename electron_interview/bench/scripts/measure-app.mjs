// Measures and checks a built app from outside, through its DevTools port, with
// synthetic audio and an isolated profile (never your real app data).
// Usage: node bench/scripts/measure-app.mjs <electron_interview path> <mode>
//   init       launch, list the buttons and print the log
//   cold       6 launches: window visible, Start usable, speech engine ready
//   resources  RAM and CPU over 60 s idle and 60 s listening to silence
//   stop       Stop at offsets around the end of a question (plays audio aloud)
//   verify     port conflict, second copy, leftover processes
// Needs `npm run dist` output in dist/. Start Ollama first for resources.
import { spawn, execFileSync } from 'child_process'
import { createRequire } from 'module'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs'
import { join, dirname, basename, resolve } from 'path'
import { fileURLToPath } from 'url'
const [rootArg, mode] = process.argv.slice(2)
const root = resolve(rootArg)
const here = join(dirname(fileURLToPath(import.meta.url)), '..', 'results')
const WebSocket = createRequire(join(root, 'package.json'))('ws')
const appDir = join(root, 'dist', 'win-unpacked')
const exe = join(appDir, 'Interview Assistant.exe')
const exeName = basename(exe, '.exe')
const profile = join(here, 'app-profile')
const PORT = 9333
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ps = (s) => execFileSync('powershell', ['-NoProfile', '-Command', s], { encoding: 'utf8' }).trim()
const portFree = async () => { if (mode === 'verify') return true; try { await fetch('http://127.0.0.1:8080/health', { signal: AbortSignal.timeout(500) }); return false } catch { return true } }
function logFile() {
  const walk = (d) => existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : e.name === 'main.log' ? [join(d, e.name)] : []) : []
  return walk(profile).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
}
const logSize = () => { const f = logFile(); return f ? statSync(f).size : 0 }
const logSince = (n) => { const f = logFile(); return f ? readFileSync(f).subarray(n).toString('utf8') : '' }
async function until(fn, ms, step = 20) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await fn(); if (v) return v } catch {} await sleep(step) } throw new Error('timeout: ' + fn) }

async function launch() {
  if (!(await portFree())) throw new Error('port 8080 busy')
  const mark = logSize()
  const watcher = spawn('powershell', ['-NoProfile', '-Command', `'ready'; while($true){ $p = Get-Process -Name '${exeName}' -ErrorAction SilentlyContinue | ? { $_.MainWindowHandle -ne 0 }; if($p){ [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); break }; Start-Sleep -Milliseconds 15 }`])
  let wout = ''; watcher.stdout.on('data', (d) => (wout += d))
  await until(() => wout.includes('ready'), 15000)
  const env = { ...process.env, STT_DEBUG: '1' }; delete env.ELECTRON_RUN_AS_NODE; delete env.GROQ_API_KEY
  const t0 = Date.now()
  const proc = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`], { cwd: dirname(exe), env, stdio: 'ignore' })
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page'), 30000)
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.on('open', r))
  let id = 0; const wait = new Map()
  ws.on('message', (m) => { const d = JSON.parse(m); if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id) } })
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
  const evalJs = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, userGesture: true, awaitPromise: true })).result?.result?.value
  const button = (re) => `[...document.querySelectorAll('button')].find(b=>${re}.test((b.innerText||'').trim()))`
  await until(() => evalJs(`(()=>{const b=${button('/^\\W*start/i')};return !!b&&!b.disabled})()`), 30000)
  const startUsable = Date.now() - t0
  const windowVisible = Number((await until(() => wout.match(/\d{13}/), 30000))[0]) - t0
  return { proc, evalJs, button, t0, mark, startUsable, windowVisible,
    sttReady: async () => { await until(() => /self-test ok/.test(logSince(mark)), 90000, 50); return Date.now() - t0 },
    log: () => logSince(mark),
    quit: async () => { await evalJs(`window.api.send('window:close')`).catch(() => {}); await until(() => proc.exitCode !== null, 15000); ws.close(); watcher.kill(); await until(portFree, 10000) } }
}
// The app is its main process and every descendant (Electron's
// helpers); the speech and answer servers are listed separately.
const usage = () => JSON.parse(ps(`$all=Get-CimInstance Win32_Process; $app=@{}; $all | ? { $_.Name -eq '${exeName}.exe' } | % { $app[[int]$_.ProcessId]=1 }; do { $n=$app.Count; $all | ? { $app[[int]$_.ParentProcessId] -and $_.Name -notmatch 'whisper|ollama|llama|conhost' } | % { $app[[int]$_.ProcessId]=1 } } while ($app.Count -ne $n); $ids=@{}; Get-Process -ErrorAction SilentlyContinue | ? { $app[[int]$_.Id] -or $_.ProcessName -match '^(whisper-server|ollama|llama-server)$' } | % { $ids[[int]$_.Id]=$_ }; $r = Get-CimInstance Win32_PerfRawData_PerfProc_Process | ? { $ids.ContainsKey([int]$_.IDProcess) } | % { $p=$ids[[int]$_.IDProcess]; [pscustomobject]@{name=$(if($app[[int]$p.Id]){'app'}else{$p.ProcessName});pid=$p.Id;priv=[math]::Round($_.WorkingSetPrivate/1MB,1);ws=[math]::Round($p.WorkingSet64/1MB,1);cpu=$p.TotalProcessorTime.TotalMilliseconds} }; ConvertTo-Json @($r)`))
const group = (u) => Object.fromEntries([...new Set(u.map((x) => x.name))].map((n) => { const g = u.filter((x) => x.name === n); return [n, { procs: g.length, privateMB: +g.reduce((s, x) => s + x.priv, 0).toFixed(1), wsMB: +g.reduce((s, x) => s + x.ws, 0).toFixed(1), cpuMs: Math.round(g.reduce((s, x) => s + x.cpu, 0)) }] }))
async function window60(label) {
  const t = Date.now(), a = group(usage()); await sleep(60000); const b = group(usage()), dt = Date.now() - t
  for (const n in b) b[n].cpuPctOneCore = +(((b[n].cpuMs - (a[n]?.cpuMs ?? 0)) / dt) * 100).toFixed(2)
  console.log(label, JSON.stringify(b)); return b
}
const clickStart = (a) => a.evalJs(`${a.button('/^\\W*start/i')}.click()`)
const listening = (a) => until(() => a.evalJs(`!!${a.button('/^\\W*stop/i')} && /listening/i.test(document.body.innerText)`), 30000)

if (mode === 'init') {
  const a = await launch(); console.log('startUsable', a.startUsable, 'window', a.windowVisible, 'stt', await a.sttReady())
  console.log('buttons', await a.evalJs(`JSON.stringify([...document.querySelectorAll('button')].map(b=>b.innerText.trim()+(b.disabled?' [disabled]':'')))`))
  await sleep(3000); await a.quit(); console.log(logFile()); console.log(a.log().split('\n').map((l) => l.slice(0, 200)).join('\n'))
} else if (mode === 'cold') {
  const rows = []
  for (let i = 0; i < 6; i++) { const a = await launch(); const stt = await a.sttReady(); await sleep(1500); await a.quit(); rows.push({ window: a.windowVisible, start: a.startUsable, stt }); console.log(JSON.stringify(rows.at(-1))); await sleep(3000) }
  const med = (k) => rows.map((r) => r[k]).sort((x, y) => x - y).slice(2, 4).reduce((s, v) => s + v / 2, 0)
  console.log('median', med('window'), med('start'), med('stt'))
} else if (mode === 'resources') {
  const a = await launch(); await a.sttReady(); await until(() => /preloaded into VRAM/.test(a.log()), 180000, 200).catch(() => console.log('no preload line'))
  await sleep(20000); const idle = await window60('idle')
  await clickStart(a); await listening(a); await sleep(5000); const listen = await window60('listening-silent')
  await a.quit(); writeFileSync(join(here, 'resources.json'), JSON.stringify({ idle, listen }, null, 1))
} else if (mode === 'stop') {
  const man = JSON.parse(readFileSync(join(root, 'bench/audio/synthetic/manifest.json'), 'utf8'))
  const item = man.items.find((i) => i.id === 'single-q01-tts-ravi') ?? man.items.find((i) => i.scenario === 'single')
  const wav = join(root, 'bench/audio/synthetic', item.file), q = item.questions[0]
  console.log('clip', item.id, 'ref:', q.reference, 'start', q.startMs, 'end', q.endMs)
  const a = await launch(); await a.sttReady(); const rows = []
  const offsets = (process.argv[4] ?? '2500,-300,0,150,300,450,600,800').split(',').map(Number)
  for (const off of offsets) for (let k = 0; k < 2; k++) {
    await a.evalJs(`(()=>{const s=${a.button('/^\\W*start/i')},p=${a.button('/^\\W*stop/i')};if((!s||s.disabled)&&p)p.click()})()`); await sleep(500)
    await until(() => a.evalJs(`(()=>{const b=${a.button('/^\\W*start/i')};return !!b&&!b.disabled})()`), 30000)
    await clickStart(a); await listening(a); await sleep(1200)
    const m0 = logSize()
    const player = spawn('powershell', ['-NoProfile', '-Command', `$p=New-Object System.Media.SoundPlayer '${wav.replace(/'/g, "''")}'; $p.Load(); 'PLAY'; [Console]::Out.Flush(); $p.PlaySync()`])
    let po = ''; player.stdout.on('data', (d) => (po += d)); await until(() => po.includes('PLAY'), 10000, 2)
    await sleep(q.endMs + off)
    await a.evalJs(`${a.button('/^\\W*stop/i')}.click()`)
    await sleep(12000)
    const l = logSince(m0)
    const heard = [...l.matchAll(/\[stt\] transcript final=\w+ text="([^"]*)"/g)].map((m) => m[1])
    const answered = [...l.matchAll(/\[route\][^\n]*/g)].length
    const stuck = await a.evalJs(`(()=>{const b=${a.button('/^\\W*start/i')};return !b||b.disabled})()`)
    rows.push({ off, heard, routed: answered, startDisabledAfterStop: stuck }); console.log(JSON.stringify(rows.at(-1)))
    await until(() => player.exitCode !== null, 15000)
  }
  await a.quit(); writeFileSync(join(here, 'stop.json'), JSON.stringify(rows, null, 1)); writeFileSync(join(here, 'stop.log'), a.log())
}
if (mode === 'verify') {
  const { createServer } = await import('http')
  const procs = () => ps(`(Get-Process -Name 'Interview Assistant','whisper-server','ollama','llama-server' -ErrorAction SilentlyContinue | Group-Object ProcessName | % { $_.Name + ' x' + $_.Count }) -join ', '`) || 'none'
  let posts = 0
  const fake = createServer((q, r) => { if (q.method === 'POST') posts++; r.setHeader('content-type', 'application/json'); r.end('{"status":"ok"}') })
  await new Promise((r) => fake.listen(8080, '127.0.0.1', r))
  console.log('before:', procs())
  const a = await launch(); await a.sttReady()
  await until(() => /preloaded into VRAM/.test(a.log()), 120000, 200)
  console.log('A3:', a.log().match(/port 8080 is in use; using \d+/)?.[0], '| engine', a.log().match(/STT engine: \S+/)?.[0], '| audio posts to foreign server:', posts)
  console.log('A7: nomic mentioned:', /nomic/.test(a.log()))
  console.log('running:', procs())
  await a.evalJs(`window.api.send('window:minimize')`); await sleep(500)
  const hidden = await a.evalJs('document.visibilityState')
  const second = spawn(join(appDir, 'Interview Assistant.exe'), [`--user-data-dir=${profile}`], { cwd: appDir, stdio: 'ignore' })
  const t = Date.now(); await until(() => second.exitCode !== null, 15000); await sleep(500)
  console.log('A14: second copy exit', second.exitCode, 'after', Date.now() - t, 'ms; window', hidden, '->', await a.evalJs('document.visibilityState'), '|', procs())
  await a.quit(); await sleep(1500); console.log('after quit:', procs()); fake.close()
}
process.exit(0)
