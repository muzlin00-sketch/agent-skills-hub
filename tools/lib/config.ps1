<#
.SYNOPSIS
    本机配置统一读取（PowerShell 5.1 / 7 通用）——tools/lib/config.mjs 的 PowerShell 同口径实现。

    两种用法：
        点源后调函数：  . <本文件>;  Get-AgentConfig -Key tools.everything.es [-Override <值>] [-Required] [-NoEnvironment]
        命令行直接跑：  pwsh -NoProfile -File tools/lib/config.ps1 -Key tools.everything.es [-Json]
    参数全部可选：点源时一个都不给，只定义函数、不产生任何输出。

.DESCRIPTION
    取值优先级与 Node、Python 侧完全一致，具体口径全部来自 config/registry.json：
        override > 规范环境变量 > 兼容环境变量别名 > 本机配置文件（local.json，缺失只读回退 tool-paths.json）> 注册表默认值
    本文件不重复实现优先级判定，只把键映射成环境变量名与配置路径后交给同一份注册表，
    所以三端不会出现「同一台机器三种答案」。

    与 config.mjs 的差异只有一处、且是刻意的：本文件不重复发迁移提示。
    提示是给人看的，由 Node / Python 侧统一发出，避免一台机器上同一件事提示三遍；
    读取口径本身仍与那两端一致（回退旧 tool-paths.json 时照常读到值）。

.PARAMETER Key
    点号配置键，如 tools.everything.es。

.PARAMETER Override
    调用方显式值，优先级最高。

.PARAMETER Required
    缺值时抛错（错误信息含配置键、环境变量名与本机配置文件路径），而不是返回 $null。

.PARAMETER NoEnvironment
    跳过环境变量（只看本机配置文件与默认值），用于核对「配置文件里到底写了什么」。

.EXAMPLE
    $es = Get-AgentConfig -Key 'tools.everything.es'
    if (-not $es) { throw '未配置 tools.everything.es' }

.EXAMPLE
    $root = Get-AgentConfig -Key 'outputs.video' -Required
#>
# 脚本可直接执行（读一个键），也可被其它脚本点源；
# 因此参数全部可选，点源时一个都不给——此时只定义函数，不产生任何输出。
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Key,

    [string]$Override,

    [switch]$Required,

    [switch]$NoEnvironment,

    [switch]$Json
)

function Get-AgentConfigRepoRoot {
    # 先按本文件真实位置找仓库根；本文件经 ~/.agents/tools 符号链接被调用时，
    # 结果是链接目录而不是仓库，此时回退到 Windows 上由 link 建立的指向文件解析。
    $libDir = $PSScriptRoot
    $repoRoot = (Resolve-Path -LiteralPath (Join-Path $libDir '..\..')).Path
    if (Test-Path -LiteralPath (Join-Path $repoRoot 'config\registry.json')) { return $repoRoot }
    $linkFile = Join-Path $repoRoot 'config\registry-path.json'
    if (Test-Path -LiteralPath $linkFile) {
        $record = $null
        try { $record = Get-Content -LiteralPath $linkFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $record = $null }
        # 属性名带连字符必须用引号索引：$record.repo-root 会被解析成「repo 减 root」，直接语法错。
        $pointed = if ($record) { $record.'repo-root' } else { $null }
        if (-not [string]::IsNullOrWhiteSpace($pointed) -and
            (Test-Path -LiteralPath (Join-Path $pointed 'config\registry.json'))) {
            return $pointed
        }
    }
    return $repoRoot
}

function Get-AgentConfigRegistry {
    if ($script:AgentConfigRegistry) { return $script:AgentConfigRegistry }
    $repoRoot = Get-AgentConfigRepoRoot
    $registryFile = Join-Path $repoRoot 'config\registry.json'
    if (-not (Test-Path -LiteralPath $registryFile)) {
        throw "读不到配置注册表：$registryFile；它是环境变量与本机配置的唯一真相源，缺失时所有取值都不可信"
    }
    $script:AgentConfigRegistry = Get-Content -LiteralPath $registryFile -Raw -Encoding UTF8 | ConvertFrom-Json
    return $script:AgentConfigRegistry
}

