# 泛微 OA 消息中心 sendMsg 联调脚本（已验证可用）
# 用法: .\weaver-mc-sendmsg.ps1 [-Text "内容"] [-Title "标题"] [-ReceiverId <UID>] [-ReceiverTenant <TENANT>]

param(
  [string]$AuthBase       = $env:OA_AUTH_BASE,     # OAuth2 在 20600
  [string]$ApiBase        = $env:OA_API_BASE,      # 业务接口在 10600
  [string]$CorpId         = $env:OA_CORPID,
  [string]$AppKey         = $env:OA_APP_KEY,
  [string]$AppSecret      = $env:OA_APP_SECRET,
  [string]$SenderId       = $env:OA_SENDER_ID,
  [string]$SenderName     = $(if ($env:OA_SENDER_NAME) { $env:OA_SENDER_NAME } else { 'sysadmin' }),
  [string]$SenderTenant   = $env:OA_SENDER_TENANT,
  [string]$ReceiverId     = $env:OA_RECEIVER_ID,
  [string]$ReceiverTenant = $env:OA_RECEIVER_TENANT,
  [int]$EventId           = 8,
  [int]$ModuleId          = 111,
  [string]$Title          = '接口联调测试',
  [string]$Text           = '测试消息，请忽略'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

if ([string]::IsNullOrWhiteSpace($ReceiverId)) { $ReceiverId = $SenderId }
if ([string]::IsNullOrWhiteSpace($ReceiverTenant)) { $ReceiverTenant = $SenderTenant }

foreach ($req in @(
  @{ Arg = '-AuthBase'; Env = 'OA_AUTH_BASE'; Val = $AuthBase },
  @{ Arg = '-ApiBase'; Env = 'OA_API_BASE'; Val = $ApiBase },
  @{ Arg = '-CorpId'; Env = 'OA_CORPID'; Val = $CorpId },
  @{ Arg = '-AppKey'; Env = 'OA_APP_KEY'; Val = $AppKey },
  @{ Arg = '-AppSecret'; Env = 'OA_APP_SECRET'; Val = $AppSecret },
  @{ Arg = '-SenderId'; Env = 'OA_SENDER_ID'; Val = $SenderId },
  @{ Arg = '-SenderTenant'; Env = 'OA_SENDER_TENANT'; Val = $SenderTenant },
  @{ Arg = '-ReceiverId'; Env = 'OA_RECEIVER_ID'; Val = $ReceiverId },
  @{ Arg = '-ReceiverTenant'; Env = 'OA_RECEIVER_TENANT'; Val = $ReceiverTenant }
)) {
  if ([string]::IsNullOrWhiteSpace($req.Val)) {
    throw "缺少参数 $($req.Arg)（或环境变量 $($req.Env)）"
  }
}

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
