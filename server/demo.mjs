import { setTimeout as delay } from 'node:timers/promises'
import { edgeKey, walk } from '../src/graph.ts'
const html = (hasBack, hasCore) => `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>今日清单</title><link rel="stylesheet" href="style.css">
<main><small>DAYLIST &nbsp; / &nbsp; 今日</small><h1>待办事项</h1>
<form><input autofocus required maxlength="160" placeholder="下一件想完成的事" aria-label="事项"><button>添加</button></form>
<ul></ul><p aria-live="polite"></p></main>
${hasBack ? '<script src="store.js"></script>' : '<script>' + store + '</script>'}
${hasCore ? '<script src="core.js"></script>' : ''}<script src="app.js"></script></html>`
const store = `const load=()=>JSON.parse(localStorage.getItem('daylist')||'[]')
const save=items=>localStorage.setItem('daylist',JSON.stringify(items))`
const app = (
  fixed,
) => `const items=load(), form=document.querySelector('form'), input=form.querySelector('input')
function draw(){
 const list=document.querySelector('ul')
 list.replaceChildren()
 items.forEach((item,i)=>{
 const li=document.createElement('li'), box=document.createElement('input'), label=document.createElement('label')
 box.type='checkbox'
 box.checked=item.done
 box.onchange=()=>{item.done=box.checked;draw()}
 label.append(box, item.text)
 li.append(label)
 ${
   fixed
     ? `const del=document.createElement('button')
 del.textContent='删除'
 del.onclick=()=>{items.splice(i,1);draw()}
 li.append(del)`
     : ''
 }
 list.append(li)
 })
 document.querySelector('p').textContent=items.filter(x=>!x.done).length+' 项待完成'
 save(items)
}
form.onsubmit=e=>{e.preventDefault();if(input.value.trim()){items.push({text:input.value.trim(),done:false});input.value='';draw()}}
draw()`
const css = `body{font:16px system-ui;background:#eff3ff;color:#20254a;margin:0}main{max-width:520px;margin:10vh auto;background:white;padding:36px;border-radius:22px;box-shadow:0 20px 70px #20469814}small,p{color:#656da5}form,li,label{display:flex;align-items:center;gap:12px}form input,label{flex:1;min-width:0;overflow-wrap:anywhere}input,button{font:inherit;border-radius:10px;padding:12px;border:1px solid #dce3f5}button{background:#495ee8;color:white;cursor:pointer}ul{list-style:none;padding:0}li{padding:12px 0;border-bottom:1px solid #eff3ff}li button{font-size:13px;background:#f5f6fa;color:#73566c;border:0}label:has(:checked){text-decoration:line-through;color:#999}`
export async function mock(c, signal) {
  await delay(360, undefined, { signal })
  const { role, graph, goal, round, demo, files, team } = c
  if (role === 'command') {
    if (c.report && c.previousPlan)
      return {
        repairs: c.previousPlan.tasks
          .filter((t) => c.report.affected.includes(t.id))
          .map((t) => ({ ...t, task: c.report.changes })),
      }
    const style = /仅.*样式|只.*样式|仅.*css/i.test(c.requirement)
    let edges = graph.edges
    if (style) {
      const back = new Set(graph.nodes.filter((n) => n.role === 'back').map((n) => n.id))
      const cut = edges.filter((e) => !back.has(e.source) && !back.has(e.target))
      const from = walk(c.id, cut),
        to = walk(graph.nodes.find((n) => n.role === 'pack').id, cut, true)
      edges = cut.filter((e) => from.has(e.source) && to.has(e.target))
    }
    const selected = graph.nodes.filter((n) => edges.some((e) => e.target === n.id))
    return {
      goal: style ? '调整清单页面样式' : '实现本地待办清单',
      criteria: '添加、完成、删除和刷新后恢复，交付可打开的网页',
      edges: edges.map(edgeKey),
      tasks: selected.map((n) => ({
        id: n.id,
        task:
          {
            architecture: '定义清单数据格式、存储接口和开发分工',
            code: '实现清单项构造函数',
            front: '制作清单界面和增删交互',
            back: '实现本地存储读写',
            test: '核查文件与语法',
            merge: '整合各分支',
            review: '核验功能和文件',
            pack: '整理可运行项目',
          }[n.role] || '协作完成清单',
        expected: n.role === 'back' ? 'store.js' : '清单项目或检查结论',
      })),
    }
  }
  if (role === 'architecture') {
    const scopes = {
      front: ['index.html', 'style.css', 'app.js'],
      back: ['store.js'],
      code: ['core.js'],
    }
    const guidance = {
      front: '通过 createItem 构造清单项，调用 load 和 save。验证添加、勾选与删除。',
      back: '实现 load 和 save，验证刷新持久化。',
      code: '实现 createItem，对输入去空白并验证默认未完成。',
    }
    const document = 'docs/architecture.md'
    const assignments = c.branches.map((n) => ({
      id: n.id,
      paths: scopes[n.role],
      guidance: guidance[n.role],
    }))
    const content = [
      '# 清单接口约定',
      'Item = {text: string, done: boolean}。createItem(text) 去空白，初始 done 为 false。空输入由页面拒绝。',
      'load() 返回 Item[]，没有数据时返回 []。save(items) 保存清单。未启用的模块由页面内联。',
      ...assignments.map((a) => a.paths.join('、') + ' · ' + a.guidance),
    ].join('\n\n')
    return {
      completed: '清单数据类型、入口和存储接口已约定',
      document,
      assignments,
      writes: [{ name: document, content }],
      tests: '仅演示，未运行真实契约测试',
      issues: '',
      next: '按分工实现清单',
    }
  }
  const front = team.find((n) => ['front', 'code', 'custom'].includes(n.role))
  const back = team.some((n) => n.role === 'back')
  const fixed = demo === 'normal' || (round > 1 && demo !== 'always')
  if (role === 'review') {
    if (c.syntaxFailures?.length) {
      const names = c.syntaxFailures.map((f) => f.name).join('、')
      return {
        approved: false,
        issues: [names + ' 语法检查失败'],
        evidence: c.syntaxFailures.map((f) => f.error).join('\n'),
        affected: [...new Set(c.syntaxFailures.map((f) => f.author || front?.id || team[0].id))],
        changes: '修复 ' + names + ' 的语法错误并复测',
      }
    }
    const script = files.find((f) => f.name === 'app.js')?.content || ''
    const ok =
      files.some((f) => f.name === 'index.html' && f.content?.includes('app.js')) &&
      script.includes('items.splice') &&
      script.includes('items.push') &&
      script.includes('box.checked') &&
      files.some((f) => f.content?.includes('localStorage.setItem')) &&
      files.some((f) => f.name === 'index.html') &&
      files.some((f) => f.name === 'style.css') &&
      (!back || files.some((f) => f.name === 'store.js'))
    return {
      approved: ok,
      issues: ok ? [] : ['缺少删除操作或清单文件不完整'],
      evidence: ok
        ? '检查 app.js 增删、复选框与 localStorage 读写'
        : '检查 app.js、存储及页面文件未满足清单条件',
      affected: ok ? [] : [front?.id || team[0].id],
      changes: ok ? '无需修改' : '补齐页面、持久化和删除按钮，删除后立即保存',
    }
  }
  if (role === 'pack')
    return {
      readme:
        '# 今日清单\n\n解压后用浏览器打开 index.html。输入事项回车添加，勾选完成，点击删除。数据保存在当前浏览器的 localStorage。',
      summary: '已整理清单网页与本地存储功能。演示模式仅生成待办示例。',
    }
  if (role === 'test') {
    const script = files.find((f) => f.name === 'app.js')?.content
    const missing = script && !script.includes('items.splice')
    return {
      completed: '测试完成，提交验收',
      writes: [],
      tests: missing ? 'app.js 缺少删除逻辑' : '完成文件静态检查',
      issues: missing ? '未找到删除按钮的处理逻辑' : '',
      next: '请验收节点核对需求',
    }
  }
  let writes = {}
  const core = team.some((n) => n.role === 'code' && n.id !== front?.id)
  if (c.id === front?.id)
    writes = {
      'index.html': html(back, core),
      'style.css': css,
      'app.js': core
        ? app(fixed).replace('{text:input.value.trim(),done:false}', 'createItem(input.value)')
        : app(fixed),
    }
  if (role === 'code' && core)
    writes = { 'core.js': 'function createItem(text){return {text:text.trim(),done:false}}' }
  if (role === 'back') writes = { 'store.js': store }
  return {
    completed: role === 'merge' ? '合并上游版本' : Object.keys(writes).join('、') || '完成协作',
    writes: Object.entries(writes).map(([name, content]) => ({ name, content })),
    tests: '未执行行为测试',
    issues: '',
    next: '按计划继续',
  }
}
