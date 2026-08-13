@echo off
cd /d D:\ledger-mcp
echo ---- %date% %time% ---- >> logs\ledgerflow-weekly.log
"C:\Program Files\nodejs\node.exe" scripts\ledgerflow-weekly.js >> logs\ledgerflow-weekly.log 2>&1
