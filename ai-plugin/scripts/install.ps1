$ErrorActionPreference = 'Stop'

$pluginRoot = Split-Path -Parent $PSScriptRoot
$skillsSrc = Join-Path $pluginRoot 'skills'
$mcpScript = (Join-Path $pluginRoot 'mcp\weaver-oa-mcp.js')

Write-Host "=========================================="
Write-Host "  AI Native OA 插件包 · 一键安装工具"
Write-Host "=========================================="
Write-Host ""

# 1. 同步 Skills 到各工具目录（全局 ~/.agents/skills 必装；~/.workbuddy 和 ~/.codebuddy 存在则自动同步）
$targets = @(
    @{ Name = '通用 Agent Skills (~/.agents/skills)'; Path = (Join-Path $env:USERPROFILE '.agents\skills'); Always = $true },
    @{ Name = 'WorkBuddy Skills (~/.workbuddy/skills)'; Path = (Join-Path $env:USERPROFILE '.workbuddy\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.workbuddy')) },
    @{ Name = 'CodeBuddy Skills (~/.codebuddy/skills)'; Path = (Join-Path $env:USERPROFILE '.codebuddy\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.codebuddy')) }
)

$skillDirs = Get-ChildItem $skillsSrc -Directory
foreach ($t in $targets) {
    if (-not $t.Always) { continue }
    New-Item -ItemType Directory -Force -Path $t.Path | Out-Null
    foreach ($sd in $skillDirs) {
        Copy-Item -Recurse -Force $sd.FullName $t.Path
    }
    Write-Host "[OK] 已同步 $($skillDirs.Count) 个 Skill 到: $($t.Name)"
}

# 2. 生成带本机绝对路径的 MCP 配置片段，方便直接粘贴到 WorkBuddy / Claude Code / OpenCode / Codex
$mcpConfigPath = Join-Path $pluginRoot 'mcp-config.generated.json'
$mcpObj = [ordered]@{
    mcpServers = [ordered]@{
        'weaver-oa' = [ordered]@{
            command = 'node'
            args    = @($mcpScript)
            env     = [ordered]@{
                WEAVER_LOCAL_URL = 'http://127.0.0.1:17173'
            }
        }
    }
}
$jsonText = $mcpObj | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($mcpConfigPath, $jsonText, [System.Text.UTF8Encoding]::new($false))

Write-Host ""
Write-Host "[OK] 已生成本机 MCP 配置文件：$mcpConfigPath"
Write-Host ""
Write-Host "下一步（仅首次需要）："
Write-Host "  1. 确保本地已启动 weaver 服务（双击 weaver\start.bat 或 start-bg.bat）"
Write-Host "  2. 在 WorkBuddy 打开「连接器 -> 自定义连接器 -> 配置 MCP」，粘贴以下 JSON："
Write-Host ""
Write-Host $jsonText
Write-Host ""
Write-Host "安装完成！"
