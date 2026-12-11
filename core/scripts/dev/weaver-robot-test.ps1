# 泛微 OA 群机器人 sendMsg 联调脚本
# 用法: .\weaver-robot-test.ps1 [-AppKey xxx] [-AppSecret xxx] [-RobotToken xxx] [-Text "内容"]

param(
  [string]$Base       = 'http://192.168.2.241:20600',
  [string]$CorpId     = '52966bce2614a345c925fd1c1885709b',
  [string]$AppKey     = 'f29549787b423433265f5c63ced9ed80',
  [string]$AppSecret  = '9d13186ab707c000181fa9d754b98c1e',
  [string]$RobotToken = 'RenJaCNvI5o27IT_r5yLYgQXH0BeVXA_SmErIZcmxvI=',
  [string]$Text       = '测试消息，请忽略',
  # 接口注册的真实路径（来自应用管理 -> 接口详情 apiPath）
  [string]$ApiPath    = '/papi/openapi/sapi/em/msg/toim/robot/sendMsg'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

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
