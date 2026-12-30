// How long whisper takes after the GPU has been idle, with and without warm-up requests.
// Usage: node bench/scripts/measure-gpu-idle.mjs <repo root> <model file name>
// Needs an NVIDIA GPU as Vulkan device 1 and the synthetic clips.
import { spawn, execFileSync } from 'child_process'
import { readFileSync } from 'fs'
const [root, model] = process.argv.slice(2)
const p = spawn(root + '/whisper.cpp/build-vulkan/bin/Release/whisper-server.exe', ['-m', root + '/whisper.cpp/models/' + model, '-t', '4', '-l', 'en', '--host', '127.0.0.1', '--port', '18091', '--device', '1'], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
for (;;) { try { if ((await fetch('http://127.0.0.1:18091/health')).ok) break } catch {} await sleep(200) }
const wav = readFileSync(root + '/electron_interview/bench/audio/synthetic/single-q01-tts-ravi.wav')
const silent = Buffer.concat([wav.subarray(0, 44), Buffer.alloc(32000)]); silent.writeUInt32LE(36 + 32000, 4); silent.writeUInt32LE(32000, 40)
const infer = async (w) => { const f = new FormData(); f.append('file', new Blob([w]), 'a.wav'); f.append('response_format', 'json'); const t = performance.now(); await (await fetch('http://127.0.0.1:18091/inference', { method: 'POST', body: f })).text(); return Math.round(performance.now() - t) }
const smi = () => execFileSync('nvidia-smi', ['--query-gpu=pstate,clocks.gr,clocks.mem', '--format=csv,noheader'], { encoding: 'utf8' }).trim()
await infer(wav)
for (const idle of [0]) { const r = []; let s; for (let i = 0; i < 4; i++) { await sleep(idle); if (i === 0) s = smi(); r.push(await infer(wav)) } console.log('idle', idle, 'ms ->', r.join(' '), '|', s) }
for (const lead of [500, 1500, 3000]) { const r = []; for (let i = 0; i < 4; i++) { await sleep(8000); const w = await infer(silent); await sleep(lead); r.push((await infer(wav)) + ' (warm-up ' + w + ')') } console.log('idle 8 s, warm-up', lead, 'ms before ->', r.join(' ')) }
for (const speech of [1500, 3000, 6000]) for (const every of [1000, 1500]) { const r = []; for (let i = 0; i < 4; i++) { await sleep(8000); const t = Date.now(); while (Date.now() - t < speech - 300) { await infer(silent); await sleep(Math.max(0, Math.min(every, speech - (Date.now() - t)))) } await sleep(Math.max(0, speech - (Date.now() - t))); r.push(await infer(wav)) } console.log('speech', speech, 'warm-up every', every, '->', r.join(' ')) }
p.kill(); process.exit(0)
