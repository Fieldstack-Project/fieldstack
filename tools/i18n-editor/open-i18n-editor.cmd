@echo off
chcp 65001 >nul
title Fieldstack i18n editor
cd /d "%~dp0..\.."
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or later is required: https://nodejs.org
  pause
  exit /b 1
)
node tools\i18n-editor\server.mjs
if errorlevel 1 pause
