[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$wrapperSource = Join-Path $PSScriptRoot "Invoke-CtestBrowserReport.ps1"
if (-not (Test-Path -LiteralPath $wrapperSource -PathType Leaf)) {
    throw "找不到 Invoke-CtestBrowserReport.ps1。"
}

function Assert-True {
    param(
        [bool]$Condition,
        [string]$Message
    )
    if (-not $Condition) {
        throw "测试失败：$Message"
    }
}

function Get-TestPowerShell {
    if ($PSVersionTable.PSEdition -eq "Core") {
        return (Join-Path $PSHOME "pwsh.exe")
    }
    return (Join-Path $PSHOME "powershell.exe")
}

function New-TestCase {
    $directory = Join-Path ([IO.Path]::GetTempPath()) ("ctest-browser-wrapper-test-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $directory | Out-Null
    Copy-Item -LiteralPath $wrapperSource -Destination (Join-Path $directory "Invoke-CtestBrowserReport.ps1")

    @'
{
  "taskId": "offline-task",
  "taskName": "离线测试",
  "baseUrl": "https://invalid.example",
  "projectId": "aiops",
  "tenantId": "Canway"
}
'@ | Set-Content -LiteralPath (Join-Path $directory "config.json") -Encoding UTF8

    @'
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const directory = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(directory, "collector.log"), JSON.stringify(args) + "\n");
if (process.env.CTEST_WRAPPER_TEST_COLLECTOR_FAIL === "1") {
  console.error("[AUTH_REQUIRED] safe authentication test message");
  process.exit(2);
}
const index = args.indexOf("--output");
if (index >= 0 && args[index + 1]) {
  fs.writeFileSync(args[index + 1], JSON.stringify({status: 0, data: [{id: "r1", name: "【SIT】测试活动", result: {success: {total: 1}, fail: {total: 0}, blocking: {total: 0}, noExec: {total: 0}}}]}));
}
'@ | Set-Content -LiteralPath (Join-Path $directory "Collect-CtestRounds.mjs") -Encoding UTF8

    @'
$args | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $PSScriptRoot "report.log") -Encoding UTF8
if ($env:CTEST_WRAPPER_TEST_REPORT_FAIL -eq "1") { exit 8 }
exit 0
'@ | Set-Content -LiteralPath (Join-Path $directory "Invoke-CtestWeComReport.ps1") -Encoding UTF8
    return $directory
}

function Invoke-WrapperCase {
    param(
        [string[]]$WrapperArguments,
        [int]$ExpectedExitCode,
        [bool]$ExpectReport,
        [bool]$ExpectDryRun,
        [bool]$ExpectLogin,
        [bool]$PassConfig = $true,
        [bool]$RelativeScript = $false
    )

    $directory = New-TestCase
    try {
        $powershell = Get-TestPowerShell
        # Windows PowerShell 5.1 会把被重定向的原生 stderr 转成错误记录；
        # 测试必须先保留进程退出码，再对其断言，不能被测试自身的 Stop 提前打断。
        $ErrorActionPreference = "Continue"
        $wrapperPath = if ($RelativeScript) { ".\Invoke-CtestBrowserReport.ps1" } else { Join-Path $directory "Invoke-CtestBrowserReport.ps1" }
        $scriptArguments = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $wrapperPath)
        if ($PassConfig) {
            $scriptArguments += @("-ConfigFile", (Join-Path $directory "config.json"))
        }
        $scriptArguments += $WrapperArguments
        Push-Location -LiteralPath $directory
        try {
            $output = & $powershell @scriptArguments 2>&1 | Out-String
            $actualExitCode = $LASTEXITCODE
        } finally {
            Pop-Location
        }
        $ErrorActionPreference = "Stop"
        Assert-True ($actualExitCode -eq $ExpectedExitCode) "退出码应为 $ExpectedExitCode，实际为 $actualExitCode。输出：$output"

        $collectorLog = Join-Path $directory "collector.log"
        Assert-True (Test-Path -LiteralPath $collectorLog) "采集器没有被调用。"
        $collectorArgs = Get-Content -LiteralPath $collectorLog -Raw -Encoding UTF8
        Assert-True (($collectorArgs.Contains('"--login"')) -eq $ExpectLogin) "登录参数传递不符合预期。"

        $reportLog = Join-Path $directory "report.log"
        $hasReport = Test-Path -LiteralPath $reportLog
        Assert-True ($hasReport -eq $ExpectReport) "日报脚本调用状态不符合预期。"
        if ($hasReport) {
            $reportArgs = Get-Content -LiteralPath $reportLog -Raw -Encoding UTF8
            Assert-True (($reportArgs.Contains('"-DryRun"')) -eq $ExpectDryRun) "-DryRun 的传递不符合预期。"
        }
        $parsedCollectorArgs = @($collectorArgs | ConvertFrom-Json)
        $outputIndex = [array]::IndexOf($parsedCollectorArgs, "--output")
        if ($outputIndex -ge 0) {
            $responseDirectory = Split-Path -Parent $parsedCollectorArgs[$outputIndex + 1]
            Assert-True (-not (Test-Path -LiteralPath $responseDirectory)) "包装脚本未清理本次响应临时目录。"
        }
    } finally {
        Remove-TestCase -Directory $directory
    }
}

