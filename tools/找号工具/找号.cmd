@echo off
chcp 65001 >nul
title 找号工具
cd /d "%~dp0"

if exist "%~dp0node.exe" (
  "%~dp0node.exe" "%~dp0find-official.cjs" %*
) else (
  node "%~dp0find-official.cjs" %*
)

echo.
echo ------------------------------------------------
echo  跑完了。结果文件在桌面上，名字以「找号结果」开头。
echo  把它发回去就行。如果提示被拦，先别重试，换个网络再来。
echo ------------------------------------------------
pause