function Get-AgentConfigAgentsHome {
    # 与 config.mjs 的 resolveAgentsHome 同口径：AGENT_HOME 就是 .agents 本体；
    # AGENT_ASSET_HOME 只有在本身已以 .agents 结尾时才当本体，否则补一层 .agents。
    $agentHome = [Environment]::GetEnvironmentVariable('AGENT_HOME')
    if (-not [string]::IsNullOrWhiteSpace($agentHome)) { return $agentHome }
    $assetHome = [Environment]::GetEnvironmentVariable('AGENT_ASSET_HOME')
    if (-not [string]::IsNullOrWhiteSpace($assetHome)) {
        if ((Split-Path -Leaf $assetHome) -eq '.agents') { return $assetHome }
        return Join-Path $assetHome '.agents'
    }
    return Join-Path ([Environment]::GetFolderPath('UserProfile')) '.agents'
}

function Get-AgentConfigLocalFile {
    $agentsHome = Get-AgentConfigAgentsHome
    $envLocal = [Environment]::GetEnvironmentVariable('AGENT_LOCAL_CONFIG')
    $envLegacy = [Environment]::GetEnvironmentVariable('AGENT_TOOL_PATHS')
    foreach ($candidate in @($envLocal, $envLegacy)) {
        if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate)) {
            return @{ File = (Resolve-Path -LiteralPath $candidate).Path; Exists = $true; Legacy = $false }
        }
    }
    $primary = Join-Path $agentsHome 'config\local.json'
    if (Test-Path -LiteralPath $primary) { return @{ File = $primary; Exists = $true; Legacy = $false } }
    $legacyFile = Join-Path $agentsHome 'config\tool-paths.json'
    if (Test-Path -LiteralPath $legacyFile) { return @{ File = $legacyFile; Exists = $true; Legacy = $true } }
    return @{ File = $primary; Exists = $false; Legacy = $false }
}

function Get-AgentConfigProperty {
    param($Node, [string[]]$PathParts)
    $current = $Node
    foreach ($part in $PathParts) {
        if ($null -eq $current) { return $null }
        if ($current -is [System.Collections.IEnumerable] -and $current -isnot [System.Management.Automation.PSCustomObject] -and $current -isnot [hashtable]) {
            return $null
        }
        $property = $current.PSObject.Properties[$part]
        if ($null -eq $property) { return $null }
        $current = $property.Value
    }
    return $current
}

function Get-AgentConfigLocalValue {
    param($Data, [string]$Dotted)
    # 本机配置可写成深层嵌套（tools.topaz.home）也可写成自带点号的平铺键（"tools": {"topaz.home": ...}）；
    # 两种都认：先按完整嵌套读，读不到再从深到浅把尾部收回成一个整体键名。
    $parts = $Dotted -split '\.'
    $node = Get-AgentConfigProperty -Node $Data -PathParts $parts
    if ($null -ne $node) { return $node }
    for ($upTo = $parts.Count - 1; $upTo -ge 1; $upTo--) {
        $head = $parts[0..($upTo - 1)]
        $rest = ($parts[$upTo..($parts.Count - 1)] -join '.')
        $node = Get-AgentConfigProperty -Node $Data -PathParts $head
        if ($node -is [System.Management.Automation.PSCustomObject]) {
            $inner = $node.PSObject.Properties[$rest]
            if ($null -ne $inner) { return $inner.Value }
        }
    }
    return $null
}

function Test-AgentConfigBlank {
    param($Value)
    if ($null -eq $Value) { return $true }
    if ($Value -is [string]) { return [string]::IsNullOrWhiteSpace($Value) }
    if ($Value -is [bool]) { return $false }
    if ($Value -is [System.Collections.IEnumerable]) { return @($Value).Count -eq 0 }
    return $false
}

