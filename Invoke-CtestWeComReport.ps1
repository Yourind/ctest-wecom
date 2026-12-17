[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$ConfigFile,

    [Parameter(Mandatory = $false)]
    [switch]$DryRun,

    [Parameter(Mandatory = $false)]
    [string]$ResponseFile
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($ConfigFile)) {
    $ConfigFile = Join-Path $PSScriptRoot "config.json"
}

function Write-ReportLog {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Message,

        [Parameter(Mandatory = $false)]
        [string]$LogFile
    )

    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
    Write-Host $line
    if ($LogFile) {
        Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
    }
}

function Get-ConfigValue {
    param(
        [Parameter(Mandatory = $true)]
        [object]$Config,

        [Parameter(Mandatory = $true)]
        [string]$Name,

        [Parameter(Mandatory = $false)]
        [object]$DefaultValue
    )

    $property = $Config.PSObject.Properties[$Name]
    if ($property -and $null -ne $property.Value -and "$($property.Value)".Length -gt 0) {
        return $property.Value
    }
    return $DefaultValue
}

function Resolve-ConfigPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ConfigDirectory,

        [Parameter(Mandatory = $true)]
        [string]$PathValue
    )

    if ([IO.Path]::IsPathRooted($PathValue)) {
        return $PathValue
    }
    return (Join-Path $ConfigDirectory $PathValue)
}

function Read-SecretFile {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [Parameter(Mandatory = $true)]
        [string]$Description
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Description文件不存在：$Path"
    }

    $value = (Get-Content -LiteralPath $Path -Raw -Encoding UTF8).Trim()
    if (-not $value) {
        throw "$Description文件为空：$Path"
    }

    # 允许用户从浏览器或文档中复制带有字段名的单行内容，但不把值输出到日志。
    if ($Description -eq "Cookie" -and $value -match '^Cookie\s*:\s*(.+)$') {
        $value = $Matches[1].Trim()
    }
    if ($Description -eq "企业微信Webhook" -and $value -match '^Webhook\s*:\s*(.+)$') {
        $value = $Matches[1].Trim()
    }
    return $value
}

function Get-ResultTotal {
    param([object]$Value)

    if ($null -eq $Value) {
        return 0
    }
    $totalProperty = $Value.PSObject.Properties["total"]
    if ($totalProperty) {
        return [int]$totalProperty.Value
    }
    return [int]$Value
}

