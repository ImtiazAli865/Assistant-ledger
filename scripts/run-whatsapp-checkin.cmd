@echo off
cd /d D:\ledger-mcp
echo ---- %date% %time% ---- >> logs\whatsapp-checkin.log
"C:\Program Files\nodejs\node.exe" scripts\check-whatsapp-send.js >> logs\whatsapp-checkin.log 2>&1
