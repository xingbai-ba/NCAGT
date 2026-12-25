<img src="public/ncagt.png" width="86" alt="NCAGT" />

# NCAGT · Visual workflows for coding agents

**多 Agent 可视化开发工作流**

**Give your agents one brief and decide how they work together.** Connect roles on a local canvas, assign an agent to each role, and follow the work from planning to a downloadable project.

**一份需求，多个 Agent 协作。** 在本机画布上连接岗位，为各岗位指定 Agent，跟踪从规划到项目打包交付的全过程。

Suppose a filter works, but its reset button leaves the list empty. The reviewer can send that issue straight to the frontend agent. NCAGT reuses the verified backend and core files, merges the fix, then runs testing and review again before packaging.

比如，筛选功能正常，但点击重置后列表却变空了。验收可以直接把问题派给前端。NCAGT 会复用已校验的后端和核心模块文件，合并修复结果，重新测试并验收，通过后再打包。

**Version 0.1.0** · [MIT license](LICENSE) · **Local agents** — Codex CLI, Claude Code, Antigravity and DeepSeek Harness

**版本 0.1.0** · [MIT 许可证](LICENSE) · **本机 Agent** — Codex CLI、Claude Code、Antigravity 和 DeepSeek Harness

[Quick start](#quick-start--快速启动) · [Demo](#try-a-complete-run--体验一次完整交付) · [Rework](#review-and-targeted-rework--验收与按需返工) · [Local agents](#connect-local-agents--连接本机-agent) · [HTTP providers](#configure-http-providers--配置-http-模型接口) · [Privacy](#local-data-and-privacy--本地数据与隐私) · [Development](#development-and-checks--开发与检查)<br>
[快速启动](#quick-start--快速启动) · [示例](#try-a-complete-run--体验一次完整交付) · [返工](#review-and-targeted-rework--验收与按需返工) · [本机接入](#connect-local-agents--连接本机-agent) · [模型接口](#configure-http-providers--配置-http-模型接口) · [隐私](#local-data-and-privacy--本地数据与隐私) · [开发](#development-and-checks--开发与检查)

## Quick start · 快速启动

**On Windows**, install Node.js 24, extract the full project, and double-click `NCAGT.exe` in the project root. The launcher installs missing dependencies with npm and builds the web interface on first use. The initial installation needs internet access.

**Windows 用户**请安装 Node.js 24，解压完整项目，然后双击根目录的 `NCAGT.exe`。首次启动时，启动器会通过 npm 安装缺失的依赖并构建网页界面，安装过程需要联网。

**From a terminal**, run these commands in the project root. If the dependencies and `dist/` are already in place, you only need `npm start`.

**使用终端启动**时，在项目根目录运行以下命令。如果依赖已经安装且 `dist/` 已生成，只需执行 `npm start`。

```powershell
npm ci
npm run build
npm start
```

Open [the local workspace](http://127.0.0.1:4317/). The canvas starts empty. Click **加载示例** (Load example) to try the built-in demo without an API key. The interface is in Chinese, so this guide pairs each control’s on-screen label with its English meaning.

打开[本地工作区](http://127.0.0.1:4317/)。初始画布为空，点击「加载示例」即可体验内置演示，无需 API 密钥。界面目前使用中文，本文在英文说明中保留了实际按钮名称，方便对照操作。

You can also double-click `启动 NCAGT.cmd` to run the server in a terminal. Press `Ctrl+C` there to stop it. If another service uses port 4317, change `PORT` in `.env` and restart. After editing the frontend, rebuild and refresh the page. Restart the server after changing backend code or `.env`.

也可双击 `启动 NCAGT.cmd` 在终端运行服务，按 `Ctrl+C` 停止。如果其他服务占用了 4317 端口，请修改 `.env` 中的 `PORT` 并重启。改动前端后重新构建并刷新网页，改动后端或 `.env` 后重启服务。

## Try a complete run · 体验一次完整交付

The [to-do list example](examples/todo.json) uses a deterministic mock agent. It deliberately leaves out one feature so you can see how NCAGT handles rework. For other projects, assign real agents to the roles you intend to use.

[待办清单示例](examples/todo.json)使用结果可复现的模拟 Agent。它会故意漏掉一项功能，让你观察返工过程。开发其他项目时，请给实际参与的岗位绑定真实 Agent。

1. **Load the example.** Click **加载示例**. A new tab opens with nine roles and a request to build a page that can add, complete, delete and persist tasks. All roles use the local mock.<br>
   **加载示例。** 点击「加载示例」，新标签页会显示九个岗位，并自动填入需求“做一个能添加、完成、删除待办事项并持久化的网页”。所有岗位默认使用本地 Mock。

2. **Run the first round.** Keep **首轮遗漏删除功能** (Omit deletion in round one). Press `Enter` or click **运行** (Run). After architecture design, three branches build the UI, the `localStorage` module and the shared task logic in parallel. Integration combines the results. Testing checks JavaScript syntax with Node.js.<br>
   **运行第一轮。** 保留「首轮遗漏删除功能」，按 `Enter` 或点击「运行」。架构设计完成后，前端、后端和通用编码并行开发页面、`localStorage` 存储模块和任务逻辑。代码整合汇总成果，测试用 Node.js 检查 JavaScript 语法。

3. **Follow the fix.** Review detects the missing delete action, blocks packaging and returns the evidence to the coordinator. In round two, the frontend adds deletion and the backend shows **复用 R1** (Reused from round one). Switch rounds in the run history and click a node to inspect its inputs, file versions and logs.<br>
   **跟踪返工。** 验收发现缺少删除功能，阻止打包并把证据退回指挥。第二轮由前端补齐删除功能，后端显示「复用 R1」。在运行记录里切换轮次，点击节点可查看上游交接、文件版本和日志。

4. **Verify the result.** After approval, click the blank canvas and choose **下载 ZIP** (Download ZIP). Extract the archive and open `index.html`. Add a task, complete it and refresh. Check that it stays complete. Delete it and refresh again to confirm it stays deleted. In the overview, click a file name to preview its text or the adjacent icon to download it.<br>
   **验证交付。** 验收通过后，点击画布空白处，选择「下载 ZIP」。解压并打开 `index.html`。添加一个事项，勾选完成后刷新，确认完成状态仍在。再删除并刷新，确认事项没有重新出现。总览中点击文件名可预览文本，点击旁边的图标可单独下载。

**Try two alternate paths.** Choose **正常验收** (Normal review) and enter `仅修改页面样式` to see the backend marked **已跳过** (Skipped). This generates a standalone demo page. Choose **持续遗漏，验证暂停** (Keep omitting deletion) and set the rework limit to 1 to see the run pause at **待修改** (Changes needed) after round two. The default limit of 3 allows four rounds in total.

**试试另外两条路径。** 选择「正常验收」，输入 `仅修改页面样式`，后端会显示「已跳过」，示例会生成独立的清单页面。选择「持续遗漏，验证暂停」并将返工上限设为 1，第二轮结束后运行会暂停在「待修改」。默认可返工 3 次，即最多执行 4 轮。

## Build a workflow · 搭建工作流

### Roles and connections · 岗位与连线

Drag a role from the left panel, click it, or right-click the canvas to add a node. Drag from an output on the right to an input on the left. A runnable workflow needs one coordinator, at least one worker, one reviewer and one packaging node. Every worker must be on a complete route from the coordinator to review. Only packaging follows review on the normal route.

从左栏拖入或点击岗位，也可以右键点击画布添加节点。从右侧输出端口拖到左侧输入端口即可连线。可运行的工作流需要一个指挥、至少一个工作节点、一个验收和一个文件整理节点。每个工作节点都要位于指挥到验收的完整路径上。验收的普通输出只连接文件整理。

The example has ten normal connections, three optional coordinator-to-developer repair routes and one return route from review. You can save an unfinished draft. The editor rejects invalid connections as you draw them.

示例包含十条普通连线、三条指挥按需直派给开发岗位的返工线，以及一条验收退回指挥的连线。未完成的草稿可以保存，编辑器会直接拒绝非法连线。

### Parallel development · 并行开发

Add **架构设计** (Architecture) after **指挥** (Coordinator). NCAGT routes the first round through the architect and turns existing direct links to developers into dashed purple repair routes. The architect starts with the coordinator’s agent. You can choose another agent with read and write access.

在「指挥」后加入「架构设计」。NCAGT 会把首轮开发路径改为经过架构设计，原先指挥直连开发岗位的连线变成紫色返工虚线。架构节点默认沿用指挥的 Agent，也可以选择其他具备读写权限的 Agent。

The architect receives the brief, selected branches, assignments and input files. NCAGT verifies the architecture document, starter files and assignments, then gives each selected branch the same versioned baseline and its own write permissions. File paths are relative to the project root. Directory paths end in `/`.

架构师收到需求、已选分支、任务分工和输入文件。NCAGT 校验架构文档、骨架文件和分工表后，将同一版本的基线和各自的写入权限分发给已选分支。文件路径相对于项目根目录，目录路径以 `/` 结尾。

**前端** (Frontend), **后端** (Backend) and **通用编码** (Core development) can work concurrently. Their writable paths cannot overlap. The architecture document stays read-only, and NCAGT blocks out-of-scope writes before saving. **代码整合** (Integration) handles shared files and must explicitly resolve conflicting versions.

「前端」「后端」和「通用编码」可并行工作。各分支的可写路径不能重叠，架构文档始终只读，越界写入会在落盘前被拦截。「代码整合」负责公共文件，出现版本冲突时必须明确写出合并结果。

Older workflows without an architect still run. When an older canvas already has an architect, NCAGT fills in missing routes on first load. Historical snapshots and recovery runs retain the topology captured at submission.

旧工作流没有架构节点也可运行。已有架构节点的旧画布在首次加载时会自动补齐缺失的连线。历史快照和恢复任务沿用提交时的拓扑。

## Review and targeted rework · 验收与按需返工

**测试** (Testing) reports results, defects and evidence. **验收** (Review) checks them against the original brief, acceptance criteria and candidate file versions. Unresolved automatic syntax errors block approval. Only an approved version can proceed to **文件整理** (Packaging).

「测试」上报结果、缺陷和证据。「验收」对照原始需求、验收标准和候选文件版本独立判断。自动语法检查发现的问题未解决时，验收无法通过。只有通过验收的版本才能进入「文件整理」。

### Orange route · 验收退回指挥

Connect the orange port at the top of Review to the orange port at the top of Coordinator, or enable **验收不通过时退回指挥** (Return failed reviews to the coordinator). Keep the regular Testing → Review → Packaging connections. To remove the return route, clear the option or select the dashed line and press `Delete`.

从验收顶部的橙色端口拖到指挥顶部的橙色端口，也可以勾选「验收不通过时退回指挥」。保留「测试 → 验收 → 文件整理」的普通连线。取消勾选或选中橙色虚线后按 `Delete` 即可断开返工线。

The coordinator receives the report and assigns work to the roles responsible. Testing cannot send work back directly. The orange line carries review reports only and does not count as a normal dependency. A failed review pauses at **待修改** when there is no applicable repair route or the rework limit has been reached.

指挥收到验收报告后向责任岗位分派修复任务。测试不能直接退回指挥。橙色线只传递验收报告，不计入普通任务依赖。验收未通过且没有可用返工路线，或已达到返工上限时，运行暂停在「待修改」。

### Purple routes · 指挥按需直派

Select the coordinator to toggle individual purple routes. They apply only during rework. A branch with its direct route disabled still reads the baseline through the architecture path. The architect updates the baseline only when the report names that role. Unaffected branches reuse verified files without a model call.

选中指挥，可逐条开关紫色直派线。这些线仅用于返工。关闭某条直派线后，该分支仍沿架构路径读取基线。只有验收报告点名架构设计时，架构师才更新基线。未受影响的分支复用已校验文件，不调用模型。

### Green routes · 验收直派

Select Review and enable **双主控 · 验收直派** (Dual control). The coordinator plans the first round. The reviewer can then assign repairs directly to Frontend, Backend, Core development and Integration. Enable each green route separately.

选中验收，勾选「双主控 · 验收直派」。指挥负责首轮规划。之后，验收可以把整改任务直接派给前端、后端、通用编码和代码整合。四条绿色返工线可单独开关。

When every responsible role has an enabled green route, the reviewer sends each one its own fix and regression checks. NCAGT keeps the original plan and skips the coordinator’s queue and model call. If both a developer and Integration receive assignments, Integration waits for the revised files and runs once.

如果所有责任岗位都有启用的绿色直派线，验收会分别下发修复任务和回归标准。NCAGT 沿用原计划，跳过指挥队列和指挥模型调用。开发岗位和代码整合同时被点名时，整合会等修订文件到齐后只执行一次。

If even one issue needs Architecture or another role outside those routes, the entire report follows the orange route. Without that route, the run pauses. Both paths share the rework limit. Turning off dual control removes the green routes and preserves the coordinator’s routes.

只要有一个问题涉及架构设计或其他无法直派的岗位，整份报告就会沿橙色线退回指挥。没有橙色线时，运行暂停。两条路径共用返工上限。关闭双主控会移除绿色直派线，保留原有指挥路线。

After a repair, NCAGT runs the necessary integration, testing and review steps again. The run history shows which roles received fixes, which received them directly and which reused previous results.

修复后，NCAGT 会按依赖重新整合、测试和验收。运行记录会列出每轮的整改岗位、直派岗位和复用成果的岗位。

## Manage runs · 管理运行任务

### Queue another request · 运行中继续下指令

While a workflow runs, type the next request at the bottom and press `Enter` or click **提交新指令** (Submit new request). Use `Shift+Enter` for a new line. The input and attachments clear after submission. The canvas keeps showing the current run. Open **任务队列** (Task queue) to switch runs.

工作流运行时，在底部输入下一条需求，按 `Enter` 或点击「提交新指令」。用 `Shift+Enter` 换行。提交成功后，输入框和附件会清空，画布继续显示当前运行。打开「任务队列」可切换运行。

Workflows that share a coordinator agent ID use a single planning queue. The coordinator handles requests in submission order. New requests show **等待指挥** (Waiting for coordinator) during planning, validation or retries. Once a plan passes validation, the coordinator can plan the next request while workers finish the previous one. Different coordinators can plan in parallel.

使用同一指挥 Agent ID 的工作流共享一个先进先出的规划队列。指挥正在规划、校验或重试时，新请求显示「等待指挥」。计划校验通过后，指挥可以立即规划下一条需求，上一条的下游节点继续工作。不同指挥可以同时规划。

Every submission gets its own workflow snapshot, brief, attachments, context and output directory. To build on an earlier delivery, attach the relevant files or project folder to the new request.

每次提交都有独立的工作流快照、需求、附件、上下文和输出目录。想在已有成果上继续开发，请把相关文件或项目目录附在新需求中。

**取消排队** (Cancel queued request) removes only the selected waiting item. **停止** (Stop) affects only the selected run. Repairs sent back to the coordinator share its planning queue. Time spent waiting does not count toward the model timeout.

「取消排队」只撤销选中的等待项，「停止」只影响指定运行。退回指挥的返工任务也进入该指挥的规划队列。排队时间不计入模型超时。

### Retry or resume · 重试与恢复

Refreshing the page restores the queue and history through server-sent events (SSE). If the service itself restarts, interrupted runs are marked failed. Open **运行历史** (Run history) to review logs and restart work manually. NCAGT will not resume paid calls automatically.

刷新网页时，页面通过服务器发送事件（SSE）恢复队列和历史。服务进程重启后，中断的运行会被标记为失败。打开「运行历史」可查看日志并手动重试。NCAGT 不会自动恢复付费调用。

- **重试快照** (Retry snapshot) starts a separate run from the coordinator with the original inputs and node settings.<br>
  **重试快照**使用原始输入和节点配置创建独立运行，从指挥重新开始。

- **按快照新建** (Create from snapshot) copies the workflow and brief into a new tab. Select the attachments again before submitting.<br>
  **按快照新建**将工作流配置和需求复制到新标签页。提交前请重新选择附件。

- **从代码整合继续** (Resume from integration) appears when a local recovery manifest and verified first-round files are available. NCAGT checks the plan, session origins and file versions, then reuses the plan and recovered code. Integration, testing, review and packaging still run. Later repairs use the latest results.<br>
  **从代码整合继续**在本机存在恢复清单且首轮文件通过校验时出现。NCAGT 会核对计划、会话来源和文件版本，复用原计划与已恢复的代码。整合、测试、验收和文件整理仍会执行。后续返工使用最新成果。

### Progress and timeouts · 进度与超时

| Role<br>岗位 | Default timeout<br>默认超时 |
| --- | --- |
| Coordinator, Packaging<br>指挥、文件整理 | 300 s |
| Architecture, Frontend, Backend, Core development, Integration<br>架构设计、前端、后端、通用编码、代码整合 | 900 s |
| Testing, Review<br>测试、验收 | 600 s |
| Custom role<br>自定义岗位 | 90 s |

Each local call has its own inactivity timer. Session creation, Codex task and item events, Claude output and ACP output for the current session reset it. Connection probes, unrelated sessions and error logs do not. Check the node’s last progress time if it appears stuck. A client can time out while thinking or waiting for the network. Non-streaming HTTP calls use total request time.

每次本机调用都有独立的无进度计时器。建立会话、Codex 任务和条目事件、Claude 输出及当前 ACP 会话的输出都会重置计时。连接探测、无关会话和错误日志不会续时。节点看似卡住时，可查看最后进度时间。客户端思考或等待网络时也可能因长时间没有输出而超时。非流式 HTTP 调用按请求总时长计时。

When loading, importing or retrying a legacy workflow, NCAGT upgrades the old 90-second default for standard roles. It preserves other timeouts and retry counts. You can still set 90 seconds explicitly in a new workflow.

加载、导入或重试旧工作流时，NCAGT 会按标准岗位更新旧版统一的 90 秒默认值，其他超时设置和重试次数保持不变。新版仍可手动设置为 90 秒。

## Edit the canvas · 编辑画布

### Navigation and shortcuts · 导航与快捷键

| Action<br>操作 | Control<br>使用方式 |
| --- | --- |
| Pan or zoom<br>平移或缩放 | Drag the canvas or scroll the wheel<br>拖动画布或滚动鼠标滚轮 |
| Select a region or several nodes<br>框选或多选 | `Shift` + drag / `Ctrl` + click<br>按住 `Shift` 拖动或按住 `Ctrl` 点击 |
| Copy, paste or duplicate<br>复制、粘贴或复制选区 | `Ctrl+C` / `Ctrl+V` / `Ctrl+D` |
| Undo or redo<br>撤销或重做 | `Ctrl+Z` / `Ctrl+Y` |
| Delete a node or connection<br>删除节点或连线 | `Delete` or the selected line’s trash icon<br>按 `Delete`，也可点击所选连线工具条上的垃圾桶 |
| Fit the workflow to the screen<br>让工作流适应视图 | Four-corner icon in the upper left<br>点击左上角的四角图标 |

Both side panels collapse. Use **+** to create a workflow, double-click a tab to rename it, and scroll across tabs. The copy button in the overview duplicates a workflow. To delete one, click the trash icon beside its tab and confirm. Running or queued workflows cannot be deleted.

两侧面板均可收起。点击顶部 **+** 新建工作流，双击标签重命名，滚轮可横向浏览标签。总览中的复制按钮可另存副本。删除工作流时，点击标签旁的垃圾桶并确认。运行中或排队中的工作流暂不可删除。

Deleting a workflow keeps its agents, run history and delivered projects. Deleting the last tab creates a blank workflow. Wait for **已保存** (Saved) before closing the page. Avoid editing the same workspace in multiple browser windows.

删除工作流后，Agent、运行历史和已交付项目仍会保留。删除最后一个标签后，系统会新建空白工作流。关闭页面前请等待「已保存」提示，避免多个浏览器窗口同时编辑同一工作区。

Import and export workflow JSON from Settings or the overview. An export includes the current workflow and its referenced agent configurations. Import opens a new tab and remaps agent IDs if an existing ID has different settings.

在设置或总览中可导入、导出工作流 JSON。导出内容包含当前工作流及其引用的 Agent 配置。导入会打开新标签页。如果已有同 ID 的 Agent 但配置不同，系统会重新分配 ID。

### Assign agents and permissions · 分配 Agent 与权限

Open **Agent 管理** (Agent management) to configure an agent’s system prompt, model, temperature and tools. Choose the agent on a node card. Click the card to edit its task, context, timeout, retry count and tools. A tool is available only when both the agent and the node allow it.

在「Agent 管理」中配置 Agent 的系统提示词、模型、温度和工具。在节点卡片上选择 Agent，点击卡片可以编辑任务说明、上下文、超时、重试次数和工具。工具必须同时获得 Agent 和节点授权才能使用。

The nine standard roles load fixed, read-only prompts from [role-prompts.json](src/role-prompts.json) on creation, import and retry. Custom roles have editable prompts. Changing a prompt cannot grant additional tool access.

九个标准岗位在新建、导入和重试时从 [role-prompts.json](src/role-prompts.json) 加载固定的只读提示词。自定义岗位可编辑提示词。修改提示词不会增加工具权限。

### Inputs and delivery · 输入与交付

Attach UTF-8 text files or select a project folder. NCAGT works on copies and preserves relative paths. The original directory stays unchanged. A request accepts up to 100 files, 500 KB each and 3 MB in total. For files over 96,000 bytes the model receives only the file reference and version. Split larger files if the model needs to read their contents.

可添加 UTF-8 文本附件或选择项目目录。NCAGT 使用副本并保留相对路径，原始目录保持不变。每次最多接收 100 个文件，单文件上限 500 KB，总计 3 MB。单个文件超过 96,000 字节时，模型只收到版本和引用。如需模型读取全文，请拆分大文件。

Choose **文件整理 → 目标文件夹 → 选择文件夹** (Packaging → Destination → Choose folder). After approval, each run creates a subfolder named `<workflow>-<run ID>`. The overview lets you copy the path, preview files and download a ZIP. Resetting the destination keeps delivery in the internal `output/` directory.

选择「文件整理 → 目标文件夹 → 选择文件夹」。验收通过后，每次运行都会新建一个名为「工作流名称-运行 ID」的子目录。总览支持复制路径、预览文件和下载 ZIP。恢复默认后，项目只保存在内部 `output/` 目录。

NCAGT stores the destination locally and uses the selection captured at submission. The path stays out of model requests and exported JSON. Select it again after importing a workflow or moving or replacing the destination folder.

目标目录保存在本机，执行时以提交快照为准。路径不会发送给模型，也不会写入导出的 JSON。导入工作流后，或目标文件夹被移动、替换后，请重新选择目录。

## Connect local agents · 连接本机 Agent

On Windows, open **本机** (Local) in the top bar. Initial detection can take a few seconds. NCAGT refreshes desktop processes and listening ports about every 7 seconds and rechecks CLI sign-in about every 45 seconds. Click **重新检测** (Rescan) to check immediately. ACP processes reconnect after unexpected exits.

在 Windows 上，点击顶栏的「本机」查看连接。首次检测可能需要几秒。NCAGT 约每 7 秒更新桌面进程和监听端口，约每 45 秒复查 CLI 登录状态。点击「重新检测」可立即检查。ACP 进程意外退出后会自动重连。

Choose a client from each node’s dropdown. Discovery preserves existing assignments, including the demo’s mock agents. In Agent management, leave the model on `auto` or enter a model ID supported by that client. Each local client controls its own temperature.

在节点下拉框中逐个选择客户端。自动检测会保留已有绑定，包括示例中的 Mock。在「Agent 管理」中保留 `auto`，或填写客户端支持的模型 ID。温度由各本机客户端管理。

| Client<br>实际客户端 | Connection check<br>连接检查 | Each call<br>每次调用 |
| --- | --- | --- |
| Codex CLI | Check CLI sign-in<br>检查 CLI 登录状态 | Start a new `exec` process and read `thread.started`<br>启动新的 `exec` 进程并读取 `thread.started` 事件 |
| Claude Code | Check Claude Code sign-in<br>检查 Claude Code 登录状态 | Start a process with a random `--session-id` and verify the returned ID<br>以随机 `--session-id` 启动进程，核对返回的会话 ID |
| Antigravity | Perform an `agy acp` handshake<br>通过 `agy acp` 握手 | Call `session/new` and match responses by session ID<br>调用 `session/new`，按会话 ID 接收回答 |
| DeepSeek Harness | Connect to the bundled `dsh` client over ACP<br>与桌面版附带的 `dsh` 客户端进行 ACP 握手 | Call `session/new` and match responses by session ID<br>调用 `session/new`，按会话 ID 接收回答 |

**Which account is used?** The UI labels the Claude entry “Claude Desktop”, but the client that runs tasks is **Claude Code**. Antigravity uses **agy CLI**. A CLI can have a different account or model from its desktop app. Sessions may not appear in the desktop chat list.

**实际使用哪个账号？** 界面中的 Claude 入口标为「Claude Desktop」，实际执行任务的是 **Claude Code**。Antigravity 使用 **agy CLI**。命令行工具与桌面应用可能使用不同的账号或模型，新会话也未必出现在桌面聊天列表里。

**What does 已连接 mean?** A successful login check or handshake confirms that the client is reachable. Model access, quota, network conditions and client versions can still affect a run. Discovery sends no model prompts. The dashboard lists listening ports for identification only. Task traffic uses standard input and output. NCAGT does not send commands to private desktop or debugging ports or extract tokens from them.

**「已连接」代表什么？** 登录检查或协议握手成功，表示客户端通道已就绪。模型权限、额度、网络和客户端版本仍会影响调用。自动检测不会提交模型任务。仪表盘列出监听端口仅用于识别进程。任务通过标准输入输出通信，NCAGT 不向桌面私有端口或调试端口发送指令，也不从中提取令牌。

**Session isolation.** Each execution, repair and retry gets a new local session and working directory. Skipped nodes and reused results require no model call. Select a node to see its session ID. NCAGT does not list, read, resume or edit existing conversations. Client-level instructions, memory, retention and billing rules still apply.

**会话隔离。** 每次实际执行、返工和重试都会新建本机会话和工作目录。跳过的节点和复用的成果不调用模型。选中节点可查看会话 ID。NCAGT 不会列出、读取、续接或改动已有对话。客户端自身的全局指令、记忆、会话保存和计费规则仍然适用。

**If detection fails**, sign in through the relevant CLI and rescan. For nonstandard installations, set the matching absolute path in `.env` and restart. Use `NCAGT_CODEX_EXE`, `NCAGT_CLAUDE_EXE`, `NCAGT_AGY_EXE` or `NCAGT_DSH_ENTRY`. The last one points to the bundled `dsh/lib/bin.js`. Keep secrets and command-line arguments out of paths.

**检测失败时**，请在对应 CLI 登录后重新检测。安装位置特殊时，在 `.env` 中填写对应的绝对路径并重启。可用变量为 `NCAGT_CODEX_EXE`、`NCAGT_CLAUDE_EXE`、`NCAGT_AGY_EXE` 和 `NCAGT_DSH_ENTRY`。最后一项指向随附的 `dsh/lib/bin.js`。路径中不要放密钥或命令行参数。

**Antigravity quota errors.** If `agy` authenticates with a Gemini API key, usage counts against that key’s project. NCAGT avoids immediate retries for explicit quota refusals. For unstructured errors, it checks the corresponding local ACP logs by process and session. It can also diagnose older runs that reported invalid JSON. Diagnostics show the error type, model and authentication method while withholding keys and raw responses.

**Antigravity 额度错误。** 如果 `agy` 使用 Gemini API 密钥认证，调用会消耗该密钥所属项目的额度。对于明确的配额拒绝，NCAGT 不会立即重试。遇到非结构化错误时，系统会按进程和会话核对本机 ACP 日志，也可为旧记录中误报的 JSON 错误补充诊断。诊断只展示错误类型、模型和认证方式，不展示密钥或原始响应。

## Configure HTTP providers · 配置 HTTP 模型接口

HTTP providers are configured separately from local agents. Copy [.env.example](.env.example) to `.env`, fill in the server-side values and restart. Enter the provider’s actual model ID. The credential field takes an uppercase reference such as `DEFAULT`. For example, `TEAM2` selects `OPENAI_KEY_TEAM2` for an OpenAI agent.

HTTP 接口与本机 Agent 分开配置。将 [.env.example](.env.example) 复制为 `.env`，在服务端填写配置后重启。模型字段填写服务商实际提供的模型 ID。凭据字段只填大写引用标识，如 `DEFAULT`。例如，OpenAI Agent 使用 `TEAM2` 时会读取 `OPENAI_KEY_TEAM2`。

| Provider<br>提供商 | Server environment variables<br>服务端环境变量 | API or URL<br>接口或地址 |
| --- | --- | --- |
| OpenAI | `OPENAI_KEY_DEFAULT` | Chat Completions |
| Gemini | `GEMINI_KEY_DEFAULT` | `generateContent` |
| DeepSeek | `DEEPSEEK_KEY_DEFAULT` | Chat Completions |
| OpenAI-compatible<br>OpenAI 兼容 | `COMPAT_URL_DEFAULT`, `COMPAT_KEY_DEFAULT` | Use a base URL ending in `/v1`. NCAGT adds `/chat/completions`.<br>基地址填至 `/v1`，程序追加 `/chat/completions`。 |
| Ollama | `OLLAMA_URL_DEFAULT`, `OLLAMA_KEY_DEFAULT` (optional key)<br>密钥可选 | The default base is `http://127.0.0.1:11434`. NCAGT adds `/api/chat`.<br>默认基地址是 `http://127.0.0.1:11434`，程序追加 `/api/chat`。 |

Choose a model that supports system instructions, temperature and JSON output. Chat Completions endpoints must support `response_format` with `json_object`. Automated tests intercept requests to check all five adapters. Live credentials and local inference servers were outside the scope of those tests.

请选择支持系统指令、温度和 JSON 输出的模型。Chat Completions 接口需要支持 `response_format` 中的 `json_object`。自动化测试通过拦截请求检查了五种适配器的请求结构，未使用真实凭据或本机推理服务进行验证。

NCAGT reports connection errors, rate limits and malformed responses. Eligible failures follow the node’s retry settings. A real provider never falls back to the mock. Retries and rework may incur additional charges.

遇到连接错误、限流或返回格式异常时，NCAGT 会报告问题。可重试的错误按节点设置处理。真实接口失败时不会回落到 Mock。重试和返工可能产生额外费用。

## Local data and privacy · 本地数据与隐私

Run NCAGT in a private, single-user workspace. The server listens on IPv4 loopback and has no remote authentication or tenant isolation. Keep it off the public internet. Avoid shared directories and concurrent changes from other processes.

NCAGT 适合在私有的单用户工作区中运行。服务仅监听 IPv4 回环地址，没有远程认证或租户隔离。请勿将服务转发到公网，避免在共享目录中运行或让其他进程同时修改工作区。

Real agents can send your brief, handoffs and authorized file contents to model providers. Use trusted inputs. Keep secrets out of prompts, model names, attachments and exported workflows. Before publishing, review staged files, screenshots, exported JSON, deliveries and your Git author name and email.

真实 Agent 可能把需求、交接内容和获准读取的文件发送到模型服务。请使用可信输入，避免在提示词、模型名称、附件或导出的工作流中写入密钥。发布前请检查暂存文件、截图、导出的 JSON、交付成果以及 Git 作者名称和邮箱。

NCAGT stores prompts, inputs and history in plain text on the local machine. History stays until you remove it. Keep `.env`, `.ncagt/` and `.work/` out of version control. The `.work/` directory may contain screenshots, caches and diagnostic output.

NCAGT 会在本机以明文保存提示词、输入和历史，历史记录不会自动清理。请保持 `.env`、`.ncagt/` 和 `.work/` 的版本控制忽略规则。`.work/` 可能含有截图、缓存及诊断输出。

| Location<br>位置 | Contents<br>内容 |
| --- | --- |
| `.ncagt/state.json` | Workflows and agent configurations<br>工作流与 Agent 配置 |
| `.ncagt/run_*/` | `snapshot.json`, `run.json` and `input/` store the submitted configuration, rounds, events, logs and input copies.<br>`snapshot.json`、`run.json` 和 `input/` 保存提交配置、轮次、事件、日志与输入副本。 |
| `round-*/<node ID>/` | Staged files, handoffs, plans or reports. The architecture node also stores `baseline.json`.<br>暂存文件、交接、计划或报告。架构节点还保存基线清单 `baseline.json`。 |
| `output/` | Approved files and `manifest.json`, which records the SHA-256 hash of every other file in the delivery.<br>验收通过的文件及 `manifest.json`，清单记录交付包内除自身以外各文件的 SHA-256。 |

NCAGT verifies file versions before packaging and creates ZIPs on demand. Failed writes prevent the delivered status. The preview displays plain text. Inspect downloaded code before running it.

打包前会再次校验文件版本，ZIP 按需生成。写入失败时不会标记为已交付。预览仅展示纯文本，下载的代码请先检查再运行。

## How the engine works · 实现说明

The frontend uses React, TypeScript, Vite and XYFlow. The backend uses Node.js ES modules, Express and local JSON files. [graph.ts](src/graph.ts) shares configuration and graph validation between them. [engine.mjs](server/engine.mjs) schedules selected nodes and passes work through direct dependencies. Workers receive the plan goal, their task and direct handoffs. An `@` mention cannot schedule a node.

前端使用 React、TypeScript、Vite 和 XYFlow，后端使用 Node.js ES 模块、Express 和本地 JSON 文件。前后端通过 [graph.ts](src/graph.ts) 共享配置和拓扑校验。[engine.mjs](server/engine.mjs) 调度已选节点，沿直接依赖传递任务。工作节点收到计划目标、本岗任务和直接交接，文本中的 `@` 不会触发调度。

[contracts.mjs](server/contracts.mjs) validates plans and outputs. A repair or a change to tasks or input paths can trigger downstream work. Reuse requires SHA-256 verification. Parallel edits retain separate versions. Approval applies to a specific version, and Packaging can add documentation, a manifest and a summary.

[contracts.mjs](server/contracts.mjs) 校验计划和产物。返工、任务变化或输入路径变化都可能触发下游重新执行。复用文件前须通过 SHA-256 校验。并行修改会分别保留版本。验收结论绑定具体版本，文件整理可另加说明、清单和摘要。

The [JSON parser](server/model-json.mjs) first tries standard JSON. On failure it can escape literal line breaks, carriage returns and tabs inside strings. Truncated output, missing quotes and schema violations still fail validation.

[JSON 解析器](server/model-json.mjs) 优先按标准 JSON 解析。失败时可以转义字符串内未转义的换行符、回车符和制表符。内容截断、缺少引号或结构不符合要求时，校验仍会失败。

[files.mjs](server/files.mjs) restricts paths, reserved device names, links and overwrites. Built-in tools read authorized text and stage structured file outputs. JavaScript syntax checks pass source to `node --check` on standard input, allow five seconds per file and stop on cancellation. These checks do not run generated applications, shell commands or dependency installers. Verify behavior separately and compare model-reported test results with the logs.

[files.mjs](server/files.mjs) 限制文件路径、保留设备名、链接和覆盖操作。内置工具读取授权文本，并按结构化输出暂存文件。JavaScript 语法检查通过标准输入向 `node --check` 传递源码，每个文件限时 5 秒，取消任务时同步停止。语法检查不会运行生成的应用、命令或依赖安装脚本。请另行验证实际行为，并结合日志核对模型给出的测试结果。

The original [group chat engine](group-chat-engine.mjs), [storage module](group-chat-storage.mjs) and [tests](tests/group-chat.test.mjs) remain in the repository. The canvas reuses `createRunId` and `detectDependencyCycles`, and follows the same serialized write pattern. Broadcasting, mentions, chat history and legacy round control stay separate from workflow execution.

仓库保留原有的[群聊引擎](group-chat-engine.mjs)、[存储模块](group-chat-storage.mjs)和[测试](tests/group-chat.test.mjs)。画布复用 `createRunId` 和 `detectDependencyCycles`，并沿用串行写入方式。群聊广播、成员互相点名、聊天历史和旧版轮次控制与工作流执行相互隔离。

## Development and checks · 开发与检查

The project has been tested on Windows with Node.js 24.22.1, npm 11 and Chrome. Node.js loads the shared TypeScript validation module directly using type stripping. Run all four checks from the project root with `npm run check`, or run them individually.

项目已在 Windows、Node.js 24.22.1、npm 11 和 Chrome 环境下验证。Node.js 通过类型擦除直接加载共享的 TypeScript 校验模块。在项目根目录运行 `npm run check` 可执行全部四项检查，也可逐项运行。

```powershell
npm run typecheck
npm test
npm run build
npm run e2e
```

Type checking covers the frontend and shared modules. Node tests cover scheduling, permissions, storage, the API, model adapters and the original group chat engine. Simulated clients exercise concurrent sessions, cancellation, disconnections and rejection of reused session IDs.

类型检查覆盖前端与共享模块。Node 测试覆盖调度、权限、存储、API、模型适配器和原有群聊引擎。模拟客户端用于验证并发会话隔离、取消、断连以及拒绝复用会话 ID 的行为。

Browser tests use `playwright-core` with a local Chrome or Edge installation. Set `CHROME_PATH` to override the executable. Tests use a temporary workspace and a random port to exercise canvas editing, refresh, import and export, cancellation, retries and ZIP delivery. Screenshots go to `.work/`.

浏览器测试通过 `playwright-core` 使用本机 Chrome 或 Edge，可通过 `CHROME_PATH` 指定可执行文件。测试在临时工作区和随机端口上验证画布编辑、刷新、导入导出、取消、重试和 ZIP 交付。截图保存在 `.work/`。

The optional Windows check `node tests/local-smoke.mjs` ([source](tests/local-smoke.mjs)) checks installed clients and node assignments without submitting model tasks. It expects all four clients and still looks for the older status label `可用`. The current UI shows `已连接`, so check the connection panel if that assertion times out.

Windows 可选检查命令 `node tests/local-smoke.mjs`（[脚本](tests/local-smoke.mjs)） 用于检查本机客户端和节点绑定，不提交模型任务。它要求四个客户端都可用，目前仍检查旧版状态文字 `可用`。当前界面显示 `已连接`，如果这一步超时，请对照连接面板确认状态。

To rebuild the Windows launcher and multi-size icon, run the command below. The [launcher source](launcher/NCAGT.cs) and [build script](launcher/build.ps1) use the project’s [PNG logo](public/ncagt.png) to produce [ncagt.ico](public/ncagt.ico) and `NCAGT.exe`.

如需重新生成 Windows 启动器和多尺寸图标，请执行以下命令。[启动器源码](launcher/NCAGT.cs)和[构建脚本](launcher/build.ps1)使用项目的 [PNG 图标](public/ncagt.png) 生成 [ncagt.ico](public/ncagt.ico) 和 `NCAGT.exe`。

```powershell
powershell -NoProfile -File .\launcher\build.ps1
```
