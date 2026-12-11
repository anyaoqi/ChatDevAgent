# ChatDevAgent 公共运维脚本辅助函数（供 core/scripts/service.ps1 与 ai/plugin/scripts/install.ps1 共用）

function Get-WeaverConfiguredPort {
    param(
        [Parameter(Mandatory = $true)]
        [string]$WeaverDir,
        [int]$DefaultPort = 17173
    )
    $port = $DefaultPort
    foreach ($name in @('.env', '.env.local')) {
        $file = Join-Path $WeaverDir $name
        if (Test-Path $file) {
            foreach ($line in Get-Content $file -Encoding UTF8) {
                if ($line -match '^\s*(?:export\s+)?PORT\s*=\s*(\d+)\s*(?:#.*)?$') {
                    $port = [int]$Matches[1]
                }
            }
        }
    }
    return $port
}
