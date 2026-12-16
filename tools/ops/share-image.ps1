<#
.SYNOPSIS
    把本机图片复制到公网直链目录，输出可直接粘进聊天的 Markdown 图片语法。

.DESCRIPTION
    DSH 的 `/api/file?path=...` 需要登录态，手机端直发的 <img> 过不了配对通道，
    所以聊天里的本地图片显示不出来。这里改走静态直链：

        本机 ~/.dsh/share/img/<文件名>
            ↑ image-share-server.mjs（127.0.0.1:28500）
            ↑ SSH 反向隧道（tunnels.json 登记）
        公网入口根地址 + /img/<文件名>

    公网入口根地址不写死：环境变量 DSH_PUBLIC_SITE → 本机配置 endpoints.publicSite.url → 报错退出
    （见 tools/lib/dsh-image.ps1 的 Get-PublicSiteBaseUrl）。域名属本机事实，写进脚本会在同步
    共享仓库时被脱敏成占位符字面量，功能直接坏。

    本脚本只做「放进去 + 报链接」：文件名保持原 basename 便于辨认；同名但内容不同
    时依次加 -2/-3 后缀，绝不覆盖已有图；内容相同则直接复用，不重复拷贝。
    标准输出只有 Markdown 行，可以直接管道给别的程序。

    实现已抽到 `tools/lib/dsh-image.ps1` 的 Publish-ImageToShare，与 show-image.ps1 共用；
    本脚本保留原参数与输出格式，行为不变。

    只想「看图」不想每次判断用哪种链接时，用 show-image.ps1（自动分流）。

.PARAMETER Path
    一个或多个图片路径；扩展名限 .png/.jpg/.jpeg/.webp/.gif/.svg。

.PARAMETER BaseUrl
    公网站点根地址。留空（默认）时按「环境变量 DSH_PUBLIC_SITE → 本机配置 endpoints.publicSite.url
    → 报错退出」解析；脚本不内置域名默认值，换域名只改本机配置。

.EXAMPLE
    pwsh -NoProfile -File share-image.ps1 -Path 'C:\tmp\shot.png'
    ![shot.png](<公网入口根地址>/img/shot.png)

.EXAMPLE
    pwsh -NoProfile -File share-image.ps1 '.\a.png' '.\b.jpg'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0, ValueFromRemainingArguments = $true)]
    [string[]]$Path,
    [string]$BaseUrl = ''
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot '..\lib\dsh-image.ps1')

try {
    $siteBaseUrl = Get-PublicSiteBaseUrl -Override $BaseUrl
} catch {
    [Console]::Error.WriteLine('错误：' + $_.Exception.Message)
    exit 1
}

$results = Publish-ImageToShare -Path $Path -BaseUrl $siteBaseUrl

$failed = $false
foreach ($result in $results) {
    if ($result.Error) {
        [Console]::Error.WriteLine($result.Error)
        $failed = $true
        continue
    }
    Write-Output $result.Markdown
}

if ($failed) { exit 1 }
