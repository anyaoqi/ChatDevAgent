# 泛微 OA 群机器人 sendMsg 联调脚本
# 用法: .\weaver-robot-test.ps1 [-Base http://oa.example.internal:20600] [-CorpId xxx] [-AppKey xxx] [-AppSecret xxx] [-RobotToken xxx] [-Text "内容"]

param(
  [string]$Base       = $(if ($env:OA_AUTH_BASE) { $env:OA_AUTH_BASE } else { $env:OA_API_BASE }),
  [string]$CorpId     = $env:OA_CORPID,
  [string]$AppKey     = $env:OA_APP_KEY,
  [string]$AppSecret  = $env:OA_APP_SECRET,
  [string]$RobotToken = $(if ($env:OA_ROBOT_TOKEN) { $env:OA_ROBOT_TOKEN } else { $env:ROBOT_TOKEN }),
  [string]$Text       = '测试消息，请忽略',
  # 接口注册的真实路径（来自应用管理 -> 接口详情 apiPath）
  [string]$ApiPath    = '/papi/openapi/sapi/em/msg/toim/robot/sendMsg'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

foreach ($req in @(
  @{ Arg = '-Base'; Env = 'OA_AUTH_BASE / OA_API_BASE'; Val = $Base },
  @{ Arg = '-CorpId'; Env = 'OA_CORPID'; Val = $CorpId },
  @{ Arg = '-AppKey'; Env = 'OA_APP_KEY'; Val = $AppKey },
  @{ Arg = '-AppSecret'; Env = 'OA_APP_SECRET'; Val = $AppSecret },
  @{ Arg = '-RobotToken'; Env = 'ROBOT_TOKEN'; Val = $RobotToken }
)) {
  if ([string]::IsNullOrWhiteSpace($req.Val)) {
    throw "缺少参数 $($req.Arg)（或环境变量 $($req.Env)）"
  }
}

function Invoke-Form($url, $body) {
  $parts = @()
  foreach ($k in $body.Keys) {
    $parts += '--data-urlencode'
    $parts += "$k=$($body[$k])"
  }
  & curl.exe -sS -m 20 -X POST $url @parts
}

Write-Output '=== 1. authorize 换 code ==='
$r = Invoke-Form "$Base/papi/openapi/oauth2/authorize" @{
  corpid = $CorpId; response_type = 'code'; state = 'test'
}
Write-Output $r
$code = ($r | ConvertFrom-Json).code
if (-not $code) { throw 'authorize 失败，未拿到 code' }

Write-Output ''
Write-Output '=== 2. code 换 access_token ==='
$t = Invoke-Form "$Base/papi/openapi/oauth2/access_token" @{
  app_key = $AppKey; app_secret = $AppSecret
  grant_type = 'authorization_code'; code = $code
}
Write-Output $t
$tk = ($t | ConvertFrom-Json).accessToken
if (-not $tk) { throw 'access_token 获取失败' }

Write-Output ''
Write-Output '=== 3. 调用群机器人 sendMsg ==='
# 注意：不要带 Content-Type: application/json，否则网关(wvs)返回 500
$url = "$Base$ApiPath" + "?robotToken=$([uri]::EscapeDataString($RobotToken))" + "&access_token=$tk"
$resp = Invoke-Form $url @{ txt = $Text }
Write-Output $resp

Write-Output ''
try { $j = $resp | ConvertFrom-Json } catch { $j = $null }
if ($j -and $j.actionMsg -and $j.actionMsg.code -eq 0) {
  Write-Output 'RESULT: 发送成功'
} elseif ($j -and $j.errcode) {
  Write-Output "RESULT: 失败 errcode=$($j.errcode) errmsg=$($j.errmsg)"
} else {
  Write-Output 'RESULT: 未识别响应'
}
