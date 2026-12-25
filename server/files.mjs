import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { zipSync } from 'fflate'

export function filename(name) {
  if (
    typeof name !== 'string' ||
    name.length > 220 ||
    name
      .split('/')
      .some(
        (p) =>
          !p ||
          p.length > 128 ||
          /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(p) ||
          /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(p) ||
          p in Object.prototype,
      )
  )
    throw Error('非法文件路径，禁止越界或特殊文件名')
  return name
}
export function projectFile(name) {
  filename(name)
  if (
    name
      .split('/')
      .some((p) =>
        /^\.(?:env(?!\.example$)|git$|ssh|npmrc|netrc|aws)|^node_modules$|\.(pem|key|p12)$/i.test(p),
      )
  )
    throw Error('项目不能包含凭据或依赖目录')
  return name
}
export const hash = (buf) => createHash('sha256').update(buf).digest('hex')
export class Disk {
  constructor(root = '.ncagt', base = process.cwd()) {
    this.base = base
    this.root = filename(root)
  }
  async locate(name, create = false) {
    const parts = filename(this.root + '/' + name).split('/')
    let current = this.base
    for (const [i, part] of parts.entries()) {
      current = path.join(current, part)
      const dir = i < parts.length - 1
      if (dir && create)
        await fs.mkdir(current).catch((e) => {
          if (e.code !== 'EEXIST') throw e
        })
      const st = await fs.lstat(current).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (st && (st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)))
        throw Error('禁止符号链接或非普通文件')
      if (!st && dir) throw Object.assign(Error('目录不存在'), { code: 'ENOENT' })
    }
    return current
  }
  async read(name) {
    return fs.readFile(await this.locate(name))
  }
  async json(name, fallback) {
    try {
      return JSON.parse(await this.read(name))
    } catch (e) {
      if (e.code === 'ENOENT') return fallback
      throw e
    }
  }
  async save(name, obj) {
    const dest = await this.locate(name, true)
    const tmp = dest + '.' + randomUUID() + '.tmp'
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2), { flag: 'wx' })
    await fs.rename(tmp, dest)
  }
  async write(prefix, name, content) {
    filename(name)
    const ref = prefix + '/' + name
    await fs.writeFile(await this.locate(ref, true), content, { flag: 'wx' })
    return { name, ref, version: hash(content), size: Buffer.byteLength(content) }
  }
  async verify(file) {
    const bytes = await this.read(file.ref)
    if (hash(bytes) !== file.version) throw Error('文件版本已变化：' + file.name)
    return bytes
  }
  async publish(id, files) {
    for (const f of files) await this.verify(f)
    const staging = path.dirname(await this.locate(id + '/pending-output/.ready'))
    const dest = await this.locate(id + '/output')
    await fs.rename(staging, dest)
    for (const f of files) f.ref = id + '/output/' + f.name
  }
  async archive(files) {
    const entries = Object.create(null)
    for (const f of files) entries[filename(f.name)] = await this.verify(f)
    return Buffer.from(zipSync(entries, { level: 5 }))
  }
}
// Generated scripts are data only. The sole command parses stdin without loading a project.
export function syntax(content, module, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      [module ? '--input-type=module' : '--input-type=commonjs', '--check'],
      { windowsHide: true, signal, timeout: 5000, env: { SystemRoot: process.env.SystemRoot } },
    )
    let err = ''
    p.stdin.on('error', () => {})
    p.stderr.on('data', (chunk) => {
      err = (err + chunk).slice(0, 600)
    })
    p.on('error', reject)
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(
            Object.assign(Error('语法检查失败或超时 ' + err), {
              syntaxError: code === 1 && err.includes('SyntaxError'),
            }),
          ),
    )
    p.stdin.end(content)
  })
}
