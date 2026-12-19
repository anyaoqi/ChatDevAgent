param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('start', 'start-bg', 'stop', 'status')]
    [string]$Action
)

$ErrorActionPreference = 'Stop'
$weaverDir = Split-Path -Parent $PSScriptRoot
$newLocalFile = Join-Path $weaverDir 'config\local.env'
$legacyLocalFile = Join-Path $weaverDir '.env.local'
$envLocalFile = if (Test-Path $newLocalFile) { $newLocalFile } else { $legacyLocalFile }
$localLabel = if (Test-Path $newLocalFile) { 'config/local.env' } else { '.env.local' }
. (Join-Path $PSScriptRoot 'common.ps1')

$pidFile = Join-Path $weaverDir 'logs\weaver-agent.pid'

function Get-ProcessInfoMap([int[]]$ProcessIds) {
    $map = @{}
    foreach ($procId in $ProcessIds) {
        if ($procId -le 0) { continue }
        $name = '未知进程'
        $cmdLine = ''
        try {
            $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
            if ($cim) {
                if ($cim.Name) { $name = [string]$cim.Name }
                if ($cim.CommandLine) { $cmdLine = [string]$cim.CommandLine }
            } else {
                $gp = Get-Process -Id $procId -ErrorAction SilentlyContinue
                if ($gp -and $gp.ProcessName) { $name = "$($gp.ProcessName).exe" }
            }
        } catch {
            # 忽略无权限读取详情的异常，交由外层按非本服务进程处理
        }
        $map[$procId] = @{ Pid = $procId; Name = $name; CommandLine = $cmdLine }
    }
    return $map
}

function Stop-ServiceOnPort([int]$Port) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if (-not $conns) {
        return @{ Stopped = @(); Foreign = @() }
    }
    $savedPid = 0
    if (Test-Path $pidFile) {
        $rawPid = (Get-Content $pidFile -Encoding UTF8 -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($rawPid -and ($rawPid.Trim() -match '^\d+$')) {
            $savedPid = [int]$rawPid.Trim()
        }
    }
    $pids = @($conns | ForEach-Object { [int]$_.OwningProcess } | Where-Object { $_ -gt 0 } | Select-Object -Unique)
    $infoMap = Get-ProcessInfoMap -ProcessIds $pids
    $stopped = @()
    $foreign = @()
    foreach ($procId in $pids) {
        if ($procId -le 0) { continue }
        $info = $infoMap[$procId]
        $isOurs = ($savedPid -gt 0 -and $procId -eq $savedPid) -or (
            $info.Name -ieq 'node.exe' -and $info.CommandLine -match 'index\.js'
        )
        if ($isOurs) {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
            $stopped += $procId
        } else {
            $foreign += @{ Pid = $procId; Name = $info.Name }
        }
    }
    if ($stopped.Count -gt 0) {
        Start-Sleep -Milliseconds 500
        if (Test-Path $pidFile) {
            Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
        }
    }
    return @{ Stopped = $stopped; Foreign = $foreign }
}

$port = Get-WeaverConfiguredPort -WeaverDir $weaverDir
Set-Location $weaverDir

