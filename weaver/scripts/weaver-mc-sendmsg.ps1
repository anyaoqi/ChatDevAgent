# 泛微 OA 消息中心 sendMsg 联调脚本（已验证可用）
# 用法: .\weaver-mc-sendmsg.ps1 [-Text "内容"] [-Title "标题"] [-ReceiverId 123] [-ReceiverTenant t8sjbjsg8a]

param(
  [string]$AuthBase   = 'http://192.168.2.241:20600',   # OAuth2 在 20600
  [string]$ApiBase    = 'http://192.168.2.241:10600',   # 业务接口在 10600
  [string]$CorpId     = '52966bce2614a345c925fd1c1885709b',
  [string]$AppKey     = 'f29549787b423433265f5c63ced9ed80',
  [string]$AppSecret  = '9d13186ab707c000181fa9d754b98c1e',
  [string]$SenderId   = '1268626841441894415',
  [string]$SenderName = 'sysadmin',
  [string]$SenderTenant = 't8sjbjsg8a',
  [string]$ReceiverId = '1268626841441894415',
  [string]$ReceiverTenant = 't8sjbjsg8a',
  [int]$EventId       = 8,
  [int]$ModuleId      = 111,
  [string]$Title      = '接口联调测试',
  [string]$Text       = '测试消息，请忽略'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-Form($url, $body) {
  $parts = @()
  foreach ($k in $body.Keys) { $parts += '--data-urlencode'; $parts += "$k=$($body[$k])" }
  & curl.exe -sS -m 20 -X POST $url @parts
}

Write-Output '=== 1. authorize 换 code ==='
$r = Invoke-Form "$AuthBase/papi/openapi/oauth2/authorize" @{
  corpid = $CorpId; response_type = 'code'; state = 'test'
}
Write-Output $r
$code = ($r | ConvertFrom-Json).code
if (-not $code) { throw 'authorize 失败' }

Write-Output ''
Write-Output '=== 2. code 换 access_token ==='
$t = Invoke-Form "$AuthBase/papi/openapi/oauth2/access_token" @{
  app_key = $AppKey; app_secret = $AppSecret
  grant_type = 'authorization_code'; code = $code
}
Write-Output $t
$tk = ($t | ConvertFrom-Json).accessToken
if (-not $tk) { throw 'access_token 获取失败' }

Write-Output ''
Write-Output '=== 3. 调用消息中心 sendMsg ==='
$payload = [ordered]@{
  text     = $Text
  title    = $Title
  sender   = [ordered]@{ tenantKey = $SenderTenant; employeeId = [int64]$SenderId; name = $SenderName }
  eventId  = $EventId
  moduleId = $ModuleId
  recivers = @([ordered]@{ employeeId = $ReceiverId; tenantKey = $ReceiverTenant })
  entity   = [ordered]@{ id = "test-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"; name = $Title }
  channels = @(1)
  outMessage = $false
  todo     = $false
} | ConvertTo-Json -Depth 6

$f = Join-Path $env:TEMP 'weaver-mc-sendmsg.json'
[System.IO.File]::WriteAllText($f, $payload, (New-Object System.Text.UTF8Encoding($false)))

$resp = & curl.exe -sS -m 20 -X POST -H 'Content-Type: application/json' --data-binary "@$f" `
  "$ApiBase/papi/openapi/api/mc/msg/sendMsg?access_token=$tk"
Write-Output $resp

Write-Output ''
try { $j = $resp | ConvertFrom-Json } catch { $j = $null }
if ($j -and $j.status -eq $true) {
  Write-Output "RESULT: 发送成功 msgId=$($j.data)"
} elseif ($j -and $j.msg) {
  Write-Output "RESULT: 失败 code=$($j.code) msg=$($j.msg)"
} else {
  Write-Output 'RESULT: 未识别响应'
}
