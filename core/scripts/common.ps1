# ChatBotLink（鹊桥）公共运维脚本辅助函数（供 core/scripts/service.ps1 与 ai/plugin/scripts/install.ps1 共用）

function Get-WeaverConfiguredPort {
    param(
        [Parameter(Mandatory = $true)]
        [string]$WeaverDir,
        [int]$DefaultPort = 17173
    )
    $port = $DefaultPort

    # 1. 优先读取统一配置目录 config/app.json 中的 server.port
    $appJson = Join-Path $WeaverDir 'config\app.json'
    if (Test-Path $appJson) {
        try {
            $parsed = Get-Content $appJson -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($parsed.server -and $parsed.server.port) {
                $p = [int]$parsed.server.port
                if ($p -ge 1 -and $p -le 65535) {
                    $port = $p
                }
            }
        } catch {
            # 忽略解析异常，继续回退检查 env 文件
        }
    }

    # 2. 按优先级叠加 secrets.env(.env) < local.env(.env.local)
    $secretsPath = if (Test-Path (Join-Path $WeaverDir 'config\secrets.env')) { 'config\secrets.env' } else { '.env' }
    $localPath = if (Test-Path (Join-Path $WeaverDir 'config\local.env')) { 'config\local.env' } else { '.env.local' }

    foreach ($name in @($secretsPath, $localPath)) {
        $file = Join-Path $WeaverDir $name
        if (Test-Path $file) {
            foreach ($line in Get-Content $file -Encoding UTF8) {
                if ($line -match '^\s*(?:export\s+)?PORT\s*=\s*["'']?(\d+)["'']?\s*(?:#.*)?$') {
                    $port = [int]$Matches[1]
                }
            }
        }
    }
    return $port
}
