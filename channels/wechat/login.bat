@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
node core\cli.js login wechat
pause
