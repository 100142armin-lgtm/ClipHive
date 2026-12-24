@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (
  echo 首次运行，正在安装依赖，请稍候...
  call npm install
)
if not exist dist\index.html (
  echo 正在构建界面...
  call npm run build
)
start "" "node_modules\electron\dist\electron.exe" .
