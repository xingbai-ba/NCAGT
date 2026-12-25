import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Disk, filename } from './files.mjs'

// Keep the native picker independent of browser-supplied paths and model text.
const picker = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$owner = New-Object System.Windows.Forms.Form
try {
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $dialog.Description = 'NCAGT · 选择交付目标文件夹。每次交付将新建一个项目子文件夹。'
  $dialog.ShowNewFolderButton = $true
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)))
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`
export async function pickFolder() {
  if (process.platform !== 'win32') throw Error('本机文件夹选择器需要 Windows')
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await promisify(execFile)(
    exe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-EncodedCommand',
      Buffer.from(picker, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout: 300000 },
  ).catch(() => {
    throw Error('文件夹选择器启动失败或超时，请重新选择')
  })
  return Buffer.from(stdout.trim(), 'base64').toString('utf8')
}

async function identity(folder) {
  const stat = await fs.lstat(folder, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(folder)) !== folder)
    throw Error('请选择普通文件夹')
  return stat.dev + ':' + stat.ino
}
export async function registerFolder(disk, folder) {
  const target = { id: randomUUID(), path: await fs.realpath(folder) }
  await disk.save('targets/' + target.id + '.json', {
    path: target.path,
    identity: await identity(target.path),
  })
  return target
}
export async function checkFolder(disk, target) {
  const saved = await disk.json('targets/' + target.id + '.json')
  if (
    !saved ||
    saved.path !== target.path ||
    (await identity(saved.path).catch(() => null)) !== saved.identity
  )
    throw Error('目标文件夹已变更或不可用，请在文件整理节点重新选择')
  return saved.path
}

export async function deliver(disk, run, files, target, signal) {
  if (!target) return path.dirname(await disk.locate(run.id + '/output/manifest.json'))
  const parent = await checkFolder(disk, target)
  const label = run.flow.name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 48)
    .replace(/[ .]+$/, '')
  const name = (label || 'NCAGT') + '-' + run.id
  const folder = path.join(parent, name)
  const temp = await fs.mkdtemp(path.join(parent, '.ncagt-'))
  const staged = new Disk(path.basename(temp), parent)
  try {
    for (const file of files) {
      signal.throwIfAborted()
      const copy = await staged.write('project', filename(file.name), await disk.verify(file))
      await staged.verify({ ...copy, version: file.version })
    }
    await checkFolder(disk, target)
    const exists = await fs.lstat(folder).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (exists) throw Error('交付目录已存在，已取消写入')
    signal.throwIfAborted()
    await fs.rename(path.join(temp, 'project'), folder)
    return folder
  } finally {
    // Only remove this call's private staging directory in the selected parent.
    if (
      path.dirname(temp) === parent &&
      path.basename(temp).startsWith('.ncagt-') &&
      (await checkFolder(disk, target).catch(() => null)) === parent &&
      (await fs.realpath(temp).catch(() => null)) === temp
    )
      await fs.rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}
