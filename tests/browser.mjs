import { chromium } from 'playwright-core'
import { verifyResume } from './resume-browser.mjs'
import { serve } from '../server/main.mjs'
import fs from 'node:fs/promises'
import { unzipSync } from 'fflate'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { filename } from '../server/files.mjs'

await fs.mkdir('.work', { recursive: true })
const root = await fs.mkdtemp('.work/browser-')
import { mock } from '../server/demo.mjs'
const hold = Promise.withResolvers()
const folder = path.resolve(root, '项目交付')
await fs.mkdir(folder)
const server = await serve(
  0,
  root,
  async (c, { signal }) => {
    if (c.role === 'command' && c.requirement === '排队测试 A' && c.round === 1) await hold.promise
    return mock(c, signal)
  },
  false,
  async () => folder,
)
let browser, page
try {
  const executablePath =
    process.env.CHROME_PATH ||
    [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
    ].find((p) => existsSync(p))
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--disable-crash-reporter', '--disable-breakpad'],
  })
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
  page.setDefaultTimeout(8500)
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error(e)
  })
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text().slice(0, 800))
  })
  const shot = (name) => page.screenshot({ path: '.work/' + name + '.png' })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const wait = (ms) => page.waitForTimeout(ms)
  const pos = async (l) => {
    const b = await l.boundingBox()
    assert.ok(b)
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
  }
  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 20 })
    await page.mouse.up()
  }
  const node = (id) => page.locator('.react-flow__node[data-id="' + id + '"]')
  await page.goto('http://127.0.0.1:' + server.address().port)
  await button('添加指挥').waitFor()
  await shot('empty')
  await page
    .locator('.library')
    .first()
    .dragTo(page.locator('.canvas'), { targetPosition: { x: 160, y: 185 } })
  await page.locator('.node').waitFor()
  await page.mouse.click(820, 320, { button: 'right' })
  await page.locator('.context').getByText('前端').click()
  await wait(180)
  await drag(
    await pos(page.locator('.source').first()),
    await pos(page.locator('.target:not(.feedback)')),
  )
  await page.locator('.react-flow__edge').waitFor()
  await page.keyboard.press('Control+z')
  await wait(150)
  assert.equal(await page.locator('.react-flow__edge').count(), 0)
  await page.keyboard.press('Control+y')
  await page.locator('.react-flow__edge').waitFor()
  await wait(500)
  await page.reload()
  await page.locator('.react-flow__edge').waitFor()
  console.log('手动拖入、右键、连线、撤销重做与刷新通过')
  await button('加载待办示例').click()
  await node('pack').waitFor()
  await wait(700)
  assert.equal(await node('command').locator('.controllerBadge').innerText(), '第一主控')
  assert.equal(await node('review').locator('.controllerBadge').innerText(), '第二主控')
  assert.equal(await page.locator('.controllerBadge').count(), 2)
  await shot('flow')
  await node('architecture').locator('header').click()
  assert.match(await page.getByLabel('岗位提示词 · 固定').inputValue(), /系统架构师/)
  await node('code').waitFor()
  await node('command').locator('header').click()
  const repairs = page.locator('.react-flow__edge-repair')
  assert.equal(await repairs.count(), 3)
  await page.getByLabel('直派后端').uncheck()
  assert.equal(await repairs.count(), 2)
  await page.getByLabel('直派后端').check()
  await repairs.nth(2).waitFor()
  const timeoutField = page.getByLabel('超时（秒）', { exact: true })
  assert.equal(await timeoutField.inputValue(), '300')
  await node('front').locator('header').click()
  assert.equal(await timeoutField.inputValue(), '900')
  await node('review').locator('header').click()
  assert.equal(await timeoutField.inputValue(), '600')
  await node('pack').locator('header').click()
  assert.equal(await timeoutField.inputValue(), '300')
  const fixed = page.getByLabel('岗位提示词 · 固定')
  assert.equal(await fixed.isEditable(), false)
  assert.match(await fixed.inputValue(), /明确的验收通过信号/)
  await button('选择文件夹').click()
  await page.getByText(folder, { exact: true }).waitFor()
  await shot('pack')
  await wait(430)
  await page.mouse.click(600, 156)
  await button('Agent 管理').click()
  await button('新增').click()
  const agentName = page.locator('.panel1').getByLabel('名称', { exact: true })
  await agentName.fill('专项测试')
  await node('test').locator('select').selectOption({ label: '专项测试' })
  await button('Agent 管理').click()
  await wait(500)
  await drag(
    await pos(node('test').locator('.source:not(.feedback)')),
    await pos(node('front').locator('.target')),
  )
  await page
    .locator('.notice')
    .filter({ hasText: /回路|开发节点须从架构设计/ })
    .waitFor()
  await page.locator('.notice').click()
  await page.getByLabel('需求', { exact: true }).press('Enter')
  await page.locator('.run').waitFor()
  await wait(810)
  await shot('running')
  await page.reload()
  const zip = page.getByText('下载 ZIP', { exact: true })
  await zip.waitFor({ timeout: 16000 })
  await page.getByText(/第 1 轮退回/).waitFor()
  await page.locator('.repairSummary').getByText('指挥直派 · 前端').waitFor()
  assert.equal(await page.locator('.node [data-status="已复用"]').count(), 3)
  await shot('delivery')
  const target = await page.locator('.targetPath').innerText()
  assert.equal(path.dirname(target), folder)
  assert.ok(existsSync(path.join(target, 'README.md')))
  assert.equal((await fs.readdir(folder)).length, 1)
  assert.equal(await node('test').locator('select option:checked').innerText(), '专项测试')
  const download = async (loc) => {
    const p = page.waitForEvent('download')
    await loc.click()
    const d = await p
    return fs.readFile(await d.path())
  }
  const archive = unzipSync(await download(zip))
  assert.ok(archive['README.md'] && archive['manifest.json'])
  await page.getByText('index.html', { exact: true }).click()
  await page.locator('.modal pre').filter({ hasText: '待办事项' }).waitFor()
  await page.keyboard.press('Escape')
  assert.ok(archive['docs/architecture.md'] && archive['core.js'])
  for (const [name, bytes] of Object.entries(archive)) {
    const dest = path.join(root, filename(name))
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, bytes)
  }
  const todo = await browser.newPage()
  await todo.goto(pathToFileURL(path.resolve(root, 'index.html')).href)
  await todo.getByPlaceholder('下一件想完成的事').fill('验证交付')
  await todo.getByText('添加').click()
  await todo.getByRole('checkbox').check()
  await todo.reload()
  assert.ok(await todo.getByRole('checkbox').isChecked())
  await todo.getByText('删除').click()
  await todo.reload()
  assert.equal(await todo.locator('li').count(), 0)
  console.log('非法回路拒绝、运行中刷新、返工、交付、预览、解压与清单增删持久化通过')
  const json = await download(button('导出'))
  const config = JSON.parse(json)
  assert.equal(config.flows[0].nodes.length, 9)
  assert.ok(!json.toString().includes(JSON.stringify(folder).slice(1, -1)))
  await page
    .locator('input[accept=".json"]')
    .setInputFiles({ name: 'import.json', mimeType: 'application/json', buffer: json })
  await wait(600)
  const after = JSON.parse(await download(button('导出')))
  assert.deepEqual(after.flows[0].nodes, config.flows[0].nodes)
  assert.deepEqual(after.flows[0].edges, config.flows[0].edges)
  assert.deepEqual(after.flows[0].viewport, config.flows[0].viewport)
  assert.deepEqual(errors, [])
  console.log('导入导出布局、绑定和视口通过')
  await page.getByLabel('需求', { exact: true }).fill('仅修改页面样式')
  await button('运行').click()
  await button('停止').click()
  await page.locator('.run [data-status="已取消"]').waitFor()
  await button('重试快照').click()
  await zip.waitFor({ timeout: 16000 })
  await node('back').getByText('已跳过').waitFor()
  assert.deepEqual(errors, [])
  console.log('停止、快照重试与仅样式路由通过')
  const box = page.getByLabel('需求', { exact: true })
  const send = async (text) => {
    await box.fill(text)
    await box.press('Enter')
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="需求"]').value === '')
  }
  await send('排队测试 A')
  await send('排队测试 B')
  await send('排队测试 C')
  assert.ok(await page.locator('.active .deleteFlow').isDisabled())
  await page.locator('.composer .dispatch').filter({ hasText: '2 条排队' }).waitFor()
  await page.reload()
  await page.locator('.run').getByText('排队测试 A', { exact: true }).waitFor()
  await page.getByRole('button', { name: /任务队列/ }).click()
  const item = (text) => page.locator('.queue .historyItem').filter({ hasText: text })
  await item('排队测试 C').getByText('取消排队').click()
  await item('排队测试 C').getByText('已取消').waitFor()
  await item('排队测试 B')
    .getByText(/排队第 1 位/)
    .waitFor()
  await shot('queue')
  hold.resolve()
  await item('排队测试 B').getByText('运行中').waitFor()
  await item('排队测试 A').getByText('运行中').waitFor()
  await zip.waitFor({ timeout: 16000 })
  await item('排队测试 B').getByText('已交付').waitFor()
  await item('排队测试 B').getByText('排队测试 B').click()
  await page.locator('.run').getByText('排队测试 B', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  console.log('运行中连续提交、刷新保留当前任务、取消排队、独立交付通过')
  const feedback = page.locator('.react-flow__edge-feedback')
  await feedback.waitFor()
  assert.equal(await node('test').locator('.feedback').count(), 0)
  await node('review').locator('header').click()
  const toggle = page.getByLabel('验收不通过时退回指挥')
  assert.ok(await toggle.isChecked())
  await toggle.uncheck()
  await feedback.waitFor({ state: 'detached' })
  await toggle.check()
  await feedback.waitFor()
  await toggle.uncheck()
  await feedback.waitFor({ state: 'detached' })
  await drag(
    await pos(node('test').locator('.source')),
    await pos(node('command').locator('.feedback')),
  )
  await page.locator('.notice').filter({ hasText: '只有验收节点' }).waitFor()
  await drag(
    await pos(node('review').locator('.feedback')),
    await pos(node('command').locator('.feedback')),
  )
  await feedback.waitFor()
  await wait(550)
  await page.reload()
  await feedback.waitFor()
  await send('验证验收发起返工')
  await page.locator('.run').getByText('验证验收发起返工', { exact: true }).waitFor()
  await zip.waitFor({ timeout: 16000 })
  await page.getByRole('button', { name: /第 1 轮退回 · 验收/ }).click()
  await page.getByText('验收退回指挥', { exact: true }).waitFor()
  await node('test').getByText('已完成', { exact: true }).waitFor()
  await node('review').getByText('待修改', { exact: true }).waitFor()
  await node('pack').getByText('阻塞', { exact: true }).waitFor()
  await shot('feedback')
  await node('review').locator('header').click()
  await page.getByLabel('双主控 · 验收直派').check()
  const routes = page.locator('.react-flow__edge-reviewDispatch')
  await routes.nth(3).waitFor()
  await page.getByLabel('验收直派后端').uncheck()
  assert.equal(await routes.count(), 3)
  await page.getByLabel('验收直派后端').check()
  await wait(520)
  await page.reload()
  await routes.nth(3).waitFor()
  await send('验证双主控直派')
  await page.locator('.run').getByText('验证双主控直派', { exact: true }).waitFor()
  await zip.waitFor({ timeout: 16000 })
  await page.locator('.repairSummary').getByText('验收直派 · 前端').waitFor()
  await node('command').getByText('已复用').waitFor()
  await shot('dual-dispatch')
  console.log('双主控连线、开关、刷新后直派、指挥复用与交付通过')
  const del = page.locator('.tab.active .deleteFlow')
  const tabs = page.locator('.tabs .tab')
  const total = await tabs.count()
  page.once('dialog', (d) => d.dismiss())
  await del.click()
  assert.equal(await tabs.count(), total)
  page.once('dialog', (d) => d.accept())
  await del.click()
  await wait(560)
  await page.reload()
  await page.locator('.tabs .tab.active').waitFor()
  assert.equal(await tabs.count(), total - 1)
  await button('运行历史').click()
  await page.locator('.historyItem').getByText('验证验收发起返工', { exact: true }).click()
  await page.getByRole('dialog').getByText('下载 ZIP').waitFor()
  await button('关闭历史').click()
  assert.equal(await tabs.count(), total - 1)
  for (let i = total - 1; i > 0; i--) {
    page.once('dialog', (d) => d.accept())
    await del.click()
    await wait(380)
  }
  await page.reload()
  await page.locator('.tab.active').waitFor()
  assert.equal(await tabs.count(), 1)
  assert.equal(await page.locator('.node').count(), 0)
  assert.ok(existsSync(path.join(target, 'README.md')))
  console.log('岗位固定、选定交付目录、运行时禁删、取消删除、删除后回看及末项重置通过')
  assert.deepEqual(errors, [])
  await verifyResume(browser, root + '/resume')
  console.log('验收返工拖线、开关、刷新、禁止测试直返、首轮验收退回与第二轮交付通过')
} catch (e) {
  if (page) {
    await page.screenshot({ path: '.work/fail.png' })
    console.log((await page.locator('body').innerText()).slice(-800))
  }
  throw e
} finally {
  hold.resolve()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await fs.rm(root, { recursive: true, force: true })
}