switch ($Action) {
    'start' {
        Write-Host "[Weaver] 正在检查端口 $port ..."
        $res = Stop-ServiceOnPort -Port $port
        if ($res.Foreign.Count -gt 0) {
            $pidDesc = ($res.Foreign | ForEach-Object { $_.Pid }) -join ', '
            $nameDesc = ($res.Foreign | ForEach-Object { $_.Name }) -join ', '
            Write-Host "[Weaver] 端口 $port 被其他程序占用（PID=$pidDesc, 名称=$nameDesc），未做强制结束；请关闭该程序或修改 PORT 后重试。"
            exit 1
        }
        if ($res.Stopped.Count -gt 0) {
            Write-Host "[Weaver] 已停止旧进程 PID: $($res.Stopped -join ', ')"
        }
        if (Test-Path $envLocalFile) {
            Write-Host "[Weaver] 检测到 $localLabel，将按局部覆盖方式叠加配置"
        }
        Write-Host "[Weaver] 正在前台启动服务（按 Ctrl+C 或关闭窗口停止）..."
        Write-Host ""
        & node index.js
        Write-Host ""
        Write-Host "[Weaver] 服务已退出（ExitCode=$LASTEXITCODE）。"
    }

    'start-bg' {
        $logDir = Join-Path $weaverDir 'logs'
        if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
        $outLog = Join-Path $logDir 'weaver-agent.log'
        $errLog = Join-Path $logDir 'weaver-agent.err.log'

        Write-Host "[Weaver] 正在检查端口 $port ..."
        $res = Stop-ServiceOnPort -Port $port
        if ($res.Foreign.Count -gt 0) {
            $pidDesc = ($res.Foreign | ForEach-Object { $_.Pid }) -join ', '
            $nameDesc = ($res.Foreign | ForEach-Object { $_.Name }) -join ', '
            Write-Host "[Weaver] 端口 $port 被其他程序占用（PID=$pidDesc, 名称=$nameDesc），未做强制结束；请关闭该程序或修改 PORT 后重试。"
            exit 1
        }
        if ($res.Stopped.Count -gt 0) {
            Write-Host "[Weaver] 已停止旧进程 PID: $($res.Stopped -join ', ')"
        }

        if (Test-Path $envLocalFile) {
            Write-Host "[Weaver] 检测到 $localLabel，将按局部覆盖方式叠加配置"
        }
        Write-Host "[Weaver] 正在后台启动服务..."
        $p = Start-Process -FilePath 'node' `
            -ArgumentList 'index.js' `
            -WorkingDirectory $weaverDir `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -PassThru
        [System.IO.File]::WriteAllText($pidFile, [string]$p.Id, (New-Object System.Text.UTF8Encoding($false)))

        $started = $false
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Milliseconds 500
            if ($p.HasExited) {
                break
            }
            $listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
                Where-Object { $_.OwningProcess -eq $p.Id }
            if ($listen) {
                $started = $true
                break
            }
        }

        if ($started) {
            Write-Host "[Weaver] 启动成功！PID=$($p.Id)，端口=$port"
            Write-Host "[Weaver] 日志文件：$outLog"
            if (Test-Path $outLog) {
                Write-Host "--- 启动日志 ---"
                Get-Content $outLog -Encoding UTF8 -TotalCount 10
            }
        } else {
            if ($p.HasExited) {
                Write-Host "[Weaver] 启动失败（进程已退出，ExitCode=$($p.ExitCode)），请查看错误日志：$errLog"
                Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
            } else {
                Write-Host "[Weaver] 等待端口 $port 就绪超时（15s），请查看错误日志：$errLog"
            }
            if (Test-Path $errLog) {
                Get-Content $errLog -Encoding UTF8 -Tail 20
            }
            exit 1
        }
    }

    'stop' {
        $res = Stop-ServiceOnPort -Port $port
        if ($res.Stopped.Count -gt 0) {
            Write-Host "[Weaver] 已停止服务 PID: $($res.Stopped -join ', ')（端口 $port）"
        }
        if ($res.Foreign.Count -gt 0) {
            $pidDesc = ($res.Foreign | ForEach-Object { $_.Pid }) -join ', '
            $nameDesc = ($res.Foreign | ForEach-Object { $_.Name }) -join ', '
            Write-Host "[Weaver] 端口 $port 被其他程序占用（PID=$pidDesc, 名称=$nameDesc），已保留未强制结束。"
        } elseif ($res.Stopped.Count -eq 0) {
            Write-Host "[Weaver] 当前没有监听端口 $port 的服务。"
        }
        if (Test-Path $pidFile) {
            Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
        }
    }

    'status' {
        $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($conns) {
            $pids = @($conns | ForEach-Object { [int]$_.OwningProcess } | Where-Object { $_ -gt 0 } | Select-Object -Unique)
            $infoMap = Get-ProcessInfoMap -ProcessIds $pids
            $details = ($pids | ForEach-Object {
                $info = $infoMap[$_]
                if ($info) { "$($info.Pid) ($($info.Name))" } else { "$_" }
            }) -join ', '
            Write-Host "[Weaver] 运行中：端口 $port，进程: $details"
        } else {
            Write-Host "[Weaver] 未运行（端口 $port 无监听）。"
        }
    }
}
