@echo off
chcp 65001 >nul
cd /d "%~dp0"
title GCB 平台同步代理
echo 平台同步代理运行中，请保持此窗口开启。
echo 关闭窗口后，网页的运营平台同步将不可用。
echo.
node platform-relay\agent.mjs
echo.
echo 代理已停止。
pause
