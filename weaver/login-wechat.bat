@echo off
chcp 65001 >nul
cd /d "%~dp0.."
node weaver\cli.js login wechat
pause