function Get-ResultCodeValue {
    param(
        [Parameter(Mandatory = $true)]
        [object]$Result,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    $property = $Result.PSObject.Properties[$Name]
    if ($property) {
        return Get-ResultTotal -Value $property.Value
    }
    return 0
}

function ConvertTo-NormalizedRounds {
    param(
        [Parameter(Mandatory = $true)]
        [object[]]$Rounds
    )

    foreach ($round in @($Rounds)) {
        $result = $round.result
        [PSCustomObject][ordered]@{
            id = [string]$round.id
            name = [string]$round.name
            stage = if ($round.stage) { [string]$round.stage.name } else { "" }
            principal = @($round.principal | ForEach-Object { [string]$_ })
            plannedStartDate = [string]$round.plannedStartDate
            plannedEndDate = [string]$round.plannedEndDate
            isDelay = [bool]$round.isDelay
            isEnd = [bool]$round.isEnd
            success = Get-ResultCodeValue -Result $result -Name "success"
            fail = Get-ResultCodeValue -Result $result -Name "fail"
            blocking = Get-ResultCodeValue -Result $result -Name "blocking"
            noExec = Get-ResultCodeValue -Result $result -Name "noExec"
        }
    }
}

function Test-IsSitRound {
    param([object]$Round)

    $name = [string]$Round.name
    return $name.StartsWith("【SIT】", [System.StringComparison]::OrdinalIgnoreCase)
}
function Get-PreviousRoundMap {
    param([object]$State)

    $map = @{}
    if ($State -and $State.rounds) {
        foreach ($round in @($State.rounds)) {
            if ($round.id) {
                $map[[string]$round.id] = $round
            }
        }
    }
    return $map
}

function Format-Delta {
    param(
        [Parameter(Mandatory = $true)]
        [int]$Current,

        [Parameter(Mandatory = $false)]
        [object]$Previous
    )

    if ($null -eq $Previous) {
        return ""
    }
    $delta = $Current - [int]$Previous
    if ($delta -eq 0) {
        return ""
    }
    if ($delta -gt 0) {
        return "(+{0})" -f $delta
    }
    return "({0})" -f $delta
}

function Format-Percent {
    param(
        [int]$Numerator,
        [int]$Denominator
    )

    if ($Denominator -le 0) {
        return "0.0%"
    }
    return "{0:N1}%" -f (($Numerator * 100.0) / $Denominator)
}

function ConvertTo-WeComText {
    param([object]$Value)

    return ([string]$Value).Replace("`r", " ").Replace("`n", " ").Trim()
}

function Get-ReportMarkdown {
    param(
        [Parameter(Mandatory = $true)]
        [string]$TaskName,

        [Parameter(Mandatory = $true)]
        [object[]]$Rounds,

        [Parameter(Mandatory = $false)]
        [object]$PreviousState
    )

    $sum = [ordered]@{ success = 0; fail = 0; blocking = 0; noExec = 0 }
    foreach ($round in @($Rounds)) {
        foreach ($name in @($sum.Keys)) {
            $sum[$name] += [int]$round.$name
        }
    }

    $total = $sum.success + $sum.fail + $sum.blocking + $sum.noExec
    $executed = $total - $sum.noExec
    $lines = [System.Collections.Generic.List[string]]::new()
    $lines.Add("**$(ConvertTo-WeComText $TaskName) 测试日报** $(Get-Date -Format 'yyyy-MM-dd HH:mm')")
    $lines.Add("> 活动 $(@($Rounds).Count) 个 | 用例 $total 条 | 执行率 $(Format-Percent -Numerator $executed -Denominator $total)")
    $lines.Add("> 成功 $($sum.success) | 失败 $($sum.fail) | 阻塞 $($sum.blocking) | 未执行 $($sum.noExec) | 已执行通过率 $(Format-Percent -Numerator $sum.success -Denominator $executed)")
    $lines.Add("")
    $lines.Add("**活动明细**")

    foreach ($round in @($Rounds)) {
        $executedInRound = $round.success + $round.fail + $round.blocking
        $name = ConvertTo-WeComText -Value $round.name
        $line = "- $name：成功$($round.success)，失败$($round.fail)，阻塞$($round.blocking)，未执行$($round.noExec)，执行率$(Format-Percent -Numerator $executedInRound -Denominator ($executedInRound + $round.noExec))"
        $lines.Add($line)
    }

    if (@($Rounds | Where-Object { $_.isDelay }).Count -gt 0) {
        $lines.Add("")
        $lines.Add("存在已延期的测试活动，请关注计划日期。")
    }
    return ($lines -join "`n")
}
function Get-CtestRoundResponse {
    param(
        [Parameter(Mandatory = $true)]
        [string]$BaseUrl,

        [Parameter(Mandatory = $true)]
        [string]$TaskId,

        [Parameter(Mandatory = $true)]
        [string]$ProjectId,

        [Parameter(Mandatory = $true)]
        [string]$TenantId,

        [Parameter(Mandatory = $true)]
        [string]$Cookie,

        [Parameter(Mandatory = $false)]
        [string]$FixturePath
    )

    if ($FixturePath) {
        return Get-Content -LiteralPath $FixturePath -Raw -Encoding UTF8 | ConvertFrom-Json
    }

    if ($Cookie.Contains("`r") -or $Cookie.Contains("`n")) {
        throw "Cookie文件必须是一行完整Cookie。"
    }

    $uri = "{0}/ms/ctest/api/user/case_exec/round/list/{1}" -f $BaseUrl.TrimEnd('/'), $TaskId
    $body = [ordered]@{
        keyword = ""
        filter = [ordered]@{
            baseFilter = @()
            customFilter = @()
            defaultFilter = ""
        }
        sortField = "round_create_time"
        sortType = "DESC"
        taskId = $TaskId
        group = ""
    } | ConvertTo-Json -Depth 6 -Compress

    $tempRoot = [IO.Path]::GetTempPath()
    $bodyPath = Join-Path $tempRoot ("ctest-wecom-body-{0}.json" -f $PID)
    $headerPath = Join-Path $tempRoot ("ctest-wecom-headers-{0}.txt" -f $PID)
    $responsePath = Join-Path $tempRoot ("ctest-wecom-response-{0}.json" -f $PID)
    $statusPath = Join-Path $tempRoot ("ctest-wecom-status-{0}.txt" -f $PID)
    $errorPath = Join-Path $tempRoot ("ctest-wecom-error-{0}.txt" -f $PID)

    try {
        Set-Content -LiteralPath $bodyPath -Value $body -Encoding UTF8
        @(
            "Accept: application/json"
            "Content-Type: application/json"
            "X-DEVOPS-PROJECT-ID: $ProjectId"
            "X-DEVOPS-TENANT-ID: $TenantId"
            "Origin: $($BaseUrl.TrimEnd('/'))"
            "Referer: $($BaseUrl.TrimEnd('/'))/devops/console/ctest/$ProjectId/execute?taskId=$TaskId"
            "Cookie: $Cookie"
        ) | Set-Content -LiteralPath $headerPath -Encoding ASCII

        $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
        if (-not $curl) {
            throw "未找到Windows curl.exe，无法发送CTest请求。"
        }
        $curlArgs = @(
            '--silent', '--show-error', '--request', 'POST', '--url', $uri,
            '--header', "@$headerPath", '--data-binary', "@$bodyPath",
            '--output', $responsePath, '--write-out', '%{http_code}'
        )
        $statusText = (& $curl.Source @curlArgs 2> $errorPath | Out-String).Trim()
        $curlExitCode = $LASTEXITCODE
        if ($curlExitCode -ne 0) {
            $curlError = if (Test-Path -LiteralPath $errorPath) { (Get-Content -LiteralPath $errorPath -Raw -Encoding UTF8).Trim() } else { "" }
            throw "CTest接口请求失败：$curlError"
        }
        if ($statusText -notmatch '^\d{3}$') {
            throw "CTest接口未返回有效HTTP状态。"
        }
        $statusCode = [int]$statusText
        $content = if (Test-Path -LiteralPath $responsePath) { Get-Content -LiteralPath $responsePath -Raw -Encoding UTF8 } else { "" }
        if ($statusCode -eq 401) {
            throw "CTest认证失败（HTTP 401），请更新Cookie文件后重试。"
        }
        if ($statusCode -lt 200 -or $statusCode -ge 300) {
            throw "CTest接口请求失败（HTTP $statusCode）。"
        }
        return $content | ConvertFrom-Json
    } finally {
        foreach ($tempPath in @($bodyPath, $headerPath, $responsePath, $statusPath, $errorPath)) {
            if (Test-Path -LiteralPath $tempPath) {
                Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
            }
        }
    }
}
function Send-WeComMarkdown {
    param(
        [Parameter(Mandatory = $true)]
        [string]$WebhookUrl,

        [Parameter(Mandatory = $true)]
        [string]$Content
    )

    $payload = @{ msgtype = "markdown"; markdown = @{ content = $Content } } | ConvertTo-Json -Depth 5 -Compress
    try {
        $response = Invoke-RestMethod -Uri $WebhookUrl -Method Post -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 30
    } catch {
        throw "企业微信Webhook请求失败，请检查网络和Webhook文件。"
    }
    if ($null -eq $response -or [int]$response.errcode -ne 0) {
        $errorCode = if ($response) { $response.errcode } else { "unknown" }
        throw "企业微信Webhook返回失败（错误码 $errorCode）。"
    }
}

function Write-StateAtomically {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [Parameter(Mandatory = $true)]
        [object]$State
    )

    $directory = Split-Path -Parent $Path
    if ($directory) {
        New-Item -ItemType Directory -Force -Path $directory | Out-Null
    }
    $tempPath = "$Path.$PID.tmp"
    try {
        $State | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $tempPath -Encoding UTF8
        Move-Item -LiteralPath $tempPath -Destination $Path -Force
    } finally {
        if (Test-Path -LiteralPath $tempPath) {
            Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
        }
    }
}

