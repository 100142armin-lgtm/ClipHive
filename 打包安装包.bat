@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   ClipHive 影巢 - Windows 安装包一键打包工具
echo ============================================
echo.
echo [1/2] 正在编译前端界面...
call npm run build
if errorlevel 1 (
  echo [错误] 前端编译失败，请检查上方报错。
  pause
  exit /b 1
)
echo.
echo [2/2] 正在生成 ClipHive-Setup 安装程序...
call npx electron-builder --win
if errorlevel 1 (
  echo [错误] 打包失败（首次打包需要联网下载 Electron 打包组件，请确认网络畅通）。
  pause
  exit /b 1
)
echo.
echo ============================================
echo   打包完成！安装包已生成在 release\ 目录中
echo ============================================
explorer "%~dp0release"
pause
