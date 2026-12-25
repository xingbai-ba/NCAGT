import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../NCAGT.exe', import.meta.url))
async function check(port) {
  const processEnv = { ...process.env, PORT: String(port) }
  const child = spawn(launcher, ['--check'], { env: processEnv, windowsHide: true, timeout: 10000 })
  const [code, signal] = await once(child, 'exit')
  assert.equal(signal, null)
  return code
}

test(
  'Windows 启动器区分空闲端口、其他服务及较慢的 NCAGT 首页',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    let slow = false
    const server = createServer((req, res) => {
      if (!slow) return res.end('<title>Other service</title>')
      setTimeout(() => res.end('<title>NCAGT · 工作流</title>'), 1600)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    try {
      assert.equal(await check(port), 1)
      slow = true
      assert.equal(await check(port), 0)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    assert.equal(await check(port), 2)
  },
)
