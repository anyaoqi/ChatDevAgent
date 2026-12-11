$ErrorActionPreference = 'Stop'

$pluginRoot = Split-Path -Parent $PSScriptRoot
$aiDir = Split-Path -Parent $pluginRoot
$repoRoot = Split-Path -Parent $aiDir
$coreDir = Join-Path $repoRoot 'core'
$skillsSrc = Join-Path $pluginRoot 'skills'
$mcpScript = (Join-Path $pluginRoot 'mcp\weaver-mcp.js')

$weaverPort = 17173
$commonScript = Join-Path $coreDir 'scripts\common.ps1'
if (Test-Path $commonScript) {
    . $commonScript
    $weaverPort = Get-WeaverConfiguredPort -WeaverDir $coreDir
}
$weaverLocalUrl = "http://127.0.0.1:$weaverPort"

Write-Host "=========================================="
Write-Host "  AI Native OA 插件包 · 一键安装工具"
Write-Host "=========================================="
Write-Host ""

# 1. 同步 Skills 到各工具目录（全局 ~/.agents/skills 必装；其他已安装工具及 OpenBot 隔离 Agent 目录自动同步）
$targets = [System.Collections.Generic.List[hashtable]]::new()
$targets.Add(@{ Name = '通用 Agent Skills (~/.agents/skills)'; Path = (Join-Path $env:USERPROFILE '.agents\skills'); Always = $true })
$targets.Add(@{ Name = 'Claude Code Skills (~/.claude/skills)'; Path = (Join-Path $env:USERPROFILE '.claude\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.claude')) })
$targets.Add(@{ Name = 'Codex Skills (~/.codex/skills)'; Path = (Join-Path $env:USERPROFILE '.codex\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.codex')) })
$targets.Add(@{ Name = 'OpenCode Skills (~/.config/opencode/skills)'; Path = (Join-Path $env:USERPROFILE '.config\opencode\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.config\opencode')) })
$targets.Add(@{ Name = 'WorkBuddy Skills (~/.workbuddy/skills)'; Path = (Join-Path $env:USERPROFILE '.workbuddy\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.workbuddy')) })
$targets.Add(@{ Name = 'CodeBuddy Skills (~/.codebuddy/skills)'; Path = (Join-Path $env:USERPROFILE '.codebuddy\skills'); Always = (Test-Path (Join-Path $env:USERPROFILE '.codebuddy')) })

$openBotAgentsDir = Join-Path $env:USERPROFILE 'OpenBot\Agents'
if (Test-Path $openBotAgentsDir) {
    foreach ($agentDir in (Get-ChildItem $openBotAgentsDir -Directory -ErrorAction SilentlyContinue)) {
        $targets.Add(@{ Name = "OpenBot Agent ($($agentDir.Name)) .agents/skills"; Path = (Join-Path $agentDir.FullName '.agents\skills'); Always = $true })
        $targets.Add(@{ Name = "OpenBot Agent ($($agentDir.Name)) .claude/skills"; Path = (Join-Path $agentDir.FullName '.claude\skills'); Always = $true })
    }
}

$skillDirs = Get-ChildItem $skillsSrc -Directory
foreach ($t in $targets) {
    if (-not $t.Always) { continue }
    New-Item -ItemType Directory -Force -Path $t.Path | Out-Null
    foreach ($sd in $skillDirs) {
        $dest = Join-Path $t.Path $sd.Name
        # 若目标是符号链接，更新其实际指向或替换为最新副本，避免复制报错
        if (Test-Path $dest) {
            $item = Get-Item $dest -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $targetReal = ($item.Target | Select-Object -First 1)
                if ($targetReal -and (Test-Path $targetReal)) {
                    Copy-Item -Recurse -Force (Join-Path $sd.FullName '*') $targetReal
                    continue
                }
            }
        }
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
                WEAVER_LOCAL_URL = $weaverLocalUrl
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
Write-Host "  1. 确保本地已启动核心服务（双击 core\start.bat 或 core\start-bg.bat）"
Write-Host "  2. 在 WorkBuddy 打开「连接器 -> 自定义连接器 -> 配置 MCP」，粘贴以下 JSON："
Write-Host ""
Write-Host $jsonText
Write-Host ""
Write-Host "安装完成！"
