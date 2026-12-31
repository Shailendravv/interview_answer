// Owner only: makes the key that opens the app on one PC.
//   npm run key -- 7KQ2-M4XD-9TRB-WE5H "Customer name"
import { createPrivateKey, sign } from 'crypto'
import { appendFileSync, existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { isKeyFor, parsePcCode, signedText } from '../src/main/license/license.ts'

const fail = (message) => {
  console.error(message)
  process.exit(1)
}

const [input = '', name = ''] = process.argv.slice(2)
const pcCode = parsePcCode(input)
if (!pcCode) fail(input ? 'This PC code has a typing mistake. Ask the user to copy it again.' : 'Usage: npm run key -- <PC code> "Customer name"')

const folder = join(homedir(), '.interview-assistant-license')
const keyFile = join(folder, 'private-key.pem')
if (!existsSync(keyFile)) fail(`The private key is missing: ${keyFile}\nRestore it from your backup.`)

const key = sign(null, signedText(pcCode), createPrivateKey(readFileSync(keyFile))).toString('base64url')
if (!isKeyFor(key, pcCode)) fail('This private key does not belong to the app (PUBLIC_KEY in src/main/license/license.ts).')

const line = [new Date().toISOString().slice(0, 10), name, pcCode, key].map((value) => `"${value.replace(/"/g, '""')}"`).join(',')
appendFileSync(join(folder, 'issued-keys.csv'), `${line}\n`)
console.log(`Key for ${pcCode}${name && ` (${name})`}:\n\n${key}\n`)
