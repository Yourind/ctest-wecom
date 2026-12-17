[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$ConfigFile,

    [Parameter(Mandatory = $false)]
    [switch]$Login,

    [Parameter(Mandatory = $false)]
    [switch]$Send,

    [Parameter(Mandatory = $false)]
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$exitCode = 1
$temporaryDirectory = $null

try {
    if ([string]::IsNullOrWhiteSpace($ConfigFile)) {
        $ConfigFile = Join-Path $PSScriptRoot "config.json"
    }
    $modeCount = [int][bool]$Login + [int][bool]$Send + [int][bool]$DryRun
    if ($modeCount -gt 1) {
        throw "-Login、-Send 和 -DryRun 只能选择一个；不指定时默认只预览日报。"
    }
    if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) {
        throw "配置文件不存在：$ConfigFile"
    }
    $configPath = (Resolve-Path -LiteralPath $ConfigFile).Path
    $collectorPath = Join-Path $PSScriptRoot "Collect-CtestRounds.mjs"
    if (-not (Test-Path -LiteralPath $collectorPath -PathType Leaf)) {
        throw "未找到浏览器采集脚本 Collect-CtestRounds.mjs。"
    }
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) {
        throw "未找到 Node.js，请先安装 Node.js，再在项目目录执行 npm install。"
    }

    if ($Login) {
        # 登录入口不调用日报脚本，也不读取 Webhook 或状态快照。
        & $node.Source $collectorPath --config $configPath --login
        $exitCode = $LASTEXITCODE
    } else {
        $reportPath = Join-Path $PSScriptRoot "Invoke-CtestWeComReport.ps1"
        if (-not (Test-Path -LiteralPath $reportPath -PathType Leaf)) {
            throw "未找到日报处理脚本 Invoke-CtestWeComReport.ps1。"
        }
        $temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
        $temporaryDirectory = Join-Path $temporaryRoot ("ctest-wecom-browser-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $temporaryDirectory -ErrorAction Stop | Out-Null
        $responsePath = Join-Path $temporaryDirectory "response.json"

        & $node.Source $collectorPath --config $configPath --output $responsePath
        $exitCode = $LASTEXITCODE
        if ($exitCode -eq 0) {
            if (-not (Test-Path -LiteralPath $responsePath -PathType Leaf)) {
                throw "浏览器采集未生成响应文件，已停止日报处理。"
            }
            if ($PSVersionTable.PSEdition -eq "Core") {
                $powershellPath = Join-Path $PSHOME "pwsh.exe"
            } else {
                $powershellPath = Join-Path $PSHOME "powershell.exe"
            }
            $reportArguments = @(
                "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $reportPath,
                "-ConfigFile", $configPath, "-ResponseFile", $responsePath
            )
            if (-not $Send) {
                $reportArguments += "-DryRun"
            }
            # 独立进程确保旧脚本的 exit 不会跳过本脚本 finally 中的清理。
            & $powershellPath @reportArguments
            $exitCode = $LASTEXITCODE
        }
    }
} catch {
    if ($exitCode -eq 0) {
        $exitCode = 1
    }
    Write-Error ("浏览器日报执行失败：" + $_.Exception.Message) -ErrorAction Continue
} finally {
    if ($temporaryDirectory -and (Test-Path -LiteralPath $temporaryDirectory -PathType Container)) {
        # 递归清理前验证最终绝对路径在系统临时目录中，且名称由本次运行生成。
        $resolvedTemporaryDirectory = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $temporaryDirectory).Path)
        $temporaryPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([char[]]"\/") + [IO.Path]::DirectorySeparatorChar
        $isExpectedName = (Split-Path -Leaf $resolvedTemporaryDirectory) -match '^ctest-wecom-browser-[0-9a-f]{32}$'
        $isInsideTemporaryRoot = $resolvedTemporaryDirectory.StartsWith($temporaryPrefix, [StringComparison]::OrdinalIgnoreCase)
        $directoryItem = Get-Item -LiteralPath $resolvedTemporaryDirectory -Force
        $isReparsePoint = ($directoryItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
        if ($isExpectedName -and $isInsideTemporaryRoot -and -not $isReparsePoint) {
            Remove-Item -LiteralPath $resolvedTemporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
        } else {
            Write-Warning "临时目录未通过安全校验，已保留供手动检查。"
        }
    }
}

exit $exitCode
