// Explicit Windows smoke test. Starts the installed transports, never sends a prompt.
import { serve } from '../server/main.mjs'
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { localProviders } from '../src/graph.ts'
await fs.mkdir('.work', { recursive: true })
const root = await fs.mkdtemp('.work/discovery-')
const server = await serve(0, root, undefined, true)
let browser
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const url = 'http://127.0.0.1:' + server.address().port
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(url)
  await page.locator('.connected').click()
  await page.waitForFunction(
    () => document.querySelectorAll('.connections .clientrow [data-status="可用"]').length === 4,
    null,
    { timeout: 32000 },
  )
  await page.waitForFunction(
    () => !document.querySelector('.connections').textContent.includes('桌面状态未知'),
  )
  await page.screenshot({ path: '.work/clients.png' })
  const data = await (await fetch(url + '/api/clients')).json()
  console.log(data)
  assert.ok(Object.values(data).every((x) => x.ready && x.active === 0))
  await page.getByLabel('关闭连接面板').click()
  await page.getByRole('button', { name: '加载示例', exact: true }).click()
  const node = (id) => page.locator('.react-flow__node[data-id="' + id + '"] select')
  const ids = ['command', 'front', 'back', 'test']
  for (const [i, p] of localProviders.entries()) await node(ids[i]).selectOption('desktop-' + p)
  await sleep(680)
  await page.reload()
  for (const [i, p] of localProviders.entries())
    assert.equal(await node(ids[i]).inputValue(), 'desktop-' + p)
  assert.deepEqual(errors, [])
  console.log('已确认真实客户端连接与 SSE、4 种节点绑定和刷新；无模型调用')
} finally {
  await browser?.close()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await sleep(2300)
  await fs.rm(root, { recursive: true, force: true })
}
