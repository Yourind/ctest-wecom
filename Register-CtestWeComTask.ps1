[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$ConfigFile,

    [Parameter(Mandatory = $false)]
    [string]$TaskName = "CTest WeCom Daily Report",

    [Parameter(Mandatory = $false)]
    [ValidatePattern('^([01]\d|2[0-3]):[0-5]\d$')]
    [string]$At = "19:30",

    [Parameter(Mandatory = $false)]
    [switch]$Unregister
)

$ErrorActionPreference = "Stop"

if ($Unregister) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "已删除Windows任务计划：$TaskName"
    exit 0
}

if ([string]::IsNullOrWhiteSpace($ConfigFile)) {
    $ConfigFile = Join-Path $PSScriptRoot "config.json"
}

if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) {
    throw "配置文件不存在：$ConfigFile"
}

$scriptPath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "Invoke-CtestBrowserReport.ps1")).Path
$configPath = (Resolve-Path -LiteralPath $ConfigFile).Path
$powershellPath = (Get-Command powershell.exe -ErrorAction Stop).Source

$argument = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -ConfigFile "{1}" -Send' -f $scriptPath, $configPath
$action = New-ScheduledTaskAction -Execute $powershellPath -Argument $argument -WorkingDirectory (Split-Path -Parent $scriptPath)
$trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]::ParseExact($At, "HH:mm", [Globalization.CultureInfo]::InvariantCulture))
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
$settings.Enabled = $false
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "通过独立 Playwright 浏览器会话读取 CTest 测试活动统计并推送企业微信。首次登录和会话过期后需要手动登录。" -Force | Out-Null
Write-Host "已注册 Windows 任务计划：$TaskName，每天 $At，当前保持禁用。"
Write-Host "注意：依赖当前用户登录 Windows，且独立浏览器中的 CTest 登录会话有效。启用任务需另行明确操作。"
