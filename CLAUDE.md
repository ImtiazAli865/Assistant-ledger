# LedgerFlow Project Skills

This project defines the following conversational skills. When the user's message matches a
trigger phrase (case-insensitive), run the associated command and report the result.

## 1. Notion Sync
**Triggers:** "notion sync", "sync to notion"
**Run:** `node scripts/sync-to-notion.js`

## 2. WhatsApp PDF
**Triggers:** "send whatsapp pdf", "whatsapp pdf"
**Run:** `node scripts/whatsapp-send.js`

## 3. Weekly Summary
**Triggers:** "send weekly summary", "weekly summary"
**Run:** `node scripts/ledgerflow-weekly.js`

## 4. LedgerFlow Data
**Triggers:** "show ledgerflow data", "ledgerflow data"
**Action:** Read the LedgerFlow database and show a summary (do not run a script — query the
data source directly, e.g. via the `ledger` MCP tools or Notion, and present a concise summary).

## 5. Send Balance WhatsApp
**Triggers:** "send balance to whatsapp", "send balance whatsapp", "whatsapp balance"
**Run:** `node scripts/send-balance-whatsapp.js`
