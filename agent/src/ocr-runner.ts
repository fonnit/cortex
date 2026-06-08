// macOS Vision OCR boundary. Isolated from text-extract.ts for two reasons:
//   1) it owns the native `vision-ocr` Swift binary (spawn + path resolution);
//   2) it uses import.meta.url to self-locate the binary, which is correct for
//      the ESM worker runtime (`node --import=tsx`, agent is "type":"module")
//      but is a syntax error under jest's CommonJS runtime. Keeping it in its own
//      module lets text-extract tests mock this file so jest never parses
//      import.meta. tsc (agent + next, both ESM) compiles it fine.
//
// vision-ocr is built once via `npm run build:ocr` (swift build).

import { access } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { constants as fsConstants } from 'node:fs'

function visionOcrBinaryPath(): string {
  // src/ocr-runner.ts → ../macos-bin/.build/release/vision-ocr
  const here = dirname(fileURLToPath(import.meta.url))
  return resolvePath(here, '..', 'macos-bin', '.build', 'release', 'vision-ocr')
}

export async function runVisionOcr(filePath: string): Promise<string> {
  const bin = visionOcrBinaryPath()
  try {
    await access(bin, fsConstants.X_OK)
  } catch {
    throw new Error(
      `vision-ocr binary not found at ${bin}. Run \`npm run build:ocr\` to build it.`,
    )
  }

  return await new Promise<string>((resolve, reject) => {
    const proc = spawn(bin, [filePath], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`vision-ocr exited ${code}: ${stderr.trim().slice(0, 500)}`))
    })
  })
}
