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
    try {
      return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } catch (err) {
      throw new Error(
        "FIREBASE_SERVICE_ACCOUNT_JSON is set but is not valid JSON. " +
          "Make sure the entire my-ledger.json contents were pasted in as a single value."
      );
    }
  }

  const fallbackPath = path.join(process.cwd(), "..", "my-ledger.json");
  try {
    return JSON.parse(readFileSync(fallbackPath, "utf8"));
  } catch (err) {
    throw new Error(
      "Firebase credentials not found. Set the FIREBASE_SERVICE_ACCOUNT_JSON " +
        "environment variable to the full contents of my-ledger.json " +
        "(required in production; falls back to the local file only for dev)."
    );
  }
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