function Remove-TestCase {
    param([string]$Directory)
    if (-not (Test-Path -LiteralPath $Directory)) {
        return
    }
    $resolved = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $Directory).Path)
    $temporaryPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([char[]]"\/") + [IO.Path]::DirectorySeparatorChar
    Assert-True ($resolved.StartsWith($temporaryPrefix, [StringComparison]::OrdinalIgnoreCase)) "测试目录不在临时目录中，已拒绝清理。"
    Assert-True ((Split-Path -Leaf $resolved) -match '^ctest-browser-wrapper-test-[0-9a-f]{32}$') "测试目录名不符合预期，已拒绝清理。"
    Assert-True (((Get-Item -LiteralPath $resolved -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) "测试目录是链接，已拒绝清理。"
    Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
}

try {
    # 未指定模式时是安全预览：采集并调用日报处理，但不发送。
    Invoke-WrapperCase -WrapperArguments @() -ExpectedExitCode 0 -ExpectReport $true -ExpectDryRun $true -ExpectLogin $false
    # Windows PowerShell 5.1 也必须支持不传 ConfigFile，由脚本主体补齐脚本目录下的 config.json。
    Invoke-WrapperCase -WrapperArguments @() -ExpectedExitCode 0 -ExpectReport $true -ExpectDryRun $true -ExpectLogin $false -PassConfig $false
    Invoke-WrapperCase -WrapperArguments @("-Login") -ExpectedExitCode 0 -ExpectReport $false -ExpectDryRun $false -ExpectLogin $true -PassConfig $false
    Invoke-WrapperCase -WrapperArguments @("-Login") -ExpectedExitCode 0 -ExpectReport $false -ExpectDryRun $false -ExpectLogin $true -PassConfig $false -RelativeScript $true
    # 只有明确 -Send 才省略 -DryRun；这里使用模拟日报脚本，绝不触碰真实Webhook。
    Invoke-WrapperCase -WrapperArguments @("-Send") -ExpectedExitCode 0 -ExpectReport $true -ExpectDryRun $false -ExpectLogin $false
    # -Login 只做浏览器登录，不调用日报处理。
    Invoke-WrapperCase -WrapperArguments @("-Login") -ExpectedExitCode 0 -ExpectReport $false -ExpectDryRun $false -ExpectLogin $true
    Invoke-WrapperCase -WrapperArguments @("-DryRun") -ExpectedExitCode 0 -ExpectReport $true -ExpectDryRun $true -ExpectLogin $false

    $oldFail = $env:CTEST_WRAPPER_TEST_COLLECTOR_FAIL
    try {
        $env:CTEST_WRAPPER_TEST_COLLECTOR_FAIL = "1"
        Invoke-WrapperCase -WrapperArguments @() -ExpectedExitCode 2 -ExpectReport $false -ExpectDryRun $false -ExpectLogin $false
    } finally {
        $env:CTEST_WRAPPER_TEST_COLLECTOR_FAIL = $oldFail
    }
    $oldReportFail = $env:CTEST_WRAPPER_TEST_REPORT_FAIL
    try {
        $env:CTEST_WRAPPER_TEST_REPORT_FAIL = "1"
        Invoke-WrapperCase -WrapperArguments @() -ExpectedExitCode 8 -ExpectReport $true -ExpectDryRun $true -ExpectLogin $false
    } finally {
        $env:CTEST_WRAPPER_TEST_REPORT_FAIL = $oldReportFail
    }

    $conflictDirectory = New-TestCase
    try {
        $powershell = Get-TestPowerShell
        $ErrorActionPreference = "Continue"
        $conflictOutput = & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $conflictDirectory "Invoke-CtestBrowserReport.ps1") -ConfigFile (Join-Path $conflictDirectory "config.json") -Login -Send 2>&1 | Out-String
        $conflictExitCode = $LASTEXITCODE
        $ErrorActionPreference = "Stop"
        Assert-True ($conflictExitCode -ne 0) "冲突模式未被拒绝：$conflictOutput"
        Assert-True (-not (Test-Path -LiteralPath (Join-Path $conflictDirectory "collector.log"))) "冲突模式仍然调用了采集器。"
    } finally {
        $ErrorActionPreference = "Stop"
        Remove-TestCase -Directory $conflictDirectory
    }

    Write-Host "CTest浏览器日报包装脚本离线测试通过。"
} finally {
    # 测试不创建浏览器配置，也不访问网络或读取项目凭证文件。
}
