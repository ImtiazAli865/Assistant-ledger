@echo off
cd /d D:\ledger-mcp
echo ---- %date% %time% ---- >> logs\whatsapp-send.log
"C:\Program Files\nodejs\node.exe" scripts\whatsapp-send.js >> logs\whatsapp-send.log 2>&1
