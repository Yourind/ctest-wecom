# CTest 企业微信日报

从 CTest 读取测试活动统计，生成企业微信 Markdown 日报。推荐入口是 `Invoke-CtestBrowserReport.ps1`：它用独立的 Playwright 浏览器配置复用 CTest 登录会话，采集统计后再交给 `Invoke-CtestWeComReport.ps1` 生成日报。

只统计名称以 `【SIT】` 开头的活动（不区分大小写）。当前处于原型验证阶段。Windows 定时任务默认每天 **19:30**，注册后保持**禁用**。

## 工作方式

1. `Invoke-CtestBrowserReport.ps1` 调用 `Collect-CtestRounds.mjs`。
2. 采集器启动独立浏览器配置，打开 CTest 执行页，在同源页面里调用只读统计接口。浏览器自动携带已保存的登录会话，脚本不读取、不导出 Cookie。
3. 采集结果写入系统临时目录中的响应文件。
4. `Invoke-CtestWeComReport.ps1` 通过 `-ResponseFile` 读取这份响应，筛选 `【SIT】` 活动并生成日报。
5. 默认只预览。只有显式 `-Send` 时才读取 `wecom-webhook.txt` 并发送到企业微信。成功发送后才更新 `state.json`。
6. 临时响应目录在结束后清理。

只调用前端当前使用的只读统计接口，不触发测试执行，也不修改 CTest 数据：

```text
POST /ms/ctest/api/user/case_exec/round/list/{taskId}
```

该接口属于平台内部接口，平台升级后可能需要调整。

原来的 `Invoke-CtestWeComReport.ps1` 仍可作为手动 Cookie 回退入口，见下文。

## 环境要求

- Windows
- Node.js 22 或更高版本
- Windows PowerShell 5.1 或 PowerShell 7
- Microsoft Edge（示例配置使用本机已安装的 Edge，不必另下浏览器）
- 能访问 CTest 的网络，以及可用的公司 SSO 登录

如果 `browser.channel` 省略，采集器改用 Playwright 自带的 Chromium，需要先执行 `npm run browser:install`。

手动 Cookie 回退还需要 Windows 自带的 `curl.exe`。

## 安装

在项目目录执行：

```powershell
npm ci
```

`npm ci` 按 `package-lock.json` 安装依赖。也可以使用 `npm install`。

## 配置

首次部署、目录里还没有 `config.json` 时，复制示例配置：

```powershell
Copy-Item .\config.example.json .\config.json
```

如果本机已经有 `config.json`，保留它，不要覆盖。

`config.example.json` 的字段如下：

| 字段 | 作用 | 默认值 |
| --- | --- | --- |
| `taskId` | CTest 任务 ID，必填 | 无 |
| `taskName` | 日报标题里的任务名 | 未填写时使用 `taskId` |
| `baseUrl` | CTest 站点地址，必须是不带账号、路径或查询参数的 HTTPS 地址；本机回环地址可以使用 HTTP | `https://devops.cwoa.net` |
| `projectId` | 请求头中的项目 ID | `aiops` |
| `tenantId` | 请求头中的租户 ID | `Canway` |
| `cookieFile` | 手动 Cookie 回退使用的 Cookie 文件 | `cookie.txt` |
| `webhookFile` | 企业微信群机器人地址文件 | `wecom-webhook.txt` |
| `stateFile` | 上次成功发送后的活动快照 | `state.json` |
| `logFile` | 运行日志 | `ctest-wecom.log` |
| `onlyOnChange` | 为 `true` 时，统计与上次快照一致则跳过发送 | `false` |
| `browser.channel` | `msedge` 或 `chrome`；省略时使用 Playwright Chromium | 示例为 `msedge` |
| `browser.profileDirectory` | 独立浏览器配置目录 | `%LOCALAPPDATA%\ctest-wecom\browser-profile` |
| `browser.headless` | 日常采集是否隐藏浏览器窗口。登录时始终显示窗口 | `true` |
| `browser.timeoutSeconds` | 导航和单次采集请求超时，整数，范围 1 到 300 | `60` |
| `browser.loginTimeoutSeconds` | 等待手动登录的总时限，整数，范围 1 到 3600 | `600` |

浏览器配置示例：

```json
"browser": {
  "channel": "msedge",
  "profileDirectory": "%LOCALAPPDATA%\\ctest-wecom\\browser-profile",
  "headless": true,
  "timeoutSeconds": 60,
  "loginTimeoutSeconds": 600
}
```

`profileDirectory` 支持 `%环境变量%`。相对路径以配置文件所在目录为基准。始终使用同一个独立目录，不要指向日常 Chrome 或 Edge 的 `User Data`。该目录包含登录凭证，只供当前 Windows 用户使用，不要上传、共享或放入 Git。

浏览器方案不读取 `cookie.txt`。

发送日报前，把企业微信群机器人地址单独写入 `wecom-webhook.txt`。文件可以是一行完整地址，也可以写成 `Webhook: <地址>`。不要把 Webhook 写进配置正文、脚本、命令行或聊天。

