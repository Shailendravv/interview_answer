// Puts the Ollama that ships inside the Windows installer into vendor/ollama.
// Runs before every `npm run dist`; downloads (1.5 GB) only when VERSION changes.
//
// Only the Vulkan GPU libraries are kept: 150 MB instead of 3 GB, on any GPU, and
// 54 instead of 60 tokens/s with granite4.2:3b on an RTX 3050 (CUDA).
import { createHash } from 'crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

// To update: take both from the release page, then run the evals.
const VERSION = '0.30.10'
const ZIP_SHA256 = '9606cee7501703a0969682667def313130f99ed73f44a88a7a8efe82d4b565f0'

const vendor = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor')
const dest = join(vendor, 'ollama')
const stamp = join(dest, 'VERSION')
if (existsSync(stamp) && readFileSync(stamp, 'utf8') === VERSION) process.exit(0)

const get = async (url) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res
}

rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
const zip = join(vendor, 'ollama.zip')
console.log(`Downloading Ollama ${VERSION} (1.5 GB)...`)
const hash = createHash('sha256')
const out = createWriteStream(zip)
for await (const chunk of (await get(`https://github.com/ollama/ollama/releases/download/v${VERSION}/ollama-windows-amd64.zip`)).body) {
  hash.update(chunk)
  if (!out.write(chunk)) await new Promise((r) => out.once('drain', r))
}
await new Promise((r) => out.end(r))
if (hash.digest('hex') !== ZIP_SHA256) {
  rmSync(zip)
  throw new Error('Ollama download does not match its SHA-256')
}

// Windows' own tar reads zip files; Git's does not.
execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), [
  '-xf', zip, '-C', dest,
  '--exclude', '*cuda*', '--exclude', '*rocm*', '--exclude', '*mlx*', '--exclude', '*llama-quantize*'
])
rmSync(zip)
writeFileSync(join(dest, 'LICENSE'), await (await get(`https://raw.githubusercontent.com/ollama/ollama/v${VERSION}/LICENSE`)).text())
writeFileSync(stamp, VERSION) // last: marks a complete copy
console.log(`Ollama ${VERSION} is ready in ${dest}`)
