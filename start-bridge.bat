@echo off
chcp 65001 >nul
title Мост робота-пылесоса
cd /d "%~dp0"
set ADAPTER=libos

:loop
echo [%date% %time%] Запуск моста (адаптер libos)...
node "bridge\server.js"
echo [%date% %time%] Мост остановлен, перезапуск через 3 сек...
timeout /t 3 /nobreak >nul
goto loop