if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) {
    throw "配置文件不存在：$ConfigFile。请复制 config.example.json 为 config.json 并按文档填写。"
}

$resolvedConfigFile = (Resolve-Path -LiteralPath $ConfigFile).Path
$configDirectory = Split-Path -Parent $resolvedConfigFile
$config = Get-Content -LiteralPath $resolvedConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
$taskId = [string](Get-ConfigValue -Config $config -Name "taskId" -DefaultValue "")
$taskName = [string](Get-ConfigValue -Config $config -Name "taskName" -DefaultValue $taskId)
$baseUrl = [string](Get-ConfigValue -Config $config -Name "baseUrl" -DefaultValue "https://devops.cwoa.net")
$projectId = [string](Get-ConfigValue -Config $config -Name "projectId" -DefaultValue "aiops")
$tenantId = [string](Get-ConfigValue -Config $config -Name "tenantId" -DefaultValue "Canway")
$cookieFile = Resolve-ConfigPath -ConfigDirectory $configDirectory -PathValue ([string](Get-ConfigValue -Config $config -Name "cookieFile" -DefaultValue "cookie.txt"))
$webhookFile = Resolve-ConfigPath -ConfigDirectory $configDirectory -PathValue ([string](Get-ConfigValue -Config $config -Name "webhookFile" -DefaultValue "wecom-webhook.txt"))
$stateFile = Resolve-ConfigPath -ConfigDirectory $configDirectory -PathValue ([string](Get-ConfigValue -Config $config -Name "stateFile" -DefaultValue "state.json"))
$logFile = Resolve-ConfigPath -ConfigDirectory $configDirectory -PathValue ([string](Get-ConfigValue -Config $config -Name "logFile" -DefaultValue "ctest-wecom.log"))
$onlyOnChange = [bool](Get-ConfigValue -Config $config -Name "onlyOnChange" -DefaultValue $false)

