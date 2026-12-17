[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$scriptPath = Join-Path $PSScriptRoot "Invoke-CtestWeComReport.ps1"
$registerPath = Join-Path $PSScriptRoot "Register-CtestWeComTask.ps1"

function Assert-True {
    param(
        [bool]$Condition,
        [string]$Message
    )
    if (-not $Condition) {
        throw "测试失败：$Message"
    }
}

foreach ($path in @($scriptPath, $registerPath, (Join-Path $PSScriptRoot "Invoke-CtestBrowserReport.ps1"))) {
    $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errors) | Out-Null
    Assert-True ($errors.Count -eq 0) "PowerShell语法错误：$path"
}

$testDirectory = Join-Path ([IO.Path]::GetTempPath()) ("ctest-wecom-test-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $testDirectory | Out-Null
try {
    $fixture = @'
{
  "status": 0,
  "data": [
    {
      "id": "round-1",
      "name": "【SIT】离线活动",
      "stage": {"name": "测试执行"},
      "result": {
        "success": {"total": 3},
        "fail": {"total": 1},
        "blocking": {"total": 2},
        "noExec": {"total": 4}
      }
    },
    {
      "id": "round-self-test",
      "name": "研发自测-应排除",
      "result": {"success": {"total": 999}}
    },
    {
      "id": "round-lowercase",
      "name": "【sIt】零用例活动",
      "result": {
        "success": {"total": 0}, "fail": {"total": 0},
        "blocking": {"total": 0}, "noExec": {"total": 0}
      }
    }
  ]
}
'@
    $fixturePath = Join-Path $testDirectory "response.json"
    Set-Content -LiteralPath $fixturePath -Value $fixture -Encoding UTF8

    $config = @'
{
  "taskId": "offline-task",
  "taskName": "离线测试",
  "baseUrl": "https://invalid.example",
  "projectId": "aiops",
  "tenantId": "Canway",
  "stateFile": "state.json",
  "logFile": "test.log"
}
'@
    $configPath = Join-Path $testDirectory "config.json"
    Set-Content -LiteralPath $configPath -Value $config -Encoding UTF8

    if ($PSVersionTable.PSEdition -eq "Core") {
        $powershell = Join-Path $PSHOME "pwsh.exe"
    } else {
        $powershell = Join-Path $PSHOME "powershell.exe"
    }
    $output = & $powershell -NoProfile -ExecutionPolicy Bypass -File $scriptPath -ConfigFile $configPath -ResponseFile $fixturePath -DryRun 2>&1 | Out-String
    Assert-True ($LASTEXITCODE -eq 0) "离线试运行退出码不是0：$output"
    Assert-True ($output.Contains("用例 10 条")) "日报没有正确计算用例总数：$output"
    Assert-True ($output.Contains("成功 3 | 失败 1 | 阻塞 2 | 未执行 4")) "日报没有正确输出状态统计：$output"
    Assert-True ($output.Contains("未发送企业微信，也未更新快照")) "DryRun意外产生副作用：$output"
    Assert-True (-not $output.Contains("昨日变化")) "日报不应包含昨日变化：$output"
    Assert-True (-not $output.Contains("<font")) "日报不应包含字体颜色标签：$output"
    Assert-True (-not $output.Contains("研发自测-应排除")) "日报不应包含非SIT活动：$output"
    Assert-True ($output.Contains("【sIt】零用例活动")) "SIT前缀应忽略英文大小写：$output"
    Assert-True ($output.Contains("执行率0.0%")) "零分母应显示0.0%：$output"
    Assert-True ($output.Contains("执行率 60.0%")) "执行率应纳入失败和阻塞：$output"
    Assert-True ($output.Contains("已执行通过率 50.0%")) "已执行通过率计算错误：$output"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $testDirectory "state.json"))) "DryRun不应写入状态快照。"

    $defaultScriptPath = Join-Path $testDirectory "Invoke-CtestWeComReport.ps1"
    Copy-Item -LiteralPath $scriptPath -Destination $defaultScriptPath
    $output = & $powershell -NoProfile -ExecutionPolicy Bypass -File $defaultScriptPath -ResponseFile $fixturePath -DryRun 2>&1 | Out-String
    Assert-True ($LASTEXITCODE -eq 0) "未传ConfigFile时应从脚本目录加载配置：$output"
    Assert-True ($output.Contains("用例 10 条")) "默认配置模式应生成预览：$output"

    $statePath = Join-Path $testDirectory "state.json"
    $savedState = '{"taskId":"offline-task","rounds":[]}'
    Set-Content -LiteralPath $statePath -Value $savedState -Encoding UTF8 -NoNewline
    $stateBefore = [IO.File]::ReadAllText($statePath)
    $output = & $powershell -NoProfile -ExecutionPolicy Bypass -File $scriptPath -ConfigFile $configPath -ResponseFile $fixturePath -DryRun 2>&1 | Out-String
    Assert-True ($LASTEXITCODE -eq 0) "已有快照时的DryRun应成功：$output"
    Assert-True ([IO.File]::ReadAllText($statePath) -eq $stateBefore) "DryRun不应改变已有快照。"

    $noSit = '{"status":0,"data":[{"id":"self","name":"研发自测","result":{}}]}'
    Set-Content -LiteralPath $fixturePath -Value $noSit -Encoding UTF8
    $output = & $powershell -NoProfile -ExecutionPolicy Bypass -File $scriptPath -ConfigFile $configPath -ResponseFile $fixturePath -DryRun 2>&1 | Out-String
    Assert-True ($LASTEXITCODE -eq 1) "没有SIT活动时应失败停止。"
    Assert-True ($output.Contains("0个【SIT】测试活动")) "没有SIT活动时应给出明确提示：$output"
    Assert-True ([IO.File]::ReadAllText($statePath) -eq $stateBefore) "无SIT活动时不应改变已有快照。"

    Write-Host "CTest企业微信日报离线测试通过。"
} finally {
    $resolvedTestDirectory = [IO.Path]::GetFullPath($testDirectory)
    $temporaryPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([char[]]"\/") + [IO.Path]::DirectorySeparatorChar
    if (-not $resolvedTestDirectory.StartsWith($temporaryPrefix, [StringComparison]::OrdinalIgnoreCase) -or
        (Split-Path -Leaf $resolvedTestDirectory) -notmatch '^ctest-wecom-test-[0-9a-f]{32}$') {
        throw "测试临时目录未通过安全校验，已停止自动清理。"
    }
    Remove-Item -LiteralPath $resolvedTestDirectory -Recurse -Force -ErrorAction SilentlyContinue
}


