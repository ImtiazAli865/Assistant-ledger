@echo off
cd /d D:\ledger-mcp
echo ---- %date% %time% ---- >> logs\balance-whatsapp.log
"C:\Program Files\nodejs\node.exe" scripts\send-balance-whatsapp.js >> logs\balance-whatsapp.log 2>&1
