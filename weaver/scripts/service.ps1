param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('start', 'start-bg', 'stop', 'status')]
    [string]$Action
)

$ErrorActionPreference = 'Stop'
$weaverDir = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $weaverDir '.env'

function Get-ConfiguredPort {
    $port = 17173
    if (Test-Path $envFile) {
        foreach ($line in Get-Content $envFile -Encoding UTF8) {
            if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') {
                $port = [int]$Matches[1]
            }
        }
    }
    return $port
}

function Stop-ServiceOnPort([int]$Port) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if (-not $conns) {
        return @()
    }
    $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($procId in $pids) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 500
    return $pids
}

$port = Get-ConfiguredPort
Set-Location $weaverDir

switch ($Action) {
    'start' {
        Write-Host "[Weaver] 正在检查端口 $port ..."
        $stopped = Stop-ServiceOnPort -Port $port
        if ($stopped.Count -gt 0) {
            Write-Host "[Weaver] 已停止旧进程 PID: $($stopped -join ', ')"
        }
        Write-Host "[Weaver] 正在前台启动服务（按 Ctrl+C 或关闭窗口停止）..."
        Write-Host ""
        & node --env-file=.env weaver-agent-bot.js
        Write-Host ""
        Write-Host "[Weaver] 服务已退出（ExitCode=$LASTEXITCODE）。"
    }

    'start-bg' {
        $logDir = Join-Path $weaverDir 'logs'
        if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
        $outLog = Join-Path $logDir 'weaver-agent.log'
        $errLog = Join-Path $logDir 'weaver-agent.err.log'

        Write-Host "[Weaver] 正在检查端口 $port ..."
        $stopped = Stop-ServiceOnPort -Port $port
        if ($stopped.Count -gt 0) {
            Write-Host "[Weaver] 已停止旧进程 PID: $($stopped -join ', ')"
        }

        Write-Host "[Weaver] 正在后台启动服务..."
        $p = Start-Process -FilePath 'node' `
            -ArgumentList '--env-file=.env', 'weaver-agent-bot.js' `
            -WorkingDirectory $weaverDir `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -PassThru

        Start-Sleep -Milliseconds 1500
        $listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($listen) {
            Write-Host "[Weaver] 启动成功！PID=$($p.Id)，端口=$port"
            Write-Host "[Weaver] 日志文件：$outLog"
            if (Test-Path $outLog) {
                Write-Host "--- 启动日志 ---"
                Get-Content $outLog -Encoding UTF8 -TotalCount 10
            }
        } else {
            Write-Host "[Weaver] 启动失败，请查看错误日志：$errLog"
            if (Test-Path $errLog) {
                Get-Content $errLog -Encoding UTF8 -Tail 20
            }
            exit 1
        }
    }

    'stop' {
        $stopped = Stop-ServiceOnPort -Port $port
        if ($stopped.Count -gt 0) {
            Write-Host "[Weaver] 已停止服务 PID: $($stopped -join ', ')（端口 $port）"
        } else {
            Write-Host "[Weaver] 当前没有监听端口 $port 的服务。"
        }
    }

    'status' {
        $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($conns) {
            $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
            Write-Host "[Weaver] 运行中：端口 $port，PID: $($pids -join ', ')"
        } else {
            Write-Host "[Weaver] 未运行（端口 $port 无监听）。"
        }
    }
}