if (-not $taskId) {
    throw "配置缺少taskId。"
}

$logDirectory = Split-Path -Parent $logFile
if ($logDirectory) {
    New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
}

try {
    $fixture = if ($ResponseFile) { (Resolve-Path -LiteralPath $ResponseFile).Path } else { $null }
    $cookie = if ($fixture) { "fixture" } else { Read-SecretFile -Path $cookieFile -Description "Cookie" }
    $webhook = if ($DryRun) { "dry-run" } else { Read-SecretFile -Path $webhookFile -Description "企业微信Webhook" }
    $previousState = $null
    if (Test-Path -LiteralPath $stateFile -PathType Leaf) {
        $previousState = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    }

    Write-ReportLog -Message "开始读取CTest任务 $taskId。" -LogFile $logFile
    $response = Get-CtestRoundResponse -BaseUrl $baseUrl -TaskId $taskId -ProjectId $projectId -TenantId $tenantId -Cookie $cookie -FixturePath $fixture
    if ([int]$response.status -eq 401) {
        throw "CTest认证失败（业务状态401），请更新Cookie文件后重试。"
    }
    if ([int]$response.status -ne 0) {
        throw "CTest返回业务失败（status $($response.status)）：$($response.message)"
    }
    $allRoundRecords = @($response.data)
    $sitRoundRecords = @($allRoundRecords | Where-Object { Test-IsSitRound -Round $_ })
    $excludedRoundCount = $allRoundRecords.Count - $sitRoundRecords.Count
    Write-ReportLog -Message "仅统计【SIT】活动：保留$($sitRoundRecords.Count)个，排除$($excludedRoundCount)个非SIT活动。" -LogFile $logFile
    if ($sitRoundRecords.Count -eq 0) {
        throw "CTest返回0个【SIT】测试活动，已停止推送并保留旧快照。"
    }
    $rounds = @(ConvertTo-NormalizedRounds -Rounds $sitRoundRecords)

    $markdown = Get-ReportMarkdown -TaskName $taskName -Rounds $rounds -PreviousState $previousState
    $state = [PSCustomObject][ordered]@{
        taskId = $taskId
        taskName = $taskName
        fetchedAt = (Get-Date).ToString("o")
        rounds = $rounds
    }
    $currentFingerprint = ($rounds | Select-Object id, success, fail, blocking, noExec | ConvertTo-Json -Compress)
    $previousFingerprint = if ($previousState -and $previousState.rounds) {
        (@($previousState.rounds) | Select-Object id, success, fail, blocking, noExec | ConvertTo-Json -Compress)
    } else {
        $null
    }
    $changed = $currentFingerprint -ne $previousFingerprint

    if ($DryRun) {
        Write-ReportLog -Message "试运行完成：$($rounds.Count)个活动，未发送企业微信，也未更新快照。" -LogFile $logFile
        Write-Output $markdown
        exit 0
    }
    if ($onlyOnChange -and -not $changed) {
        Write-ReportLog -Message "数据与上次快照一致，按onlyOnChange配置跳过推送。" -LogFile $logFile
        exit 0
    }

    Send-WeComMarkdown -WebhookUrl $webhook -Content $markdown
    Write-StateAtomically -Path $stateFile -State $state
    Write-ReportLog -Message "推送成功并更新快照：$($rounds.Count)个活动。" -LogFile $logFile
} catch {
    Write-ReportLog -Message "执行失败：$($_.Exception.Message)" -LogFile $logFile
    exit 1
}




