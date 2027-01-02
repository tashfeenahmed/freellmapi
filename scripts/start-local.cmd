@echo off
rem Double-click to run FreeLLMAPI and open the agent workbench. Close this window to stop it.
title FreeLLMAPI
cd /d "%~dp0.."
node scripts\start-local.mjs %*
if errorlevel 1 pause