这些本地文件已被 `.gitignore` 排除，不要提交：`config.json`、`cookie.txt`、`wecom-webhook.txt`、`state.json`、`*.log`、`node_modules/`、浏览器配置目录。

## 首次登录与重新登录

```powershell
.\Invoke-CtestBrowserReport.ps1 -Login
```

在打开的专用浏览器中自行完成公司 SSO 登录。登录入口会轮询 CTest 只读统计接口；验证成功后自动关闭浏览器并退出。这一步**不生成或发送日报，也不更新快照**。不需要向脚本提供账号密码，也不需要复制 Cookie。

持久化目录只能复用仍然有效的登录态。会话 Cookie、SSO 服务端有效期和企业策略都可能导致之后需要重新登录。首次登录后，立刻运行一次下面的预览，确认关闭并重新启动浏览器后仍能采集。

指定其他配置文件：

```powershell
.\Invoke-CtestBrowserReport.ps1 -ConfigFile .\config.json -Login
```

## 预览日报

不指定模式时默认只预览，等同于显式 `-DryRun`：

```powershell
.\Invoke-CtestBrowserReport.ps1
.\Invoke-CtestBrowserReport.ps1 -DryRun
```

预览会采集并输出日报，但不会发送企业微信，也不会更新 `state.json`。日志仍会写入。

## 手动发送

只有明确要发送时才使用：

```powershell
.\Invoke-CtestBrowserReport.ps1 -Send
```

发送前需要准备好 `wecom-webhook.txt`。发送成功后才会更新 `state.json`。

`-Login`、`-Send` 和 `-DryRun` 只能选一个。同时指定多个会直接失败，不会开始采集。

`-ConfigFile` 可以和上述任一模式一起使用。省略时读取脚本所在目录下的 `config.json`。

## 日报口径

- 仅纳入名称以 `【SIT】` 开头的活动，英文大小写不敏感。研发自测等其他活动全部排除。
- 用例总数 = 成功 + 失败 + 阻塞 + 未执行。
- 执行数 = 成功 + 失败 + 阻塞。
- 执行率 = 执行数 / 用例总数。
- 已执行通过率 = 成功数 / 执行数。
- 分母为零时显示 `0.0%`。
- 不展示昨日变化，不使用字体颜色标签。
- 如果有活动已延期，日报末尾用普通文字提示关注计划日期。
- 如果筛选后没有任何 `【SIT】` 活动，本次失败，停止推送，并保留旧快照。

`onlyOnChange` 为 `true` 时，按活动 ID 以及成功、失败、阻塞、未执行计数与上次快照比较。名称或延期状态变化不会单独触发推送。数据一致时跳过发送。该判断只在真正发送时生效，预览不受影响。

## 失败时的行为

登录跳转、HTTP 401、业务状态 401、HTTP 403、无效响应或采集超时会使本次流程失败，停止推送并保留旧快照。需要重新登录时，按提示运行 `-Login`。脚本不会自动发送登录提醒。

页面刚启动时，CTest 可能短暂返回 HTTP 417。采集器对此最多重试 3 次，等待时间依次增加，并且仍受总超时约束。持续失败则停止，不生成或发送日报。HTTP 错误只显示状态码，不输出服务端响应正文。

同一个浏览器配置不能被多个登录或采集进程同时使用。如果提示配置正在使用，先关闭本项目的登录或采集进程。如果上次异常退出留下了 `.ctest-wecom.lock.recovery`，确认相关进程都已退出后，再手动删除独立浏览器目录中的这个恢复锁文件，然后重试。

采集器的退出码：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `2` | 需要重新登录，或没有访问权限 |
| `4` | 网络失败、请求超时或接口返回了其他 HTTP 错误 |
| `1` | 其他失败，例如参数、配置、浏览器启动或输出文件问题 |

包装脚本会把采集器或日报脚本的退出码传出去。

## 命令参数

### `Invoke-CtestBrowserReport.ps1`

日常使用的入口。

| 参数 | 说明 |
| --- | --- |
| `-ConfigFile` | 配置文件路径。省略时使用脚本目录下的 `config.json` |
| `-Login` | 打开独立浏览器，等待手动登录并验证会话 |
| `-DryRun` | 采集并预览日报，不发送，不更新快照 |
| `-Send` | 采集并发送日报。成功后更新快照 |
| 不指定模式 | 与 `-DryRun` 相同，只预览 |

### `Invoke-CtestWeComReport.ps1`

生成日报。浏览器入口会在内部调用它。也可以单独作为手动 Cookie 回退。

| 参数 | 说明 |
| --- | --- |
| `-ConfigFile` | 配置文件路径。省略时使用脚本目录下的 `config.json` |
| `-DryRun` | 只预览，不读取 Webhook，不发送，不更新快照 |
| `-ResponseFile` | 使用已保存的接口响应，不访问 CTest，也不读取 Cookie |

注意：单独运行这个脚本且**不带** `-DryRun`、也不走浏览器包装入口时，会读取 `cookie.txt` 并发送企业微信。

