import { readFileSync } from "fs";
import path from "path";
import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

let app: App | undefined;

// Local dev: reuse the ledger-mcp service account file from the repo root
// (the same my-ledger.json server.js uses). In production, set
// FIREBASE_SERVICE_ACCOUNT_JSON to the full service account JSON instead.
function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }
  const fallbackPath = path.join(process.cwd(), "..", "my-ledger.json");
  return JSON.parse(readFileSync(fallbackPath, "utf8"));
}

function getApp(): App {
  if (!app) {
    const existing = getApps();
    app = existing.length > 0 ? existing[0] : initializeApp({ credential: cert(loadServiceAccount()) });
  }
  return app;
}

export function getDb(): Firestore {
  return getFirestore(getApp());
}