function Get-AgentConfig {
    <#
    .SYNOPSIS
        按统一口径取一个配置键的值；缺值且未加 -Required 时返回 $null。
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true, Position = 0)]
        [string]$Key,

        [string]$Override,

        [switch]$Required,

        [switch]$NoEnvironment
    )

    $definition = ($(Get-AgentConfigRegistry).keys | Where-Object { $_.key -eq $Key } | Select-Object -First 1)

    if (-not (Test-AgentConfigBlank $Override)) {
        Write-Output $Override
        return
    }

    if ($definition -and -not $NoEnvironment) {
        foreach ($envName in @($definition.env) + @($definition.envAliases)) {
            if ([string]::IsNullOrWhiteSpace($envName)) { continue }
            $value = [Environment]::GetEnvironmentVariable($envName)
            if (-not [string]::IsNullOrWhiteSpace($value)) {
                Write-Output $value
                return
            }
        }
    }

    $local = Get-AgentConfigLocalFile
    $fromLocal = $null
    if ($local.Exists -and -not ($Key -like 'secrets.*')) {
        $data = Get-Content -LiteralPath $local.File -Raw -Encoding UTF8 | ConvertFrom-Json
        $names = @($Key)
        if ($definition) { $names += @($definition.configAliases) }
        foreach ($name in $names) {
            if ([string]::IsNullOrWhiteSpace($name)) { continue }
            $candidate = Get-AgentConfigLocalValue -Data $data -Dotted $name
            if (-not (Test-AgentConfigBlank $candidate)) { $fromLocal = $candidate; break }
        }
    }
    if (-not (Test-AgentConfigBlank $fromLocal)) {
        Write-Output $fromLocal
        return
    }

    if ($definition -and -not (Test-AgentConfigBlank $definition.default)) {
        Write-Output $definition.default
        return
    }

    if (-not $definition -and -not $NoEnvironment -and $local.Exists) {
        # 未登记的键：仍按点号在本机配置里找一次，兼容历史脚本；没有值也返回 $null，不报错。
        $data = Get-Content -LiteralPath $local.File -Raw -Encoding UTF8 | ConvertFrom-Json
        $value = Get-AgentConfigLocalValue -Data $data -Dotted $Key
        if (-not (Test-AgentConfigBlank $value)) { Write-Output $value; return }
    }

    if ($Required) {
        $envNames = if ($definition) { (@(@($definition.env) + @($definition.envAliases)) | Where-Object { $_ }) -join ' / ' } else { '' }
        $lines = @("缺少必需的配置：$Key")
        if ($definition) {
            $lines += "  $($definition.description)"
            $lines += "  全部环境变量名：$(if ($envNames) { $envNames } else { '无（只支持本机配置文件）' })"
        }
        if ($Key -like 'secrets.*') {
            $lines += '  密钥只能来自环境变量或 runtime 配置文件，不能写进本机配置'
        } else {
            $lines += "  本机配置文件：$($local.File)$(if (-not $local.Exists) { '（尚未创建）' } else { '' })"
            if ($definition -and $definition.env) { $lines += "    1) 环境变量：`$env:$($definition.env) = '<值>'" }
            $lines += "    2) 本机配置：在该文件写入 { `"$($Key.Split('.')[0])`": { `"$($Key.Substring($Key.IndexOf('.') + 1))`": `"<值>`" } }"
        }
        throw ($lines -join [Environment]::NewLine)
    }

    return $null
}

function ConvertTo-AgentConfigMasked {
    <#
    .SYNOPSIS
        敏感值打码：与 Node / Python 的 list 输出同一口径（保留首尾 3 位，中间替换为星号）。
    #>
    param([string]$Value)
    if ([string]::IsNullOrEmpty($Value)) { return $null }
    if ($Value.Length -le 8) { return '****' }
    return $Value.Substring(0, 3) + ('*' * ($Value.Length - 6)) + $Value.Substring($Value.Length - 3)
}

function Import-AgentConfig {
    <#
    .SYNOPSIS
        预热注册表并返回，供调用方一次载入后多次取值。
    #>
    [CmdletBinding()]
    param()
    return (Get-AgentConfigRegistry)
}

# 命令行入口：点源（. <本文件>）时 $MyInvocation.InvocationName 为 "."，只定义函数、不产生任何输出。
if ($MyInvocation.InvocationName -ne '.') {
    $usage = '用法：pwsh -NoProfile -File tools/lib/config.ps1 -Key <点号键> [-Override <值>] [-Required] [-NoEnvironment] [-Json]'
    if ([string]::IsNullOrWhiteSpace($Key)) {
        [Console]::Error.WriteLine($usage)
        exit 1
    }
    $value = $null
    try {
        $value = Get-AgentConfig -Key $Key -Override $Override -Required:$Required -NoEnvironment:$NoEnvironment
    } catch {
        [Console]::Error.WriteLine($_.Exception.Message)
        exit 1
    }
    if ($null -eq $value) {
        [Console]::Error.WriteLine("未配置 $Key（$usage）")
        exit 1
    }
    if ($Json) {
        $definition = ($(Get-AgentConfigRegistry).keys | Where-Object { $_.key -eq $Key } | Select-Object -First 1)
        $shown = $value
        if ($definition -and $definition.sensitive) { $shown = ConvertTo-AgentConfigMasked -Value ([string]$value) }
        $out = [ordered]@{ key = $Key; value = $shown }
        if ($definition) { $out.sensitive = [bool]$definition.sensitive }
        Write-Output ($out | ConvertTo-Json -Compress)
    } else {
        if ($value -is [string]) { Write-Output $value } else { Write-Output ($value | ConvertTo-Json -Compress) }
    }
}