### `Register-CtestWeComTask.ps1`

注册或删除 Windows 定时任务。

| 参数 | 说明 |
| --- | --- |
| `-ConfigFile` | 定时任务使用的配置文件。省略时使用脚本目录下的 `config.json` |
| `-TaskName` | 任务名称，默认 `CTest WeCom Daily Report` |
| `-At` | 每天执行时间，格式 `HH:mm`，默认 `19:30` |
| `-Unregister` | 删除指定名称的任务 |

### `Collect-CtestRounds.mjs`

由包装脚本调用，一般不必直接运行。

```powershell
node .\Collect-CtestRounds.mjs --config .\config.json --login
node .\Collect-CtestRounds.mjs --config .\config.json --output .\response.json
```

必须指定 `--config`，并且在 `--login` 与 `--output` 之间只选一个。输出文件如果已经存在，采集会失败，不会覆盖。

## Windows 定时任务

注册脚本默认每天 19:30，并把任务保持为禁用。任务动作是：

```text
powershell.exe -File Invoke-CtestBrowserReport.ps1 -ConfigFile <配置文件> -Send
```

也就是说，任务一旦启用，会按计划发送日报，而不是只预览。

```powershell
.\Register-CtestWeComTask.ps1 -At 19:30
Get-ScheduledTask -TaskName "CTest WeCom Daily Report"
```

可以改时间和任务名：

```powershell
.\Register-CtestWeComTask.ps1 -TaskName "CTest WeCom Daily Report" -At 19:30 -ConfigFile .\config.json
```

任务以当前 Windows 用户身份运行，要求该用户处于交互登录状态，权限为普通权限。错过的启动会在可用时补跑。允许在电池供电时启动，切换到电池时不会停止。单次执行时限为 10 分钟。

运行依赖当前 Windows 用户已登录、电脑开机、网络可用，以及独立浏览器中的 CTest 登录会话仍然有效。不要在登录验证时启用或触发定时任务。只有以后明确决定启用时，才打开这个任务。

删除任务：

```powershell
.\Register-CtestWeComTask.ps1 -TaskName "CTest WeCom Daily Report" -Unregister
```

## 测试

离线测试不访问 DevOps，也不发送企业微信：

```powershell
npm test
.\Test-CtestBrowserReport.ps1
.\Test-CtestWeComReport.ps1
```

- `npm test` 运行 `test/*.test.mjs`，检查采集器的参数、配置和响应处理。
- `Test-CtestBrowserReport.ps1` 用模拟的采集器和日报脚本，检查默认预览、`-Login`、`-Send`、模式冲突、失败退出码和临时目录清理。
- `Test-CtestWeComReport.ps1` 用固定响应检查 PowerShell 语法、`【SIT】` 筛选、统计口径，以及预览不写快照。

本地真实浏览器集成测试使用临时浏览器配置和本机 HTTP 模拟站点，验证 HttpOnly 会话在关闭后仍能复用、PowerShell 默认只预览，以及认证失效时停止。它不接触真实 CTest 或企业微信：

```powershell
npm run test:browser
```

## 手动 Cookie 回退

如果暂时不用浏览器登录，可以继续使用原来的 Cookie 入口。把有效 Cookie 写入 `cookie.txt`。文件应是一行完整 Cookie，也可以写成 `Cookie: <内容>`。

预览：

```powershell
.\Invoke-CtestWeComReport.ps1 -ConfigFile .\config.json -DryRun
```

这个脚本不带 `-DryRun` 时会发送。日常请使用默认只预览的 `Invoke-CtestBrowserReport.ps1`。

`-ResponseFile` 用于离线测试，也用于浏览器采集器和日报脚本之间的衔接。不要把固定响应文件配置到定时任务中。

## 文件说明

| 文件 | 说明 |
| --- | --- |
| `Invoke-CtestBrowserReport.ps1` | 日常入口：登录、预览或发送 |
| `Collect-CtestRounds.mjs` | 用独立浏览器采集 CTest 活动统计 |
| `Invoke-CtestWeComReport.ps1` | 筛选 `【SIT】` 活动、生成日报、按需发送并更新快照 |
| `Register-CtestWeComTask.ps1` | 注册或删除 Windows 定时任务 |
| `config.example.json` | 配置示例。复制为 `config.json` 后按环境修改 |
| `config.json` | 本机配置，不提交 |
| `wecom-webhook.txt` | 企业微信群机器人地址，不提交 |
| `cookie.txt` | 手动 Cookie 回退使用，不提交 |
| `state.json` | 上次成功发送后的快照，运行时生成，不提交 |
| `ctest-wecom.log` | 运行日志，不提交 |
| `package.json` / `package-lock.json` | Node.js 依赖和测试命令 |
| `Test-CtestBrowserReport.ps1` | 浏览器包装脚本的离线测试 |
| `Test-CtestWeComReport.ps1` | 日报脚本的离线测试 |
| `test/browser-collector.test.mjs` | 采集器单元测试 |
| `test/browser-local.integration.mjs` | 本地浏览器集成测试 |
