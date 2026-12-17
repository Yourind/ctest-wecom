# CTest 企业微信日报

通过独立的 Playwright 浏览器配置复用 CTest 登录会话，采集测试活动统计，再交给 PowerShell 生成日报。只统计名称以 `【SIT】` 开头的活动（不区分大小写）。当前处于原型验证阶段；Windows 定时任务为每天 **19:30**，保持**禁用**。

## 安装与配置

需要 Node.js 22 或以上、Windows PowerShell 5.1 或 PowerShell 7，以及 Microsoft Edge。本机配置使用 Playwright 驱动已安装的 Edge，无需另行下载浏览器。在本目录执行：

```powershell
npm ci
```

首次部署、尚无 `config.json` 时，复制 `config.example.json` 为 `config.json`。保留本机已有配置，勿覆盖。任务、项目和租户信息沿用现有字段，浏览器配置为：

```json
"browser": {
  "channel": "msedge",
  "profileDirectory": "%LOCALAPPDATA%\\ctest-wecom\\browser-profile",
  "headless": true,
  "timeoutSeconds": 60,
  "loginTimeoutSeconds": 600
}
```

`profileDirectory` 支持 `%环境变量%`，相对路径以配置文件目录为基准。始终使用同一个独立目录，不使用日常 Chrome / Edge 的用户数据目录。该目录包含登录凭证，只供当前 Windows 用户使用；不要上传、共享或放入 Git。浏览器方案不读取原来的 `cookie.txt`。

`channel` 可选 `msedge` 或 `chrome`，使用本机相应浏览器。如省略此字段，改用 Playwright Chromium，需先运行 `npm run browser:install`。`headless` 控制日常采集是否隐藏浏览器窗口；首次登录始终显示窗口。`timeoutSeconds` 是导航和单次采集请求超时，`loginTimeoutSeconds` 是等待手动登录的总时限。

## 首次登录与重新登录

```powershell
.\Invoke-CtestBrowserReport.ps1 -Login
```

在打开的专用浏览器中自行完成公司 SSO 登录。登录入口会轮询 CTest 只读统计接口；验证成功后自动关闭浏览器并退出，**不生成或发送日报，不更新快照**。无需向脚本提供账号密码，也不用复制 Cookie。

持久化目录只能复用仍然有效的登录态。会话 Cookie、SSO 服务端有效期和企业策略都可能导致重启后需要重新登录，不能保证永久免登录。首次登录后应立刻运行一次下面的 DryRun，验证关闭并重新启动浏览器后仍能采集。

## 预览日报与手动发送

默认只预览，等同于显式 `-DryRun`：

```powershell
.\Invoke-CtestBrowserReport.ps1 -DryRun
```

采集器启动同一个浏览器配置，进入 CTest，在同源页面里调用 `fetch`，由浏览器自动携带会话。接口响应只写入随机临时目录，交给原日报脚本的 `-ResponseFile` 处理；结束后清理。日志和命令行不包含 Cookie、Webhook 或浏览器会话内容。

**只有用户明确要求发送时**，才使用：

```powershell
.\Invoke-CtestBrowserReport.ps1 -Send
```

发送入口从独立的 `wecom-webhook.txt` 读取群机器人地址。请勿将 Webhook 写入配置正文、脚本、命令行或聊天。成功发送后才更新 `state.json`；DryRun 只记录日志，不更新快照。

登录跳转、HTTP / 业务 401、无效响应或采集超时会使本次流程失败，停止推送并保留旧快照。按提示重新运行 `-Login`；不会自动发送登录提醒。同一个浏览器配置不能被多个采集进程同时使用。

页面刚启动时，CTest 可能短暂返回 HTTP 417；采集器对此最多重试 3 次，仍受采集总超时约束。持续失败则停止，不生成或发送日报。HTTP 错误只显示状态码，不输出服务端响应正文。

## 日报口径

- 仅纳入 `【SIT】` 前缀活动，研发自测等其他活动全部排除。
- 执行数 = 成功 + 失败 + 阻塞。
- 执行率 = 执行数 / 用例总数；已执行通过率 = 成功数 / 执行数。分母为零时显示 `0.0%`。
- 不展示昨日变化，不使用字体颜色标签，延期提示使用普通文字。
- `onlyOnChange` 默认 `false`。设为 `true` 时，按活动 ID 及成功、失败、阻塞、未执行计数比较上次快照；名称或延期状态的变化不单独触发推送。

只调用前端当前使用的只读统计接口，不触发测试执行或修改 CTest 数据：

```text
POST /ms/ctest/api/user/case_exec/round/list/{taskId}
```

接口属于平台内部接口；平台升级后可能需要调整。用户客户端上的浏览器实际执行请求。

## Windows 定时任务

注册脚本默认每天 19:30，并将任务保持为禁用；任务动作指向浏览器包装入口。仅在以后明确授权启用后，任务才会按计划发送。

```powershell
.\Register-CtestWeComTask.ps1 -At 19:30
Get-ScheduledTask -TaskName "CTest WeCom Daily Report"
```

运行依赖当前 Windows 用户登录、电脑开机、网络和有效的 CTest 会话。不要在登录验证时启用或触发定时任务。

删除任务：

```powershell
.\Register-CtestWeComTask.ps1 -TaskName "CTest WeCom Daily Report" -Unregister
```

## 测试与手动 Cookie 回退

离线测试不访问 DevOps，也不发送企业微信：

```powershell
npm test
.\Test-CtestBrowserReport.ps1
.\Test-CtestWeComReport.ps1
```

本地真实浏览器集成测试使用临时 profile 和本机 HTTP 模拟站点，验证 HttpOnly 会话跨关闭复用、PowerShell 默认预览和认证失效停止，不接触真实 CTest 或企业微信：

```powershell
npm run test:browser
```

保留原手动 Cookie 入口作为回退；独立 `cookie.txt` 中的 Cookie 必须有效。预览命令为：

```powershell
.\Invoke-CtestWeComReport.ps1 -ConfigFile .\config.json -DryRun
```

注意原脚本不带 `-DryRun` 会发送；日常使用默认预览的 `Invoke-CtestBrowserReport.ps1`。原脚本的 `-ResponseFile` 也继续用于离线测试和新浏览器采集器的衔接，不把固定响应文件配置到定时任务中。
