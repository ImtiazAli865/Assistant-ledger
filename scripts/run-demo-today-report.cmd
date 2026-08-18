@echo off
cd /d D:\ledger-mcp
echo ---- %date% %time% ---- >> logs\demo-today-report.log
"C:\Program Files\nodejs\node.exe" scripts\demo-today-report.js >> logs\demo-today-report.log 2>&1
