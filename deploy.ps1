# 一键部署（Windows PowerShell）
#
# 用法：
#   1. 复制 deploy.example.env 为 deploy.env，填上你的服务器信息
#   2. 右键「使用 PowerShell 运行」本脚本
#
# 或直接改下面的默认值。

$ErrorActionPreference = 'Stop'

# ---- 配置（可用环境变量覆盖）----
$KEY   = if ($env:DEPLOY_KEY)    { $env:DEPLOY_KEY }    else { "$HOME\.ssh\id_rsa" }
$HOSTUSER = if ($env:DEPLOY_USER) { $env:DEPLOY_USER } else { 'root' }
$SERVER = if ($env:DEPLOY_HOST) { $env:DEPLOY_HOST } else { 'your-server-ip' }
$WEBROOT = if ($env:DEPLOY_WEBROOT) { $env:DEPLOY_WEBROOT } else { '/var/www/homepage' }
$APIDIR  = if ($env:DEPLOY_APIDIR)  { $env:DEPLOY_APIDIR }  else { '/opt/homepage-api' }
$SITEURL = if ($env:DEPLOY_URL)  { $env:DEPLOY_URL } else { 'https://example.com/' }
$SERVICE = if ($env:DEPLOY_SERVICE) { $env:DEPLOY_SERVICE } else { 'zhuye-api' }

$HOST = "${HOSTUSER}@${SERVER}"
$ROOT = $PSScriptRoot

Write-Host ''
Write-Host '=== 部署个人主页 ===' -ForegroundColor Cyan

# 1. 前端
Write-Host '[1/3] 上传前端…' -NoNewline
& scp.exe -i $KEY `
  "$ROOT\web\index.html" "$ROOT\web\avatar.svg" "$HOST`:$WEBROOT/"
if ($LASTEXITCODE -ne 0) { throw '前端上传失败' }
# 本地若有真实头像则一并上传（仓库里只放占位 SVG）
if (Test-Path "$ROOT\web\avatar.jpg") {
  & scp.exe -i $KEY "$ROOT\web\avatar.jpg" "$HOST`:$WEBROOT/avatar.jpg"
}
Write-Host ' OK' -ForegroundColor Green

# 2. API
Write-Host '[2/3] 上传 API…' -NoNewline
& scp.exe -i $KEY `
  "$ROOT\api\server.js" "$HOST`:$APIDIR/"
if ($LASTEXITCODE -ne 0) { throw 'API 上传失败' }
# 本地若有自备的 wbi.js（投稿列表用），一并上传
if (Test-Path "$ROOT\api\wbi.js") {
  & scp.exe -i $KEY "$ROOT\api\wbi.js" "$HOST`:$APIDIR/"
}
Write-Host ' OK' -ForegroundColor Green

# 3. 重启服务
Write-Host '[3/3] 重启 API 服务…' -NoNewline
& ssh.exe -i $KEY $HOST `
  "mkdir -p $APIDIR/wallcache $APIDIR/imgcache && node --check $APIDIR/server.js && systemctl restart $SERVICE && sleep 1 && systemctl is-active $SERVICE"
if ($LASTEXITCODE -ne 0) { throw '服务重启失败' }

Write-Host ''
Write-Host '✅ 部署完成' -ForegroundColor Green
Write-Host "   $SITEURL" -ForegroundColor Cyan
Write-Host ''
