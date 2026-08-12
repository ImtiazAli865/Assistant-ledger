@echo off
cd /d D:\ledger-mcp
echo ---- %date% %time% ---- >> logs\notion-sync.log
"C:\Program Files\nodejs\node.exe" scripts\sync-to-notion.js >> logs\notion-sync.log 2>&1
