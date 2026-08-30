"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactElement } from "react";
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";

type ChatEvent =
  | { type: "status"; phase: "thinking" }
  | { type: "status"; phase: "tool"; tool: string }
  | { type: "status"; phase: "done" }
  | { type: "answer"; text: string }
  | { type: "error"; message: string }
  | { type: "card_update"; card: StationKey; state: "loading"; label: string }
  | { type: "card_update"; card: StationKey; state: "error"; label: string }
  | { type: "card_update"; card: "ledger"; state: "success"; worker: string | null; count: number }
  | { type: "card_update"; card: "balance"; state: "success"; worker: string | null; amount: number }
  | { type: "card_update"; card: "payments"; state: "success"; worker: string; amount: number }
  | { type: "card_update"; card: "reports"; state: "success" };

type LogEntry = { id: number; label: string };
type Phase = "idle" | "thinking" | "tool" | "done";

// Minimal typing for the Web Speech API — not part of TS's DOM lib, and only
// the constructor + fields this file actually touches are declared here.
interface SpeechRecognitionAlternative {
  transcript: string;
}
interface SpeechRecognitionResult {
  readonly length: number;
  isFinal: boolean;
  [index: number]: SpeechRecognitionAlternative;
}
interface SpeechRecognitionResultList {
  readonly length: number;
  [index: number]: SpeechRecognitionResult;
}
interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}
interface SpeechRecognitionErrorEvent extends Event {
  error: string;
}
interface SpeechRecognition extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
}

declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognition;
    webkitSpeechRecognition?: new () => SpeechRecognition;
  }
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognition) | null {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition ?? window.webkitSpeechRecognition ?? null;
}

// Browser support never changes at runtime, so no subscription is needed —
// this just gives SSR (no `window`) and the client's first paint the same
// answer, then lets the client re-check without an effect-driven setState.
function subscribeNever() {
  return () => {};
}
function getMicSupportedSnapshot(): boolean {
  return getSpeechRecognitionCtor() !== null;
}
function getMicSupportedServerSnapshot(): boolean {
  return false;
}

function getTtsSupportedSnapshot(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}
function getTtsSupportedServerSnapshot(): boolean {
  return false;
}

// Persisted voice-output toggle, exposed as an external store (rather than
// useState+useEffect) so reading it back on mount never needs an
// effect-driven setState — useSyncExternalStore's getServerSnapshot keeps
// the first client paint matching SSR, then the real localStorage value
// takes over immediately after.
const VOICE_ENABLED_KEY = "ledgerflow-voice-enabled";
let voiceEnabledListeners: Array<() => void> = [];
let voiceEnabledCache: boolean | null = null;

function getVoiceEnabledSnapshot(): boolean {
  if (voiceEnabledCache === null) {
    const saved = window.localStorage.getItem(VOICE_ENABLED_KEY);
    voiceEnabledCache = saved === null ? true : saved === "1";
  }
  return voiceEnabledCache;
}
function getVoiceEnabledServerSnapshot(): boolean {
  return true;
}
function subscribeVoiceEnabled(listener: () => void): () => void {
  voiceEnabledListeners.push(listener);
  return () => {
    voiceEnabledListeners = voiceEnabledListeners.filter((l) => l !== listener);
  };
}
function setVoiceEnabledPersisted(value: boolean) {
  voiceEnabledCache = value;
  window.localStorage.setItem(VOICE_ENABLED_KEY, value ? "1" : "0");
  for (const listener of voiceEnabledListeners) listener();
}

// Voice languages keyed by which language the answer text is actually in.
// `primary` is the true target language family and must be fully exhausted
// (a male voice, then any voice) before ever trying `fallback` — otherwise a
// male voice in the wrong language (e.g. English) would outrank a correctly
// -matched but female voice in the right language (e.g. Hindi), which reads
// far worse than a gender mismatch.
const VOICE_LANG_TIERS: Record<"ur" | "en", { primary: string[]; fallback: string[] }> = {
  ur: { primary: ["ur-PK", "hi-IN"], fallback: ["en-IN", "en-US", "en-GB"] },
  en: { primary: ["en-IN", "en-US", "en-GB"], fallback: ["hi-IN", "ur-PK"] },
};

// Roman-Urdu function words/particles that show up in almost every Urdu
// clause ("hai", "ka", "ki", "mein", ...) but essentially never in genuine
// English sentences — a couple of hits is a reliable enough signal since
// the system prompt already makes the model answer in the asker's language.
const URDU_MARKERS = [
  " hai", " hain", " ka ", " ki ", " ke ", " ko ", " se ", " mein", " aur ",
  " kya", " nahi", " kar", " raha", " rahi", " rahe", " sirf", " abhi",
  " kitna", " kitni", " sab", " liye", " banta", " bante", " chahiye",
  " karein", " dein", " lein", " hoon", " tha ", " thi ", " the ", " ji ",
  " apna", " apni",
];

function detectReplyLanguage(text: string): "ur" | "en" {
  const padded = ` ${text.toLowerCase()} `;
  const urduHits = URDU_MARKERS.reduce((count, marker) => count + (padded.includes(marker) ? 1 : 0), 0);
  return urduHits >= 2 ? "ur" : "en";
}

// Auto listening mode config. Wake-word detection (a continuous
// SpeechRecognition instance listening for "hey ledger") turned out to be
// unreliable on localhost HTTP — Chrome/Edge's recognizer needs a live
// connection to the browser vendor's speech service even for "offline"
// dictation, and a `localhost` origin doesn't get the same treatment a real
// HTTPS origin does, so it kept failing with "network" errors before ever
// hearing anything. Volume monitoring needs no speech-to-text at all until
// the user is actually already talking, so it isn't exposed to that failure
// mode: getUserMedia + AnalyserNode both work on localhost with plain HTTP.
const AUTO_VOLUME_CHECK_MS = 100;
const AUTO_VOLUME_RMS_THRESHOLD = 0.02;
const AUTO_LOUD_STREAK_REQUIRED = 3;
const AUTO_CAPTURE_MAX_MS = 6000;
const AUTO_CAPTURE_SILENCE_MS = 1200;
const AUTO_RESUME_DELAY_MS = 2000;

// Persisted manual/auto listening-mode toggle, exposed as an external store
// for the same reason as the voice-output toggle above: reading it back on
// mount must never need an effect-driven setState.
const LISTEN_MODE_KEY = "ledgerflow-listen-mode";
type ListenMode = "manual" | "auto";
let listenModeListeners: Array<() => void> = [];
let listenModeCache: ListenMode | null = null;

function getListenModeSnapshot(): ListenMode {
  if (listenModeCache === null) {
    listenModeCache = window.localStorage.getItem(LISTEN_MODE_KEY) === "auto" ? "auto" : "manual";
  }
  return listenModeCache;
}
function getListenModeServerSnapshot(): ListenMode {
  return "manual";
}
function subscribeListenMode(listener: () => void): () => void {
  listenModeListeners.push(listener);
  return () => {
    listenModeListeners = listenModeListeners.filter((l) => l !== listener);
  };
}
function setListenModePersisted(value: ListenMode) {
  listenModeCache = value;
  window.localStorage.setItem(LISTEN_MODE_KEY, value);
  for (const listener of listenModeListeners) listener();
}

// Name-based heuristic for picking a male-sounding system voice — the
// SpeechSynthesisVoice API exposes no gender field, so this is the only
// signal available across browsers/OSes.
const MALE_VOICE_HINTS = ["male", "david", "mark", "guy", "ravi", "hemant", "man"];
const FEMALE_VOICE_HINTS = ["female", "zira", "susan", "heera", "woman", "samantha"];

function isLikelyMaleVoice(voice: SpeechSynthesisVoice): boolean {
  const name = voice.name.toLowerCase();
  if (FEMALE_VOICE_HINTS.some((hint) => name.includes(hint))) return false;
  return MALE_VOICE_HINTS.some((hint) => name.includes(hint));
}

function loadSpeechVoices(): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve) => {
    const existing = window.speechSynthesis.getVoices();
    if (existing.length > 0) {
      resolve(existing);
      return;
    }
    const handleVoicesChanged = () => {
      window.speechSynthesis.removeEventListener("voiceschanged", handleVoicesChanged);
      resolve(window.speechSynthesis.getVoices());
    };
    window.speechSynthesis.addEventListener("voiceschanged", handleVoicesChanged);
  });
}

function findVoiceForLangs(
  voices: SpeechSynthesisVoice[],
  langs: string[],
  requireMale: boolean
): SpeechSynthesisVoice | null {
  for (const lang of langs) {
    const exact = voices.find(
      (v) => v.lang?.toLowerCase() === lang.toLowerCase() && (!requireMale || isLikelyMaleVoice(v))
    );
    if (exact) return exact;
  }
  for (const lang of langs) {
    const prefix = lang.split("-")[0].toLowerCase();
    const partial = voices.find(
      (v) => v.lang?.toLowerCase().startsWith(prefix) && (!requireMale || isLikelyMaleVoice(v))
    );
    if (partial) return partial;
  }
  return null;
}

// Prefers a male voice matching the reply's language, but never drops the
// language match just to get a male voice — the whole `primary` language
// family (male, then any gender) is exhausted before `fallback` is even
// considered, since a wrong-language voice reads worse than a wrong-gender one.
function pickSpeechVoice(voices: SpeechSynthesisVoice[], replyLang: "ur" | "en"): SpeechSynthesisVoice | null {
  const { primary, fallback } = VOICE_LANG_TIERS[replyLang];
  return (
    findVoiceForLangs(voices, primary, true) ??
    findVoiceForLangs(voices, primary, false) ??
    findVoiceForLangs(voices, fallback, true) ??
    findVoiceForLangs(voices, fallback, false) ??
    voices.find(isLikelyMaleVoice) ??
    voices[0] ??
    null
  );
}

// Naat/audio player: trigger phrases (matched as a substring, case-insensitive,
// so both typed and voice-captured phrasing like "please naat lagao" still
// hits) that play a random MP4 from public/naats instead of going to the chat API.
const NAAT_TRIGGERS = ["naat lagao", "naat chala do", "thak gaya", "kuch lagao", "play naat"];
const NAAT_RESPONSE_TEXT = "Ji zaroor, lijiye shukriya aapki mehnat ka";

function matchesNaatTrigger(text: string): boolean {
  const t = text.toLowerCase();
  return NAAT_TRIGGERS.some((trigger) => t.includes(trigger));
}

function naatTrackLabel(file: string): string {
  return file.replace(/\.mp4$/i, "");
}

type ToolKey =
  | "list_workers"
  | "get_balance"
  | "total_payment"
  | "profit_report"
  | "add_payment"
  | "send_whatsapp_report";

function IconUsers() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="7" cy="6" r="3" stroke="currentColor" strokeWidth="1.5" />
      <path d="M2 17c0-3 2.5-5 5-5s5 2 5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="14.5" cy="7" r="2.3" stroke="currentColor" strokeWidth="1.5" />
      <path d="M12.8 17c.3-2.4 2-4.2 4.2-4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconScale() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M10 2v16M10 5l-5.5 1M10 5l5.5 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M4.5 6l-2.5 5a2.5 2.5 0 0 0 5 0l-2.5-5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M15.5 7l-2.5 5a2.5 2.5 0 0 0 5 0l-2.5-5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M6 18h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconReceipt() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M5 2h10v16l-2-1.3L11 18l-2-1.3L7 18l-2-1.3V2Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M7.5 6h5M7.5 9h5M7.5 12h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconChart() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M3 13.5l4.2-4.6 3 3 5.8-6.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M12 5.5h4v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 17h14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconPlusCircle() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="10" cy="10" r="7.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10 6.5v7M6.5 10h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconSend() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M17.5 2.5 9 11M17.5 2.5 12.3 17.2a.5.5 0 0 1-.93.03L9 11m8.5-8.5L2.8 7.7a.5.5 0 0 0 .03.93L9 11"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconMic() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x={7} y={2} width={6} height={11} rx={3} stroke="currentColor" strokeWidth="1.5" />
      <path d="M4 9.5a6 6 0 0 0 12 0" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M10 15.5V18M7 18h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconSpeaker() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M3 7.5h3l4.5-4v13l-4.5-4H3v-5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M13.2 6.5a4.8 4.8 0 0 1 0 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M15.5 4.2a8.2 8.2 0 0 1 0 11.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconSpeakerOff() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M3 7.5h3l4.5-4v13l-4.5-4H3v-5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M13 7.5l4.5 5M17.5 7.5 13 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconStop() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x={4.5} y={4.5} width={11} height={11} rx={2} fill="currentColor" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M5.5 3.5v13l11-6.5-11-6.5Z" fill="currentColor" />
    </svg>
  );
}

function IconPause() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x={4.5} y={3.5} width={4} height={13} rx={1} fill="currentColor" />
      <rect x={11.5} y={3.5} width={4} height={13} rx={1} fill="currentColor" />
    </svg>
  );
}

// The four "stations" the office and the orb hub both organize around. Every
// ledger tool maps to exactly one, so the whole UI (tool cards, orb hub
// lines, and the 3D office) shares a single color + label per station.
type StationKey = "ledger" | "balance" | "payments" | "reports";

const STATION_ORDER: StationKey[] = ["ledger", "balance", "payments", "reports"];

const STATION_META: Record<StationKey, { label: string; color: number; hex: string }> = {
  ledger: { label: "Ledger", color: 0x5cc8f2, hex: "#5cc8f2" },
  balance: { label: "Balance", color: 0x4fd67a, hex: "#4fd67a" },
  payments: { label: "Payments", color: 0xf2c14f, hex: "#f2c14f" },
  reports: { label: "Reports", color: 0xb98cf2, hex: "#b98cf2" },
};

const STATION_ICON: Record<StationKey, string> = {
  ledger: "\u{1F4CB}",
  balance: "⚖️",
  payments: "\u{1F4B3}",
  reports: "\u{1F4CA}",
};

const STATION_UNIT: Record<StationKey, string> = {
  ledger: "ENTRIES",
  balance: "UNPAID",
  payments: "PAID",
  reports: "WORKERS",
};

// Live counters shown on each hub card — kept in one small client-side type
// (rather than importing lib/ledger.ts's LedgerStats) because this file is
// "use client" and lib/ledger.ts pulls in firebase-admin, which must never
// end up in the browser bundle.
type LedgerStats = {
  entriesCount: number;
  unpaidBalance: number;
  totalPaid: number;
  workersCount: number;
};

function stationRawValue(key: StationKey, stats: LedgerStats | null): number | null {
  if (!stats) return null;
  switch (key) {
    case "ledger":
      return stats.entriesCount;
    case "balance":
      return stats.unpaidBalance;
    case "payments":
      return stats.totalPaid;
    case "reports":
      return stats.workersCount;
  }
}

function formatStationValue(key: StationKey, n: number): string {
  const rounded = Math.round(n).toLocaleString("en-IN");
  return key === "balance" || key === "payments" ? `Rs. ${rounded}` : rounded;
}

const STATS_POLL_MS = 30_000;

// Polls the live ledger stats every 30s for the hub cards. Server-computed
// (via /api/stats, backed by firebase-admin) since Firestore access here
// isn't available client-side.
function useLedgerStats() {
  const [stats, setStats] = useState<LedgerStats | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch("/api/stats", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as LedgerStats;
        if (!cancelled) setStats(data);
      } catch {
        // Network hiccup — keep showing the last known values.
      }
    }

    load();
    const id = setInterval(load, STATS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return stats;
}

// Animates a displayed number toward `target` whenever it changes, so hub
// card values count up/down instead of jumping.
function useCountUp(target: number, durationMs = 800): number {
  const [display, setDisplay] = useState(target);
  const displayRef = useRef(target);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    const from = displayRef.current;
    if (from === target) return;
    const start = performance.now();

    function tick(now: number) {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const value = from + (target - from) * eased;
      displayRef.current = value;
      setDisplay(value);
      if (t < 1) rafRef.current = requestAnimationFrame(tick);
    }

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [target, durationMs]);

  return display;
}

// Content a card shows in place of its default icon/name + live stat, driven
// by the last tool call that targeted it (see the "card_update" SSE events
// in /api/chat). Undefined fields fall back to the card's normal default
// rendering, so e.g. a "loading" state can override just the header label
// while the value row keeps showing the live stat underneath.
type CardDynamicState = {
  status: "loading" | "success" | "error";
  headerLabel: string;
  valueLabel?: string;
  colorOverride?: string;
  flash?: boolean;
};

const CARD_REVERT_MS = 10_000;
const CARD_STAGE_MS = 1400;
const CARD_DUE_COLOR = "#ff6b5c";

function formatWorkerAmount(n: number): string {
  return `Rs. ${Math.round(Math.abs(n)).toLocaleString("en-IN")}`;
}

// Tracks each card's transient "what just happened" content. A card_update
// event both sets/refreshes the state and (re)arms a 10s-inactivity timer
// that reverts that card to its default display — matching the other three
// cards' idle look once nothing has queried it recently.
function useCardDynamics() {
  const [state, setState] = useState<Partial<Record<StationKey, CardDynamicState>>>({});
  const revertTimers = useRef<Partial<Record<StationKey, ReturnType<typeof setTimeout>>>>({});
  const stageTimers = useRef<Partial<Record<StationKey, ReturnType<typeof setTimeout>>>>({});

  useEffect(() => {
    const revertTimersAtMount = revertTimers.current;
    const stageTimersAtMount = stageTimers.current;
    return () => {
      Object.values(revertTimersAtMount).forEach((id) => id && clearTimeout(id));
      Object.values(stageTimersAtMount).forEach((id) => id && clearTimeout(id));
    };
  }, []);

  function set(card: StationKey, next: CardDynamicState | null) {
    setState((prev) => ({ ...prev, [card]: next ?? undefined }));

    const prevRevert = revertTimers.current[card];
    if (prevRevert) clearTimeout(prevRevert);
    if (next) {
      revertTimers.current[card] = setTimeout(() => {
        setState((prev) => ({ ...prev, [card]: undefined }));
      }, CARD_REVERT_MS);
    }
  }

  function setStaged(card: StationKey, first: CardDynamicState, second: CardDynamicState) {
    set(card, first);
    const prevStage = stageTimers.current[card];
    if (prevStage) clearTimeout(prevStage);
    stageTimers.current[card] = setTimeout(() => set(card, second), CARD_STAGE_MS);
  }

  function handle(event: Extract<ChatEvent, { type: "card_update" }>) {
    if (event.state === "loading") {
      set(event.card, { status: "loading", headerLabel: event.label });
      return;
    }
    if (event.state === "error") {
      set(event.card, { status: "error", headerLabel: event.label, colorOverride: STATION_META.payments.hex });
      return;
    }
    switch (event.card) {
      case "ledger": {
        const header = event.worker ? event.worker.toUpperCase() : "ALL WORKERS";
        set("ledger", { status: "success", headerLabel: header, valueLabel: `${event.count} ENTRIES` });
        break;
      }
      case "balance": {
        const header = event.worker ? event.worker.toUpperCase() : "ALL WORKERS";
        const due = event.amount > 0;
        set("balance", {
          status: "success",
          headerLabel: header,
          valueLabel: due ? `${formatWorkerAmount(event.amount)} DUE` : "Rs. 0 UNPAID",
          colorOverride: due ? CARD_DUE_COLOR : STATION_META.balance.hex,
        });
        break;
      }
      case "payments": {
        setStaged(
          "payments",
          { status: "success", headerLabel: "PAYMENT ADDED", flash: true },
          {
            status: "success",
            headerLabel: event.worker.toUpperCase(),
            valueLabel: `${formatWorkerAmount(event.amount)} ✓`,
          }
        );
        break;
      }
      case "reports": {
        setStaged(
          "reports",
          { status: "success", headerLabel: "REPORT READY ✓" },
          { status: "success", headerLabel: "FINALIZED ✓", colorOverride: STATION_META.balance.hex }
        );
        break;
      }
    }
  }

  return { cardDynamics: state, handleCardUpdate: handle };
}

const TOOL_STATION: Record<string, StationKey> = {
  list_workers: "ledger",
  get_balance: "balance",
  add_payment: "payments",
  total_payment: "reports",
  profit_report: "reports",
  send_whatsapp_report: "reports",
};

const TOOLS: Array<{
  key: ToolKey;
  title: string;
  description: string;
  activeLabel: string;
  color: string;
  Icon: () => React.JSX.Element;
}> = [
  { key: "list_workers", title: "Workers", description: "Directory & roster", activeLabel: "Pulling worker list…", color: STATION_META.ledger.hex, Icon: IconUsers },
  { key: "get_balance", title: "Balances", description: "Outstanding & paid", activeLabel: "Checking balances…", color: STATION_META.balance.hex, Icon: IconScale },
  { key: "add_payment", title: "Ledger Entry", description: "Record new payment", activeLabel: "Recording payment…", color: STATION_META.payments.hex, Icon: IconPlusCircle },
  { key: "total_payment", title: "Payments", description: "Totals & history", activeLabel: "Totaling payments…", color: STATION_META.reports.hex, Icon: IconReceipt },
  { key: "profit_report", title: "Reports", description: "Profit summary", activeLabel: "Building profit report…", color: STATION_META.reports.hex, Icon: IconChart },
  { key: "send_whatsapp_report", title: "WhatsApp", description: "Send balance PDF", activeLabel: "Sending WhatsApp report…", color: STATION_META.reports.hex, Icon: IconSend },
];

const PANEL_STATUS: Record<Phase, { label: string; note: string }> = {
  idle: { label: "Idle", note: "Awaiting a question" },
  thinking: { label: "Thinking", note: "Assistant is analyzing your question" },
  tool: { label: "Running", note: "Executing a ledger tool" },
  done: { label: "Done", note: "Response ready" },
};

// Symmetric "hub" wiring: two stations feed in from the left, two from the
// right, both curving into the orb at vertical-center — so the orb reads as
// a hub connected to all four stations rather than a one-sided fan.
const LEFT_STATIONS: StationKey[] = ["ledger", "balance"];
const RIGHT_STATIONS: StationKey[] = ["payments", "reports"];
const HUB_VIEWBOX_W = 100;
const HUB_VIEWBOX_H = 150;
const HUB_CONVERGE_Y = HUB_VIEWBOX_H / 2;
const HUB_NODE_YS = [42, 108];

function leftCurveD(y: number) {
  return `M 30,${y} C 62,${y} 84,${HUB_CONVERGE_Y} ${HUB_VIEWBOX_W},${HUB_CONVERGE_Y}`;
}

function rightCurveD(y: number) {
  return `M ${HUB_VIEWBOX_W - 30},${y} C ${HUB_VIEWBOX_W - 62},${y} ${HUB_VIEWBOX_W - 84},${HUB_CONVERGE_Y} 0,${HUB_CONVERGE_Y}`;
}

// --- Earth globe ------------------------------------------------------
//
// A textured sphere (NASA "Blue Marble" atmosphere texture from the
// three.js examples) with a Fresnel-rim atmosphere shell and a field of
// independently orbiting "satellite" particles. No external model/asset
// beyond the one texture image.

const EARTH_TEXTURE_URL =
  "https://raw.githubusercontent.com/mrdoob/three.js/master/examples/textures/planets/earth_atmos_2048.jpg";

const GLOBE_ROTATION_PERIOD_S = 20; // one full spin every 20s at idle
const GLOBE_BASE_ANGULAR_SPEED = (Math.PI * 2) / GLOBE_ROTATION_PERIOD_S;
const SATELLITE_PARTICLE_COUNT = 360;

// Deterministic PRNG (mulberry32) so the satellite scatter is stable across
// renders/reloads instead of reshuffling on every mount.
function mulberry32(seed: number): () => number {
  let a = seed;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Each satellite particle orbits the globe on its own randomly-oriented
// circular plane (basisU/basisV span that plane) at its own radius/speed/
// phase — independent of the globe's own spin, like real satellites.
type SatelliteField = {
  basisU: Float32Array;
  basisV: Float32Array;
  radius: Float32Array;
  speed: Float32Array;
  phase: Float32Array;
  scale: Float32Array;
  colorMix: Float32Array;
};

function buildSatelliteField(count: number): SatelliteField {
  const rng = mulberry32(0x53415431); // arbitrary fixed seed, just for determinism
  const basisU = new Float32Array(count * 3);
  const basisV = new Float32Array(count * 3);
  const radius = new Float32Array(count);
  const speed = new Float32Array(count);
  const phase = new Float32Array(count);
  const scale = new Float32Array(count);
  const colorMix = new Float32Array(count);

  const up = new THREE.Vector3(0, 1, 0);
  const alt = new THREE.Vector3(1, 0, 0);

  for (let i = 0; i < count; i++) {
    const axis = new THREE.Vector3(rng() - 0.5, rng() - 0.5, rng() - 0.5).normalize();
    const arbitrary = Math.abs(axis.dot(up)) < 0.9 ? up : alt;
    const u = new THREE.Vector3().crossVectors(axis, arbitrary).normalize();
    const v = new THREE.Vector3().crossVectors(axis, u).normalize();

    basisU[i * 3] = u.x;
    basisU[i * 3 + 1] = u.y;
    basisU[i * 3 + 2] = u.z;
    basisV[i * 3] = v.x;
    basisV[i * 3 + 1] = v.y;
    basisV[i * 3 + 2] = v.z;
    radius[i] = 1.16 + rng() * 0.6;
    speed[i] = (0.12 + rng() * 0.45) * (rng() < 0.5 ? -1 : 1);
    phase[i] = rng() * Math.PI * 2;
    scale[i] = 0.5 + rng() * 1.2;
    colorMix[i] = rng();
  }

  return { basisU, basisV, radius, speed, phase, scale, colorMix };
}

// Writes each satellite's current orbit position into `out` (a flat xyz
// position buffer) for time `t` (seconds); called every frame.
function updateSatellitePositions(field: SatelliteField, out: Float32Array, t: number) {
  const { basisU, basisV, radius, speed, phase } = field;
  const count = radius.length;
  for (let i = 0; i < count; i++) {
    const angle = phase[i] + t * speed[i];
    const cos = Math.cos(angle) * radius[i];
    const sin = Math.sin(angle) * radius[i];
    out[i * 3] = basisU[i * 3] * cos + basisV[i * 3] * sin;
    out[i * 3 + 1] = basisU[i * 3 + 1] * cos + basisV[i * 3 + 1] * sin;
    out[i * 3 + 2] = basisU[i * 3 + 2] * cos + basisV[i * 3 + 2] * sin;
  }
}

const SATELLITE_VERTEX_SHADER = `
  attribute float aScale;
  attribute float aPhase;
  attribute vec3 aColor;
  uniform float uTime;
  uniform float uSizeScale;
  varying float vTwinkle;
  varying vec3 vColor;
  void main() {
    vColor = aColor;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vTwinkle = 0.55 + 0.45 * sin(uTime * 2.4 + aPhase);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = (7.0 * aScale * uSizeScale * vTwinkle) / -mvPosition.z;
  }
`;

const SATELLITE_FRAGMENT_SHADER = `
  uniform float uBrightness;
  varying float vTwinkle;
  varying vec3 vColor;
  void main() {
    vec2 c = gl_PointCoord - vec2(0.5);
    float d = length(c);
    if (d > 0.5) discard;
    float soft = 1.0 - smoothstep(0.2, 0.5, d);
    float glow = uBrightness * vTwinkle;
    gl_FragColor = vec4(vColor * (0.7 + 0.5 * vTwinkle), glow * soft);
  }
`;

// Fresnel-rim atmosphere shell (classic "earth glow" technique): a slightly
// larger back-facing sphere whose brightness peaks at the silhouette edge
// and fades toward the center, so it reads as a thin glowing halo hugging
// the globe rather than a uniform tinted bubble.
const ATMOSPHERE_VERTEX_SHADER = `
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    vNormal = normalize(normalMatrix * normal);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewDir = normalize(-mvPosition.xyz);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const ATMOSPHERE_FRAGMENT_SHADER = `
  uniform vec3 uColor;
  uniform float uIntensity;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  void main() {
    float rim = pow(0.68 - dot(vNormal, vViewDir), 3.0);
    gl_FragColor = vec4(uColor, clamp(rim * uIntensity, 0.0, 1.0));
  }
`;

type ThreeOrbState = {
  renderer: THREE.WebGLRenderer;
  composer: EffectComposer;
  reducedMotion: boolean;
  renderStatic: () => void;
};

// Synthetic amplitude curve used to pulse the globe while TTS is speaking —
// there's no real audio signal to sample there, so two out-of-phase sine
// waves approximate the same lively, uneven pulse the mic-driven listening
// state gets from micLevelRef.
function speakingPulseLevel(timeMs: number): number {
  return Math.min(1, 0.35 + 0.35 * Math.abs(Math.sin(timeMs / 130)) + 0.2 * Math.abs(Math.sin(timeMs / 310)));
}

function globeTargetsForPhase(phase: Phase, speaking: boolean) {
  const active = phase === "thinking" || phase === "tool";
  return {
    rotationSpeedMult: active ? 4.5 : speaking ? 1.6 : 1,
    atmosphereIntensity: active ? 0.95 : speaking ? 0.8 : 0.5,
    satelliteBrightness: active ? 1.25 : 1,
    bloomStrength: speaking ? 0.7 : active ? 0.62 : 0.45,
  };
}

// Plain WebGL via Three.js (no React Three Fiber). The scene, renderer, and
// render loop are created once on mount and read the latest phase through a
// ref, so tool-call state changes don't tear down/recreate the WebGL context.
function ThreeOrb({
  phase,
  listening,
  speaking,
  micLevelRef,
}: {
  phase: Phase;
  listening: boolean;
  speaking: boolean;
  micLevelRef: React.RefObject<number>;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef(phase);
  const listeningRef = useRef(listening);
  const speakingRef = useRef(speaking);
  const stateRef = useRef<ThreeOrbState | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
    listeningRef.current = listening;
    speakingRef.current = speaking;
    if (stateRef.current?.reducedMotion) {
      stateRef.current.renderStatic();
    }
  }, [phase, listening, speaking]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = mountRef.current;
    if (!canvas || !container) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const ATMOSPHERE_COLOR = new THREE.Color(0x00d4ff);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 20);
    camera.position.z = 3.4;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;

    // --- Earth sphere ---
    const earthGroup = new THREE.Group();
    const textureLoader = new THREE.TextureLoader();
    const earthTexture = textureLoader.load(EARTH_TEXTURE_URL);
    earthTexture.colorSpace = THREE.SRGBColorSpace;
    earthTexture.anisotropy = 4;
    const earthMaterial = new THREE.MeshPhongMaterial({
      map: earthTexture,
      specular: new THREE.Color(0x223344),
      shininess: 6,
    });
    const earthMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 64), earthMaterial);
    earthGroup.add(earthMesh);
    scene.add(earthGroup);

    // Lighting: a fixed "sun" so the globe's spin reads as day/night rolling
    // under it, plus a dim cyan-tinted ambient fill so the night side never
    // goes fully black.
    const sunLight = new THREE.DirectionalLight(0xffffff, 2.2);
    sunLight.position.set(3, 1.6, 4.5);
    scene.add(sunLight);
    const ambientLight = new THREE.AmbientLight(0x3a5a7a, 1.9);
    scene.add(ambientLight);

    // Thin Fresnel-rim atmosphere glow, slightly larger than the globe.
    const atmosphereMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: ATMOSPHERE_COLOR.clone() },
        uIntensity: { value: 0.55 },
      },
      vertexShader: ATMOSPHERE_VERTEX_SHADER,
      fragmentShader: ATMOSPHERE_FRAGMENT_SHADER,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const atmosphereMesh = new THREE.Mesh(new THREE.SphereGeometry(1.09, 64, 64), atmosphereMaterial);
    scene.add(atmosphereMesh);

    // --- Orbiting satellite particles ---
    const satelliteField = buildSatelliteField(SATELLITE_PARTICLE_COUNT);
    const satellitePositions = new Float32Array(SATELLITE_PARTICLE_COUNT * 3);
    updateSatellitePositions(satelliteField, satellitePositions, 0);
    const satelliteColors = new Float32Array(SATELLITE_PARTICLE_COUNT * 3);
    const WHITE = new THREE.Color(0xffffff);
    const CYAN = new THREE.Color(0x00d4ff);
    for (let i = 0; i < SATELLITE_PARTICLE_COUNT; i++) {
      const mixed = WHITE.clone().lerp(CYAN, satelliteField.colorMix[i]);
      satelliteColors[i * 3] = mixed.r;
      satelliteColors[i * 3 + 1] = mixed.g;
      satelliteColors[i * 3 + 2] = mixed.b;
    }

    const satelliteGeometry = new THREE.BufferGeometry();
    satelliteGeometry.setAttribute("position", new THREE.BufferAttribute(satellitePositions, 3));
    satelliteGeometry.setAttribute("aScale", new THREE.BufferAttribute(satelliteField.scale, 1));
    satelliteGeometry.setAttribute("aPhase", new THREE.BufferAttribute(satelliteField.phase, 1));
    satelliteGeometry.setAttribute("aColor", new THREE.BufferAttribute(satelliteColors, 3));

    const satelliteMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSizeScale: { value: 1.0 },
        uBrightness: { value: 1.0 },
      },
      vertexShader: SATELLITE_VERTEX_SHADER,
      fragmentShader: SATELLITE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const satellitePoints = new THREE.Points(satelliteGeometry, satelliteMaterial);
    scene.add(satellitePoints);

    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.55, 0.4, 0.38);
    composer.addPass(bloomPass);
    composer.addPass(new OutputPass());

    function resize() {
      const w = container!.clientWidth;
      const h = container!.clientHeight;
      if (w === 0 || h === 0) return;
      const pixelRatio = Math.min(window.devicePixelRatio, 2);
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(w, h, false);
      composer.setPixelRatio(pixelRatio);
      composer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      // Drives the "AI" overlay text's font-size (see .ai-text-main/.ai-text-sub
      // in globals.css) so it scales with the globe's actual rendered size
      // rather than viewport width.
      container!.style.setProperty("--orb-size", `${w}px`);
    }
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    const baseCameraZ = camera.position.z;

    function applyGlowVar(intensity: number) {
      container!.style.setProperty("--ai-glow-intensity", intensity.toFixed(3));
    }

    function renderStatic() {
      const t = globeTargetsForPhase(phaseRef.current, speakingRef.current);
      atmosphereMaterial.uniforms.uIntensity.value = t.atmosphereIntensity;
      satelliteMaterial.uniforms.uBrightness.value = t.satelliteBrightness;
      bloomPass.strength = t.bloomStrength;
      applyGlowVar(t.atmosphereIntensity);
      composer.render();
    }

    let rafId = 0;
    if (reducedMotion) {
      renderStatic();
    } else {
      let lastTime = performance.now();
      const lerp = (a: number, b: number, f: number) => a + (b - a) * f;

      const animate = (time: number) => {
        const dt = Math.min(time - lastTime, 100);
        lastTime = time;
        const t = globeTargetsForPhase(phaseRef.current, speakingRef.current);
        // Frame-rate independent easing: converges toward the target smoothly
        // regardless of the interval between frames.
        const ease = 1 - Math.pow(0.001, dt / 1000);

        // While listening, live mic volume (0..1) boosts atmosphere
        // brightness on top of the phase target. While speaking, a
        // synthetic pulse curve stands in for mic volume so the globe reacts
        // the same way to the assistant's own voice.
        const reactive = listeningRef.current || speakingRef.current;
        const micLevel = listeningRef.current
          ? micLevelRef.current
          : speakingRef.current
          ? speakingPulseLevel(time)
          : 0;
        const atmosphereTarget = reactive
          ? Math.min(1.15, t.atmosphereIntensity + micLevel * 0.45)
          : t.atmosphereIntensity;

        earthGroup.rotation.y += GLOBE_BASE_ANGULAR_SPEED * t.rotationSpeedMult * (dt / 1000);

        atmosphereMaterial.uniforms.uIntensity.value = lerp(
          atmosphereMaterial.uniforms.uIntensity.value,
          atmosphereTarget,
          ease
        );

        satelliteMaterial.uniforms.uTime.value = time / 1000;
        satelliteMaterial.uniforms.uBrightness.value = lerp(
          satelliteMaterial.uniforms.uBrightness.value,
          t.satelliteBrightness,
          ease
        );
        updateSatellitePositions(satelliteField, satellitePositions, time / 1000);
        satelliteGeometry.attributes.position.needsUpdate = true;

        // Speaking: bloom pulses outward from the globe in waves matching
        // the same synthetic amplitude curve driving the speech animation.
        const speakBloom = speakingRef.current ? 1 + speakingPulseLevel(time) * 0.35 : 1;
        bloomPass.strength = lerp(bloomPass.strength, t.bloomStrength * speakBloom, ease);

        applyGlowVar(atmosphereMaterial.uniforms.uIntensity.value);

        // Subtle camera parallax drift for a cinematic, "living" feel.
        camera.position.x = Math.sin(time / 5200) * 0.08;
        camera.position.y = Math.cos(time / 6100) * 0.04;
        camera.position.z = baseCameraZ;
        camera.lookAt(0, 0, 0);

        composer.render();
        rafId = requestAnimationFrame(animate);
      };
      rafId = requestAnimationFrame(animate);
    }

    stateRef.current = { renderer, composer, reducedMotion, renderStatic };

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      earthMesh.geometry.dispose();
      earthMaterial.dispose();
      earthTexture.dispose();
      atmosphereMesh.geometry.dispose();
      atmosphereMaterial.dispose();
      satelliteGeometry.dispose();
      satelliteMaterial.dispose();
      composer.dispose();
      renderer.dispose();
      stateRef.current = null;
    };
    // micLevelRef's identity is stable (created once via useRef in the
    // parent) — listed only to satisfy exhaustive-deps, not because it
    // should re-run this mount-once WebGL setup.
  }, [micLevelRef]);

  const active = phase === "thinking" || phase === "tool";
  const aiStateClass = active
    ? "state-thinking"
    : speaking
    ? "state-speaking"
    : listening
    ? "state-listening"
    : "state-idle";

  return (
    <div ref={mountRef} className="orb-canvas-wrap">
      <canvas ref={canvasRef} />
      <div className={`ai-text-overlay ${aiStateClass}`} aria-hidden="true">
        <div className="ai-text-main">AI</div>
        <div className="ai-text-sub">LedgerFlow Assistant</div>
      </div>
    </div>
  );
}


// Glassmorphism card rendered inside a hub-line <foreignObject>, so it lives
// in the exact same coordinate space as the curve it's anchored to.
function StationCard({
  stationKey,
  meta,
  rawValue,
  isActive,
  systemIdle,
  floatDelay,
  dynamic,
}: {
  stationKey: StationKey;
  meta: { label: string; hex: string };
  rawValue: number | null;
  isActive: boolean;
  systemIdle: boolean;
  floatDelay: number;
  dynamic?: CardDynamicState;
}) {
  const displayValue = useCountUp(rawValue ?? 0);
  const formatted = rawValue === null ? "—" : formatStationValue(stationKey, displayValue);
  const isZeroBalance = stationKey === "balance" && rawValue === 0;
  const headerLabel = dynamic?.headerLabel ?? meta.label.toUpperCase();
  const valueLabel = dynamic?.valueLabel ?? `${formatted} ${STATION_UNIT[stationKey]}`;
  const cardColor = dynamic?.colorOverride ?? meta.hex;

  return (
    <div
      className={`station-card${isActive ? " active" : ""}${!isActive && systemIdle ? " idle" : ""}${
        dynamic?.flash ? " flash" : ""
      }`}
      style={{ "--card-color": cardColor, animationDelay: `${floatDelay}s` } as React.CSSProperties}
    >
      <span className="station-card-corner tl" aria-hidden="true" />
      <span className="station-card-corner tr" aria-hidden="true" />
      <span className="station-card-corner bl" aria-hidden="true" />
      <span className="station-card-corner br" aria-hidden="true" />
      <div className="station-card-top">
        <span className="station-card-icon" aria-hidden="true">
          {STATION_ICON[stationKey]}
        </span>
        <span key={headerLabel} className="station-card-name fade-text">
          {headerLabel}
        </span>
      </div>
      <div className="station-card-visual">
        <StationVisual stationKey={stationKey} isZeroBalance={isZeroBalance} />
      </div>
      <div className="station-card-bottom">
        <span key={valueLabel} className="station-card-value fade-text">
          {valueLabel}
        </span>
        {(isActive || dynamic?.status === "loading") && <span className="station-card-spinner" aria-hidden="true" />}
      </div>
    </div>
  );
}

// Mini per-station illustration filling the card's top half. Pure CSS
// keyframe animation (plus a small static-path SVG for the reports line) —
// no JS-driven animation, so it costs nothing beyond a repaint.
const REPORTS_CHART_D = "M0,40 L12,30 L24,36 L36,18 L48,26 L60,12 L72,20 L84,8 L100,16";

function StationVisual({
  stationKey,
  isZeroBalance,
}: {
  stationKey: StationKey;
  isZeroBalance: boolean;
}) {
  switch (stationKey) {
    case "ledger":
      return (
        <div className="ledger-book" aria-hidden="true">
          <div className="ledger-page ledger-page-left">
            <span />
            <span />
            <span />
          </div>
          <div className="ledger-page ledger-page-right">
            <span />
            <span />
            <span />
          </div>
          <div className="ledger-flip ledger-flip-a" />
          <div className="ledger-flip ledger-flip-b" />
        </div>
      );
    case "balance":
      return (
        <div className={`balance-coins${isZeroBalance ? " zero" : ""}`} aria-hidden="true">
          <span className="coin c1" />
          <span className="coin c2" />
          <span className="coin c3" />
          <span className="coin c4" />
          <span className="coin c5" />
        </div>
      );
    case "payments":
      return (
        <div className="payment-bars" aria-hidden="true">
          <span className="bar b1" />
          <span className="bar b2" />
          <span className="bar b3" />
          <span className="bar b4" />
          <span className="bar b5" />
        </div>
      );
    case "reports":
      return (
        <svg className="reports-chart" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
          <path className="reports-area" d={`${REPORTS_CHART_D} L100,50 L0,50 Z`} />
          <path className="reports-line" d={REPORTS_CHART_D} />
          <circle className="reports-dot" r={2.2} />
        </svg>
      );
  }
}

const STATION_CARD_W = 112;
const STATION_CARD_H = 54;

function SystemOrb({
  phase,
  tool,
  listening,
  speaking,
  micLevelRef,
  cardDynamics,
}: {
  phase: Phase;
  tool: string | null;
  listening: boolean;
  speaking: boolean;
  micLevelRef: React.RefObject<number>;
  cardDynamics: Partial<Record<StationKey, CardDynamicState>>;
}) {
  const active = phase === "thinking" || phase === "tool" || listening || speaking;
  const toolActive = phase === "tool";
  const activeStation = toolActive && tool ? TOOL_STATION[tool] ?? null : null;
  const statusLabel = speaking ? "SPEAKING" : listening ? "LISTENING" : active ? "THINKING" : "SYSTEM ACTIVE";
  const stats = useLedgerStats();
  const systemIdle = !active;

  return (
    <div className="system-orb">
      <div className="status-label-row">
        <span className={`status-label-html${active ? " active" : ""}`}>
          <span className="status-label-dot" />
          {statusLabel}
        </span>
      </div>
      <div className="orb-hub-row">
        <svg
          className="orb-lines orb-lines-left"
          viewBox={`0 0 ${HUB_VIEWBOX_W} ${HUB_VIEWBOX_H}`}
          preserveAspectRatio="xMidYMid meet"
        >
          {LEFT_STATIONS.map((key, i) => {
            const meta = STATION_META[key];
            const y = HUB_NODE_YS[i];
            const isActive = activeStation === key;
            const d = leftCurveD(y);
            return (
              <g key={key}>
                <path className={`node-curve${isActive ? " active" : ""}`} d={d} stroke={meta.hex} />
                {isActive && (
                  <circle className="tool-pulse visible" r={3} fill={meta.hex} style={{ offsetPath: `path('${d}')` }} />
                )}
                <foreignObject
                  x={30 - STATION_CARD_W / 2}
                  y={y - STATION_CARD_H / 2}
                  width={STATION_CARD_W}
                  height={STATION_CARD_H}
                  style={{ overflow: "visible" }}
                >
                  <StationCard
                    stationKey={key}
                    meta={meta}
                    rawValue={stationRawValue(key, stats)}
                    isActive={isActive}
                    systemIdle={systemIdle}
                    floatDelay={i * 0.6}
                    dynamic={cardDynamics[key]}
                  />
                </foreignObject>
              </g>
            );
          })}
        </svg>

        <div className="orb-canvas-col">
          <ThreeOrb phase={phase} listening={listening} speaking={speaking} micLevelRef={micLevelRef} />
        </div>

        <svg
          className="orb-lines orb-lines-right"
          viewBox={`0 0 ${HUB_VIEWBOX_W} ${HUB_VIEWBOX_H}`}
          preserveAspectRatio="xMidYMid meet"
        >
          {RIGHT_STATIONS.map((key, i) => {
            const meta = STATION_META[key];
            const y = HUB_NODE_YS[i];
            const isActive = activeStation === key;
            const d = rightCurveD(y);
            return (
              <g key={key}>
                <path className={`node-curve${isActive ? " active" : ""}`} d={d} stroke={meta.hex} />
                {isActive && (
                  <circle className="tool-pulse visible" r={3} fill={meta.hex} style={{ offsetPath: `path('${d}')` }} />
                )}
                <foreignObject
                  x={HUB_VIEWBOX_W - 30 - STATION_CARD_W / 2}
                  y={y - STATION_CARD_H / 2}
                  width={STATION_CARD_W}
                  height={STATION_CARD_H}
                  style={{ overflow: "visible" }}
                >
                  <StationCard
                    stationKey={key}
                    meta={meta}
                    rawValue={stationRawValue(key, stats)}
                    isActive={isActive}
                    systemIdle={systemIdle}
                    floatDelay={1.2 + i * 0.6}
                    dynamic={cardDynamics[key]}
                  />
                </foreignObject>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

// --- Isometric office scene -----------------------------------------------
//
// A hand-built 2:1 isometric office (hand-drawn SVG, no external sprite
// assets or CSS 3D hacks — every wall/desk/gate is a real 3-face box
// projected from a floor grid), viewed close-up from above like a dollhouse
// cutaway. A separate reception ("Main Office") bay carries the building's
// entry gate; each of the four department cabins is its own enclosed room
// with a doorway (posts + lintel, no solid door-side wall, so the room
// stays visible) opening onto a shared corridor. Each cabin has a seated
// worker at a desk; a single teal "assistant" character walks the corridor
// to whichever cabin's tool is currently running and pops a speech bubble
// with what it's doing, mirroring the hub above.

type Point = { x: number; y: number };
type GridPoint = { gx: number; gy: number };
type HairStyle = "cap" | "spiky" | "ponytail" | "fringe";

// Must match the .pixel-char { transition: transform ... } duration in globals.css.
const WALK_DURATION_MS = 900;

// --- Isometric projection --------------------------------------------------
// (gx, gy) is a position on the floor grid (gx = across the row of bays,
// gy = depth into a bay); gz is height in screen pixels. The projection is
// linear, so animating a straight-line grid move (what the walk transition
// already does, via CSS transform) always renders as a straight diagonal
// on screen — no per-frame math needed beyond this function. Tiles are
// large and the SVG viewBox is cropped tight to the building's footprint
// (see the <svg viewBox> below) so the scene reads as zoomed-in from above,
// not a small distant model.
const TILE_W = 32;
const TILE_H = 16;
const ORIGIN_X = 366;
const ORIGIN_Y = 90;
const WALL_H = 55;
const DOOR_POST_H = 30;
const GATE_POST_H = 75;

function iso(gx: number, gy: number, gz = 0): Point {
  return { x: ORIGIN_X + (gx - gy) * TILE_W, y: ORIGIN_Y + (gx + gy) * TILE_H - gz };
}

function pts(...ps: Point[]): string {
  return ps.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
}

// A single box on the floor grid: footprint [gx,gx+wx] x [gy,gy+wy], rising
// wz px from gz. Renders its 3 visible faces (top, front-left, front-right);
// each gets the same --iso-color, shaded by the .iso-face-* CSS classes, so
// any new prop looks correctly lit just by picking a base color.
function IsoBox({
  gx,
  gy,
  gz = 0,
  wx,
  wy,
  wz,
  color,
  leftColor,
}: GridPoint & { gz?: number; wx: number; wy: number; wz: number; color: string; leftColor?: string }) {
  const T00 = iso(gx, gy, gz + wz);
  const T10 = iso(gx + wx, gy, gz + wz);
  const T01 = iso(gx, gy + wy, gz + wz);
  const T11 = iso(gx + wx, gy + wy, gz + wz);
  const B01 = iso(gx, gy + wy, gz);
  const B11 = iso(gx + wx, gy + wy, gz);
  const B10 = iso(gx + wx, gy, gz);
  return (
    <g style={{ "--iso-color": color } as CSSProperties}>
      <polygon
        className="iso-face iso-face-left"
        points={pts(B01, B11, T11, T01)}
        style={leftColor ? { fill: leftColor } : undefined}
      />
      <polygon className="iso-face iso-face-right" points={pts(B11, B10, T10, T11)} />
      <polygon className="iso-face iso-face-top" points={pts(T00, T10, T11, T01)} />
    </g>
  );
}

// A desk topped with an open laptop: a flat keyboard deck lying on the
// desk plus a thin upright screen behind it, the screen's front face lit
// in the station's accent color so it reads as "on and working."
function Desk({ gx, gy, accent }: GridPoint & { accent: string }) {
  const base = iso(gx + 1, gy + 0.5);
  return (
    <g>
      <ellipse className="desk-shadow" cx={base.x} cy={base.y + 6} rx={30} ry={11} />
      <IsoBox gx={gx} gy={gy} wx={2} wy={1} wz={20} color="#3d4a63" />
      <IsoBox gx={gx + 0.55} gy={gy + 0.42} gz={20} wx={0.9} wy={0.5} wz={2.5} color="#20242e" />
      <IsoBox gx={gx + 0.55} gy={gy + 0.38} gz={22.5} wx={0.9} wy={0.1} wz={14} color="#171a21" leftColor={accent} />
    </g>
  );
}

function Chair({ gx, gy }: GridPoint) {
  return <IsoBox gx={gx} gy={gy} wx={0.7} wy={0.7} wz={13} color="#414b60" />;
}

function FilingCabinet({ gx, gy, highlight = false }: GridPoint & { highlight?: boolean }) {
  return <IsoBox gx={gx} gy={gy} wx={0.8} wy={0.8} wz={34} color={highlight ? "#5c6a8a" : "#525d75"} />;
}

function Shelf({ gx, gy, wx = 2.2 }: GridPoint & { wx?: number }) {
  return (
    <g>
      <IsoBox gx={gx} gy={gy} wx={wx} wy={0.55} wz={26} color="#464f63" />
      <IsoBox gx={gx + 0.2} gy={gy - 0.32} gz={28} wx={0.5} wy={0.4} wz={7} color="#7b869e" />
      <IsoBox gx={gx + wx - 0.75} gy={gy - 0.3} gz={28} wx={0.45} wy={0.4} wz={9} color="#5cc8f2" />
    </g>
  );
}

function Plant({ gx, gy }: GridPoint) {
  const top = iso(gx + 0.25, gy + 0.25, 12);
  return (
    <g>
      <IsoBox gx={gx} gy={gy} wx={0.5} wy={0.5} wz={12} color="#6b4a34" />
      <path className="plant-leaf" d={`M${top.x},${top.y} q-11,-19 -2,-26 q6,11 2,26 Z`} />
      <path className="plant-leaf" d={`M${top.x},${top.y} q11,-21 3,-28 q-7,11 -3,28 Z`} />
      <path className="plant-leaf" d={`M${top.x},${top.y} q1,-23 -3,-30 q6,12 3,30 Z`} />
    </g>
  );
}

function WaterCooler({ gx, gy }: GridPoint) {
  return (
    <g>
      <IsoBox gx={gx} gy={gy} wx={0.55} wy={0.55} wz={30} color="#4c6f8c" />
      <IsoBox gx={gx + 0.05} gy={gy + 0.05} gz={30} wx={0.45} wy={0.45} wz={16} color="#bfe0f2" />
    </g>
  );
}

function Printer({ gx, gy }: GridPoint) {
  return <IsoBox gx={gx} gy={gy} wx={0.9} wy={0.7} wz={16} color="#4a5268" leftColor="#5fd67a" />;
}

// A doorway: two posts + a lintel on top, with an open gap between the
// posts (no wall panel) so the room behind it always stays visible — the
// "entry gate" every cabin gets, deliberately not a solid door that would
// hide the worker inside.
function DoorFrame({
  centerGx,
  gy,
  postH = DOOR_POST_H,
  gapW = 1,
  color = "#5a6478",
}: {
  centerGx: number;
  gy: number;
  postH?: number;
  gapW?: number;
  color?: string;
}) {
  const postW = 0.16;
  const leftPostGx = centerGx - gapW / 2 - postW;
  const rightPostGx = centerGx + gapW / 2;
  return (
    <g>
      <IsoBox gx={leftPostGx} gy={gy} wx={postW} wy={0.16} wz={postH} color={color} />
      <IsoBox gx={rightPostGx} gy={gy} wx={postW} wy={0.16} wz={postH} color={color} />
      <IsoBox gx={leftPostGx} gy={gy} gz={postH} wx={gapW + postW * 2} wy={0.16} wz={7} color={color} />
    </g>
  );
}

// Reception counter for the Main Office bay — a long low desk, no monitor.
function Counter({ gx, gy, wx = 2.6 }: GridPoint & { wx?: number }) {
  const base = iso(gx + wx / 2, gy + 0.5);
  return (
    <g>
      <ellipse className="desk-shadow" cx={base.x} cy={base.y + 6} rx={34} ry={12} />
      <IsoBox gx={gx} gy={gy} wx={wx} wy={0.8} wz={22} color="#c9a24a" leftColor="#e2be6c" />
    </g>
  );
}

function Hair({ style, color }: { style: HairStyle; color: string }) {
  switch (style) {
    case "cap":
      return <path className="hair" d="M -11,-24 A 11,11 0 0 1 11,-24 Z" fill={color} />;
    case "spiky":
      return (
        <g className="hair" fill={color}>
          <path d="M -11,-24 A 11,11 0 0 1 11,-24 Z" />
          <polygon points="-9,-24 -5,-34 -2,-24" />
          <polygon points="-3,-25 1,-36 4,-25" />
          <polygon points="3,-24 7,-33 9,-24" />
        </g>
      );
    case "ponytail":
      return (
        <g className="hair" fill={color}>
          <path d="M -11,-24 A 11,11 0 0 1 11,-24 Z" />
          <path d="M 9,-23 q 9,3 6,15 q -6,-2 -8,-9 Z" />
        </g>
      );
    case "fringe":
      return (
        <g className="hair" fill={color}>
          <path d="M -11,-22 A 11,13 0 0 1 11,-22 Z" />
          <rect x={-11} y={-24} width={22} height={6} rx={2} />
        </g>
      );
    default:
      return null;
  }
}

function PersonRig({
  shirt,
  skin,
  hair,
  hairStyle,
  pants,
}: {
  shirt: string;
  skin: string;
  hair: string;
  hairStyle: HairStyle;
  pants: string;
}) {
  return (
    <>
      <ellipse className="shadow" cx={0} cy={30} rx={15} ry={4} />
      <rect className="leg leg-left" x={-9} y={12} width={7} height={16} rx={2} fill={pants} />
      <rect className="leg leg-right" x={2} y={12} width={7} height={16} rx={2} fill={pants} />
      <rect className="foot foot-left" x={-10} y={26} width={8} height={4} rx={1} />
      <rect className="foot foot-right" x={2} y={26} width={8} height={4} rx={1} />
      <rect className="torso" x={-11} y={-8} width={22} height={20} rx={5} fill={shirt} />
      <g className="arm arm-left">
        <rect className="sleeve" x={-17} y={-6} width={6} height={9} rx={2} fill={shirt} />
        <rect className="hand" x={-17} y={2} width={6} height={10} rx={3} fill={skin} />
      </g>
      <g className="arm arm-right">
        <rect className="sleeve" x={11} y={-6} width={6} height={9} rx={2} fill={shirt} />
        <rect className="hand" x={11} y={2} width={6} height={10} rx={3} fill={skin} />
      </g>
      <rect className="neck" x={-3} y={-14} width={6} height={7} fill={skin} />
      <circle className="head" cx={0} cy={-24} r={11} fill={skin} />
      <Hair style={hairStyle} color={hair} />
      <circle className="eye" cx={-3.5} cy={-23} r={1.3} />
      <circle className="eye" cx={3.5} cy={-23} r={1.3} />
    </>
  );
}

// Floor plan: two straight rows of rooms (not one long single-file row),
// which is what actually keeps a 5-room building reading as a compact,
// level structure instead of a diagonal cascade — a single row this wide
// always drifts down-screen room by room in isometric projection, no
// matter the tile ratio, because each successive room adds to both screen
// x AND screen y. Back row: Main Office (holds the building's entry gate),
// Ledger, Balance. Front row, centered under the back row and one street
// closer to the camera: Payments, Reports. Every room is its own enclosed
// box (back wall + a divider on each side) opening through its own
// DoorFrame onto the street in front of its row.
const ROOM_COLS = 4;
const ROOM_DEPTH = 3;
const STREET_DEPTH = 2;

const BACK_ROW_GY = 0;
const BACK_ROOM_DOOR_GY = BACK_ROW_GY + ROOM_DEPTH;
const FRONT_ROW_GY = BACK_ROOM_DOOR_GY + STREET_DEPTH;
const FRONT_ROOM_DOOR_GY = FRONT_ROW_GY + ROOM_DEPTH;
const FRONT_STREET_END_GY = FRONT_ROOM_DOOR_GY + STREET_DEPTH;

const MAIN_OFFICE_GX = 0;
const BACK_ROW_WIDTH = ROOM_COLS * 3;
const FRONT_ROW_WIDTH = ROOM_COLS * 2;
// Aligned directly under Ledger + Balance (not centered under the whole back
// row), so Main Office's own gx range stays clear in front of it — an open
// lobby approach to the main gate instead of a department room crowding it.
const FRONT_ROW_GX = MAIN_OFFICE_GX + ROOM_COLS;

type RoomKey = "main" | StationKey;
const ROOM_ORIGIN: Record<RoomKey, GridPoint> = {
  main: { gx: MAIN_OFFICE_GX, gy: BACK_ROW_GY },
  ledger: { gx: MAIN_OFFICE_GX + ROOM_COLS, gy: BACK_ROW_GY },
  balance: { gx: MAIN_OFFICE_GX + ROOM_COLS * 2, gy: BACK_ROW_GY },
  payments: { gx: FRONT_ROW_GX, gy: FRONT_ROW_GY },
  reports: { gx: FRONT_ROW_GX + ROOM_COLS, gy: FRONT_ROW_GY },
};
const ROOM_DOOR_GY: Record<RoomKey, number> = {
  main: BACK_ROOM_DOOR_GY,
  ledger: BACK_ROOM_DOOR_GY,
  balance: BACK_ROOM_DOOR_GY,
  payments: FRONT_ROOM_DOOR_GY,
  reports: FRONT_ROOM_DOOR_GY,
};
const BACK_ROW_GXS = [MAIN_OFFICE_GX, ROOM_ORIGIN.ledger.gx, ROOM_ORIGIN.balance.gx];
const BACK_DIVIDER_GXS = BACK_ROW_GXS.slice(1);
const FRONT_ROW_GXS = [ROOM_ORIGIN.payments.gx, ROOM_ORIGIN.reports.gx];
const FRONT_DIVIDER_GXS = FRONT_ROW_GXS.slice(1);

function roomGrid(room: RoomKey, lx: number, ly: number): GridPoint {
  const o = ROOM_ORIGIN[room];
  return { gx: o.gx + lx, gy: o.gy + ly };
}

const DESK_GRID: Record<StationKey, GridPoint> = {
  ledger: roomGrid("ledger", 1, 0.3),
  balance: roomGrid("balance", 1, 0.3),
  payments: roomGrid("payments", 1, 0.3),
  reports: roomGrid("reports", 1, 0.3),
};

const CHAIR_GRID: Record<StationKey, GridPoint> = {
  ledger: roomGrid("ledger", 1.65, 1.55),
  balance: roomGrid("balance", 1.65, 1.55),
  payments: roomGrid("payments", 1.65, 1.55),
  reports: roomGrid("reports", 1.65, 1.55),
};

const WORKER_GRID: Record<StationKey, GridPoint> = {
  ledger: roomGrid("ledger", 2, 1.3),
  balance: roomGrid("balance", 2, 1.3),
  payments: roomGrid("payments", 2, 1.3),
  reports: roomGrid("reports", 2, 1.3),
};

const VISIT_GRID: Record<StationKey, GridPoint> = {
  ledger: { gx: ROOM_ORIGIN.ledger.gx + 2, gy: ROOM_DOOR_GY.ledger + 1 },
  balance: { gx: ROOM_ORIGIN.balance.gx + 2, gy: ROOM_DOOR_GY.balance + 1 },
  payments: { gx: ROOM_ORIGIN.payments.gx + 2, gy: ROOM_DOOR_GY.payments + 1 },
  reports: { gx: ROOM_ORIGIN.reports.gx + 2, gy: ROOM_DOOR_GY.reports + 1 },
};

const ASSISTANT_HOME_GRID: GridPoint = { gx: MAIN_OFFICE_GX + ROOM_COLS * 1.5, gy: BACK_ROOM_DOOR_GY + 1 };

const RECEPTIONIST_LOOK = { skin: "#d9a066", hair: "#5a3a24", hairStyle: "ponytail" as HairStyle, pants: "#3a4152", shirt: "#c9a24a" };

const WORKER_LOOKS: Record<StationKey, { skin: string; hair: string; hairStyle: HairStyle; pants: string }> = {
  ledger: { skin: "#e8b98c", hair: "#4a3222", hairStyle: "cap", pants: "#34394a" },
  balance: { skin: "#d9a066", hair: "#1f1f1f", hairStyle: "spiky", pants: "#3a4152" },
  payments: { skin: "#f0c9a0", hair: "#d4b483", hairStyle: "fringe", pants: "#3a4152" },
  reports: { skin: "#c98a58", hair: "#7a4a2b", hairStyle: "ponytail", pants: "#33394a" },
};

const ASSISTANT_LOOK = { shirt: "#4fd6c8", skin: "#e3ac7c", hair: "#20242e", hairStyle: "cap" as HairStyle, pants: "#232838" };

function toolBubbleText(tool: string | null): string {
  if (!tool) return "Working…";
  return TOOLS.find((t) => t.key === tool)?.activeLabel ?? "Working…";
}

// A checkered floor diamond per grid cell, tinted with the owning room's
// accent color on every other tile so each bay reads as its own zone.
function FloorTiles({ gxStart, gyStart, accent }: { gxStart: number; gyStart: number; accent: string }) {
  const tiles: ReactElement[] = [];
  for (let j = 0; j < ROOM_DEPTH; j++) {
    for (let i = 0; i < ROOM_COLS; i++) {
      const gx = gxStart + i;
      const gy = gyStart + j;
      const p00 = iso(gx, gy);
      const p10 = iso(gx + 1, gy);
      const p11 = iso(gx + 1, gy + 1);
      const p01 = iso(gx, gy + 1);
      const accentTile = (i + j) % 2 === 0;
      tiles.push(
        <polygon
          key={`${gx}-${gy}`}
          className="floor-tile"
          points={pts(p00, p10, p11, p01)}
          fill={accentTile ? accent : "#262b38"}
          fillOpacity={accentTile ? 0.16 : 1}
        />
      );
    }
  }
  return <>{tiles}</>;
}

// A plain (untinted) floor strip for the streets between/in front of the
// two rows, so the corridors read as neutral shared space.
function Street({ gx, gy, wx, wy }: GridPoint & { wx: number; wy: number }) {
  const p00 = iso(gx, gy);
  const p10 = iso(gx + wx, gy);
  const p11 = iso(gx + wx, gy + wy);
  const p01 = iso(gx, gy + wy);
  return <polygon className="floor-tile" points={pts(p00, p10, p11, p01)} fill="#1c202b" />;
}

function PixelOfficeScene({ phase, tool }: { phase: Phase; tool: string | null }) {
  const targetStation = phase === "tool" && tool ? TOOL_STATION[tool] ?? null : null;
  const targetGrid = targetStation ? VISIT_GRID[targetStation] : ASSISTANT_HOME_GRID;
  const targetPos = iso(targetGrid.gx, targetGrid.gy);
  const targetKey = targetStation ?? "home";

  const [moving, setMoving] = useState(false);
  const [facingLeft, setFacingLeft] = useState(false);
  const prevKeyRef = useRef(targetKey);
  const prevXRef = useRef(targetPos.x);
  const isFirstRender = useRef(true);

  // Driven by a timer rather than the transitionend event: if the target flips
  // again before the walk finishes (e.g. a fast tool call), transitionend may
  // never fire for the interrupted transition and would leave the character
  // stuck mid-stride. A timer restarted on every change always settles.
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      prevKeyRef.current = targetKey;
      prevXRef.current = targetPos.x;
      return;
    }
    if (prevKeyRef.current === targetKey) return;
    setFacingLeft(targetPos.x < prevXRef.current);
    prevKeyRef.current = targetKey;
    prevXRef.current = targetPos.x;
    setMoving(true);
    const timer = setTimeout(() => setMoving(false), WALK_DURATION_MS);
    return () => clearTimeout(timer);
  }, [targetKey, targetPos.x]);

  const showBubble = moving || Boolean(targetStation);
  const bubbleText = toolBubbleText(tool);
  const pose = moving ? "walking" : targetStation ? "working" : "idle";

  const receptionistPos = iso(ROOM_ORIGIN.main.gx + 2, ROOM_ORIGIN.main.gy + 1.3);

  return (
    <div className="office-scene">
      <svg viewBox="0 0 800 455" preserveAspectRatio="xMidYMid meet">
        {/* streets: the aisle between the two rows, and the open ground in
            front of the front row */}
        <Street gx={MAIN_OFFICE_GX - 0.3} gy={BACK_ROOM_DOOR_GY} wx={BACK_ROW_WIDTH + 0.6} wy={STREET_DEPTH} />
        <Street gx={FRONT_ROW_GX - 0.3} gy={FRONT_ROOM_DOOR_GY} wx={FRONT_ROW_WIDTH + 0.6} wy={STREET_DEPTH} />

        {/* floors: Main Office reception + the 4 department cabins */}
        <FloorTiles gxStart={ROOM_ORIGIN.main.gx} gyStart={ROOM_ORIGIN.main.gy} accent="#c9a24a" />
        {STATION_ORDER.map((key) => (
          <FloorTiles key={key} gxStart={ROOM_ORIGIN[key].gx} gyStart={ROOM_ORIGIN[key].gy} accent={STATION_META[key].hex} />
        ))}

        {/* back walls (one per row, full row width) + dividers between rooms */}
        <IsoBox gx={MAIN_OFFICE_GX} gy={BACK_ROW_GY - 0.15} wx={BACK_ROW_WIDTH} wy={0.15} wz={WALL_H} color="#6b7694" />
        {BACK_DIVIDER_GXS.map((gxd) => (
          <IsoBox key={gxd} gx={gxd - 0.08} gy={BACK_ROW_GY} wx={0.16} wy={ROOM_DEPTH} wz={WALL_H} color="#6b7694" />
        ))}
        <IsoBox gx={FRONT_ROW_GX} gy={FRONT_ROW_GY - 0.15} wx={FRONT_ROW_WIDTH} wy={0.15} wz={WALL_H} color="#6b7694" />
        {FRONT_DIVIDER_GXS.map((gxd) => (
          <IsoBox key={gxd} gx={gxd - 0.08} gy={FRONT_ROW_GY} wx={0.16} wy={ROOM_DEPTH} wz={WALL_H} color="#6b7694" />
        ))}

        {/* room labels */}
        {(["main", ...STATION_ORDER] as RoomKey[]).map((room) => {
          const o = ROOM_ORIGIN[room];
          const label = iso(o.gx + ROOM_COLS / 2, o.gy - 0.15, WALL_H + 16);
          const text = room === "main" ? "MAIN OFFICE" : STATION_META[room as StationKey].label.toUpperCase();
          return (
            <text key={room} className="room-label" x={label.x} y={label.y} textAnchor="middle">
              {text}
            </text>
          );
        })}

        {/* main office: reception counter + receptionist */}
        <Counter gx={ROOM_ORIGIN.main.gx + 0.7} gy={ROOM_ORIGIN.main.gy + 0.15} wx={2.6} />
        <g className="pixel-char sitting" style={{ transform: `translate(${receptionistPos.x}px, ${receptionistPos.y}px)` }}>
          <g className="rig">
            <PersonRig
              shirt={RECEPTIONIST_LOOK.shirt}
              skin={RECEPTIONIST_LOOK.skin}
              hair={RECEPTIONIST_LOOK.hair}
              hairStyle={RECEPTIONIST_LOOK.hairStyle}
              pants={RECEPTIONIST_LOOK.pants}
            />
          </g>
        </g>

        {/* ledger cabin: shelf */}
        <Shelf gx={ROOM_ORIGIN.ledger.gx + 0.25} gy={ROOM_ORIGIN.ledger.gy + 0.15} wx={1.6} />

        {/* balance cabin: filed records */}
        <FilingCabinet gx={ROOM_ORIGIN.balance.gx + 0.25} gy={ROOM_ORIGIN.balance.gy + 0.15} />
        <FilingCabinet gx={ROOM_ORIGIN.balance.gx + 1.2} gy={ROOM_ORIGIN.balance.gy + 0.15} highlight />

        {/* reports cabin: analytics */}
        <Shelf gx={ROOM_ORIGIN.reports.gx + 0.25} gy={ROOM_ORIGIN.reports.gy + 0.15} wx={1.6} />

        {/* desks + laptops + chairs (drawn before workers so workers sit "in front") */}
        {STATION_ORDER.map((key) => (
          <g key={key}>
            <Desk gx={DESK_GRID[key].gx} gy={DESK_GRID[key].gy} accent={STATION_META[key].hex} />
            <Chair gx={CHAIR_GRID[key].gx} gy={CHAIR_GRID[key].gy} />
          </g>
        ))}

        {/* seated workers, one per station, typing away at their desk */}
        {STATION_ORDER.map((key) => {
          const look = WORKER_LOOKS[key];
          const pos = iso(WORKER_GRID[key].gx, WORKER_GRID[key].gy);
          return (
            <g
              key={key}
              className="pixel-char sitting"
              style={{ transform: `translate(${pos.x}px, ${pos.y}px)` }}
            >
              <g className="rig">
                <PersonRig shirt={STATION_META[key].hex} skin={look.skin} hair={look.hair} hairStyle={look.hairStyle} pants={look.pants} />
              </g>
            </g>
          );
        })}

        {/* every room's own doorway onto its row's street, plus the
            building's main entry gate at Main Office */}
        {STATION_ORDER.map((key) => (
          <DoorFrame key={key} centerGx={ROOM_ORIGIN[key].gx + ROOM_COLS / 2} gy={ROOM_DOOR_GY[key] - 0.08} />
        ))}
        <DoorFrame
          centerGx={ROOM_ORIGIN.main.gx + ROOM_COLS / 2}
          gy={ROOM_DOOR_GY.main - 0.08}
          postH={GATE_POST_H}
          gapW={1.4}
          color="#c9a24a"
        />

        {/* street-level decor */}
        <Plant gx={ROOM_ORIGIN.main.gx + 0.5} gy={BACK_ROOM_DOOR_GY + 1.3} />
        <Plant gx={ROOM_ORIGIN.balance.gx + 3.4} gy={BACK_ROOM_DOOR_GY + 1.3} />
        <Printer gx={ROOM_ORIGIN.payments.gx + 0.3} gy={ROOM_ORIGIN.payments.gy + 1.7} />
        <WaterCooler gx={ROOM_ORIGIN.reports.gx + 3.3} gy={FRONT_ROOM_DOOR_GY + 1.3} />

        {/* the roaming assistant */}
        <g>
          <g
            className={`pixel-char ${pose}`}
            style={{ transform: `translate(${targetPos.x}px, ${targetPos.y}px)` }}
          >
            <g className="facing" style={{ transform: facingLeft ? "scaleX(-1)" : "scaleX(1)" }}>
              <g className="rig">
                <PersonRig
                  shirt={ASSISTANT_LOOK.shirt}
                  skin={ASSISTANT_LOOK.skin}
                  hair={ASSISTANT_LOOK.hair}
                  hairStyle={ASSISTANT_LOOK.hairStyle}
                  pants={ASSISTANT_LOOK.pants}
                />
              </g>
            </g>
          </g>

          {showBubble && (
            <g className="speech-bubble" transform={`translate(${targetPos.x}, ${targetPos.y - 50})`}>
              <rect x={-62} y={-24} width={124} height={22} rx={6} />
              <polygon points="-6,-2 6,-2 0,6" />
              <text x={0} y={-9} textAnchor="middle">
                {bubbleText}
              </text>
            </g>
          )}
        </g>
      </svg>

      <video className="office-side-video office-side-left" autoPlay loop muted playsInline aria-hidden="true">
        <source src="/video/left-side.mp4" type="video/mp4" />
      </video>
      <div className="office-side-fade office-side-fade-left" aria-hidden="true" />

      <video className="office-side-video office-side-right" autoPlay loop muted playsInline aria-hidden="true">
        <source src="/video/right-side.mp4" type="video/mp4" />
      </video>
      <div className="office-side-fade office-side-fade-right" aria-hidden="true" />

      <div className="office-legend">
        {STATION_ORDER.map((key) => {
          const meta = STATION_META[key];
          const isActive = targetStation === key;
          return (
            <span key={key} className={`legend-item${isActive ? " active" : ""}`}>
              <span className="legend-dot" style={{ background: meta.hex, color: meta.hex }} />
              {meta.label}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export default function Home() {
  const [question, setQuestion] = useState("");
  const [log, setLog] = useState<LogEntry[]>([]);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const { cardDynamics, handleCardUpdate } = useCardDynamics();
  const nextId = useRef(0);

  function addLog(label: string) {
    nextId.current += 1;
    setLog((prev) => [...prev, { id: nextId.current, label }]);
  }

  const [listening, setListening] = useState(false);
  const micSupported = useSyncExternalStore(subscribeNever, getMicSupportedSnapshot, getMicSupportedServerSnapshot);
  const [micError, setMicError] = useState("");
  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const volumeRafRef = useRef<number | null>(null);
  const micLevelRef = useRef(0);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noSpeechTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const askRef = useRef<() => void>(() => {});

  const [speaking, setSpeaking] = useState(false);
  const voiceEnabled = useSyncExternalStore(
    subscribeVoiceEnabled,
    getVoiceEnabledSnapshot,
    getVoiceEnabledServerSnapshot
  );
  const ttsSupported = useSyncExternalStore(subscribeNever, getTtsSupportedSnapshot, getTtsSupportedServerSnapshot);
  // Whether the TTS "onend" handler should resume listening — turned off by
  // the Stop button so an in-flight cancel() doesn't restart the mic.
  const autoRestartRef = useRef(true);

  // Auto listening mode: continuous volume monitoring (getUserMedia + an
  // AnalyserNode, no speech-to-text) that hands off to a single one-shot
  // SpeechRecognition capture the moment the user actually starts talking.
  // See the AUTO_* constants above for why this replaced wake-word
  // detection. Independent of the manual mic-button flow above — it only
  // ever hands off into startListening-shaped logic of its own, so manual
  // mode's own state and behavior are untouched.
  const listenMode = useSyncExternalStore(subscribeListenMode, getListenModeSnapshot, getListenModeServerSnapshot);
  const listenModeRef = useRef<ListenMode>(listenMode);
  // getListenModeServerSnapshot always returns "manual" (no localStorage on
  // the server), so on a fresh page load with auto mode persisted from a
  // prior session, the very first client render still matches that "manual"
  // server snapshot (React requires this for hydration) and only corrects to
  // "auto" on a later render once useSyncExternalStore re-checks the real
  // client value. A ref seeded once via useRef(listenMode) would freeze on
  // that first, wrong "manual" reading and never notice the correction —
  // silently blocking auto mode from ever starting on reload. Re-assigning
  // every render (idempotent, so safe under Strict Mode's double-render)
  // keeps it truthful instead.
  listenModeRef.current = listenMode;
  const [autoMonitoring, setAutoMonitoring] = useState(false);
  const [autoCapturing, setAutoCapturing] = useState(false);
  const autoStreamRef = useRef<MediaStream | null>(null);
  const autoAudioCtxRef = useRef<AudioContext | null>(null);
  const autoAnalyserRef = useRef<AnalyserNode | null>(null);
  const autoMonitorIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoLoudStreakRef = useRef(0);
  const autoCaptureRecognitionRef = useRef<SpeechRecognition | null>(null);
  const autoCaptureMaxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoCaptureSilenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasSpeakingRef = useRef(false);

  // Naat/audio player: files are listed from public/naats via the API route
  // (the browser can't read the filesystem directly), then played through a
  // plain <audio> element. `pendingNaatRef` lets speak()'s onend hand off
  // into playback once the "Ji zaroor..." response has finished being said.
  const [naatFiles, setNaatFiles] = useState<string[]>([]);
  const [naatCurrentTrack, setNaatCurrentTrack] = useState<string | null>(null);
  const [naatPlaying, setNaatPlaying] = useState(false);
  const [naatVolume, setNaatVolume] = useState(1);
  const naatAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingNaatRef = useRef<string | null>(null);

  useEffect(() => {
    fetch("/api/naats")
      .then((res) => res.json())
      .then((data: { files?: unknown }) => {
        if (Array.isArray(data.files)) setNaatFiles(data.files.filter((f): f is string => typeof f === "string"));
      })
      .catch(() => {});
  }, []);

  function pickRandomNaat(): string | null {
    if (naatFiles.length === 0) return null;
    return naatFiles[Math.floor(Math.random() * naatFiles.length)];
  }

  function startNaatPlayback(file: string) {
    const audio = naatAudioRef.current;
    if (!audio) return;
    audio.src = `/naats/${encodeURIComponent(file)}`;
    audio.volume = naatVolume;
    audio.currentTime = 0;
    audio.play().catch(() => {});
    setNaatCurrentTrack(file);
    setNaatPlaying(true);
  }

  function toggleNaatPlayPause() {
    const audio = naatAudioRef.current;
    if (!audio || !naatCurrentTrack) return;
    if (naatPlaying) {
      audio.pause();
      setNaatPlaying(false);
    } else {
      audio.play().catch(() => {});
      setNaatPlaying(true);
    }
  }

  function stopNaat() {
    const audio = naatAudioRef.current;
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setNaatPlaying(false);
    setNaatCurrentTrack(null);
  }

  function handleNaatVolumeChange(value: number) {
    setNaatVolume(value);
    if (naatAudioRef.current) naatAudioRef.current.volume = value;
  }

  function handleNaatRequest() {
    setQuestion("");
    setLog([]);
    setError("");
    setAnswer(NAAT_RESPONSE_TEXT);
    const track = pickRandomNaat();
    if (!track) {
      setMicError("No naat files found in public/naats.");
      return;
    }
    // speak() no-ops (never fires onend) when TTS is unsupported or muted —
    // fall straight into playback in that case instead of queuing forever.
    if (ttsSupported && voiceEnabled) {
      pendingNaatRef.current = track;
      speak(NAAT_RESPONSE_TEXT);
    } else {
      startNaatPlayback(track);
    }
  }

  function logMicHeard(label: string, transcript: string, isFinal: boolean) {
    console.log(
      `[LedgerFlow mic] [${new Date().toLocaleTimeString()}] ${label} ${isFinal ? "(final)" : "(interim)"}: "${transcript}"`
    );
  }

  function stopListening() {
    if (silenceTimerRef.current !== null) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (noSpeechTimerRef.current !== null) {
      clearTimeout(noSpeechTimerRef.current);
      noSpeechTimerRef.current = null;
    }
    const recognition = recognitionRef.current;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        recognition.stop();
      } catch {
        // already stopped
      }
      recognitionRef.current = null;
    }
    if (volumeRafRef.current !== null) {
      cancelAnimationFrame(volumeRafRef.current);
      volumeRafRef.current = null;
    }
    analyserRef.current = null;
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) track.stop();
      micStreamRef.current = null;
    }
    micLevelRef.current = 0;
    setListening(false);
  }

  function stopAutoMonitoring() {
    if (autoMonitorIntervalRef.current !== null) {
      clearInterval(autoMonitorIntervalRef.current);
      autoMonitorIntervalRef.current = null;
    }
    autoAnalyserRef.current = null;
    if (autoAudioCtxRef.current) {
      autoAudioCtxRef.current.close().catch(() => {});
      autoAudioCtxRef.current = null;
    }
    if (autoStreamRef.current) {
      for (const track of autoStreamRef.current.getTracks()) track.stop();
      autoStreamRef.current = null;
    }
    autoLoudStreakRef.current = 0;
    micLevelRef.current = 0;
    setAutoMonitoring(false);
  }

  function stopAutoCapture() {
    if (autoCaptureMaxTimerRef.current !== null) {
      clearTimeout(autoCaptureMaxTimerRef.current);
      autoCaptureMaxTimerRef.current = null;
    }
    if (autoCaptureSilenceTimerRef.current !== null) {
      clearTimeout(autoCaptureSilenceTimerRef.current);
      autoCaptureSilenceTimerRef.current = null;
    }
    const recognition = autoCaptureRecognitionRef.current;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        recognition.stop();
      } catch {
        // already stopped
      }
      autoCaptureRecognitionRef.current = null;
    }
    setAutoCapturing(false);
  }

  // Watches raw mic volume (no speech-to-text) so auto mode can tell "user
  // is talking" from ambient silence without ever needing a continuous
  // SpeechRecognition instance running in the background. getUserMedia +
  // AnalyserNode both work on localhost over plain HTTP, unlike the
  // browser's speech-to-text service.
  async function startAutoMonitoring() {
    if (
      autoMonitorIntervalRef.current ||
      autoStreamRef.current ||
      autoCapturing ||
      listening ||
      speaking ||
      listenModeRef.current !== "auto"
    )
      return;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setMicError("Microphone permission denied. Please allow mic access in your browser settings and try again.");
      listenModeRef.current = "manual";
      setListenModePersisted("manual");
      return;
    }
    // Mode may have changed (or monitoring/capture already started) while
    // awaiting the permission prompt — don't leak this stream if so.
    if (autoMonitorIntervalRef.current || autoCapturing || listening || speaking || listenModeRef.current !== "auto") {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    autoStreamRef.current = stream;

    const AudioContextCtor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const audioCtx = new AudioContextCtor();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    autoAudioCtxRef.current = audioCtx;
    autoAnalyserRef.current = analyser;
    autoLoudStreakRef.current = 0;
    console.log("[LedgerFlow auto] volume monitoring started");

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    autoMonitorIntervalRef.current = setInterval(() => {
      if (autoAnalyserRef.current !== analyser) return;
      analyser.getByteTimeDomainData(dataArray);
      let sumSquares = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const v = (dataArray[i] - 128) / 128;
        sumSquares += v * v;
      }
      const rms = Math.sqrt(sumSquares / dataArray.length);
      micLevelRef.current = Math.min(1, rms * 4);

      autoLoudStreakRef.current = rms > AUTO_VOLUME_RMS_THRESHOLD ? autoLoudStreakRef.current + 1 : 0;

      if (autoLoudStreakRef.current >= AUTO_LOUD_STREAK_REQUIRED) {
        console.log(`[LedgerFlow auto] volume threshold crossed (rms=${rms.toFixed(3)}) — starting capture`);
        stopAutoMonitoring();
        startAutoCapture();
      }
    }, AUTO_VOLUME_CHECK_MS);

    setAutoMonitoring(true);
  }

  // Fires exactly one SpeechRecognition instance to capture the question
  // that startAutoMonitoring's volume trigger just detected — never a
  // continuously-running recognizer, which is what made wake-word detection
  // fragile in the first place. Ends (and auto-submits whatever was heard)
  // on a short silence gap, or unconditionally at the AUTO_CAPTURE_MAX_MS cap.
  function startAutoCapture() {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || autoCapturing || listening || speaking || listenModeRef.current !== "auto") {
      startAutoMonitoring();
      return;
    }
    setMicError("");
    setQuestion("");

    const recognition = new Ctor();
    recognition.lang = "en-IN";
    recognition.continuous = true;
    recognition.interimResults = true;

    let captured = "";
    const finishCapture = () => {
      stopAutoCapture();
      const q = captured.trim();
      if (q) {
        console.log(`[LedgerFlow auto] submitting captured question: "${q}"`);
        setQuestion(q);
        askRef.current();
      } else {
        console.log("[LedgerFlow auto] capture ended with nothing heard — resuming monitoring");
      }
    };

    recognition.onresult = (event) => {
      let combined = "";
      for (let i = 0; i < event.results.length; i++) {
        combined += event.results[i][0].transcript;
      }
      captured = combined;
      setQuestion(combined);
      logMicHeard("auto capture", combined, event.results[event.results.length - 1]?.isFinal ?? false);

      if (autoCaptureSilenceTimerRef.current !== null) clearTimeout(autoCaptureSilenceTimerRef.current);
      autoCaptureSilenceTimerRef.current = setTimeout(finishCapture, AUTO_CAPTURE_SILENCE_MS);
    };

    recognition.onerror = (event) => {
      console.error("[LedgerFlow auto] capture recognition.onerror:", event.error);
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setMicError("Microphone permission denied. Please allow mic access in your browser settings and try again.");
        listenModeRef.current = "manual";
        setListenModePersisted("manual");
      } else if (event.error !== "no-speech") {
        setMicError(`Voice recognition error: ${event.error}`);
      }
    };

    recognition.onend = () => {
      console.log("[LedgerFlow auto] capture recognition.onend fired");
      finishCapture();
    };

    autoCaptureRecognitionRef.current = recognition;
    try {
      recognition.start();
      console.log("[LedgerFlow auto] capture recognition.start() called");
    } catch (err) {
      console.error("[LedgerFlow auto] capture recognition.start() threw:", err);
      setMicError(`Could not start voice recognition: ${err instanceof Error ? err.message : String(err)}`);
      autoCaptureRecognitionRef.current = null;
      return;
    }
    setAutoCapturing(true);

    autoCaptureMaxTimerRef.current = setTimeout(() => {
      console.log("[LedgerFlow auto] capture hit the 6s cap");
      finishCapture();
    }, AUTO_CAPTURE_MAX_MS);
  }

  // Toggling is the only place listenMode actually changes (aside from the
  // permission-denied fallback in startAutoMonitoring's catch above), so
  // listenModeRef is kept in sync right here rather than via an effect —
  // an effect body calling stopAutoMonitoring()'s setState synchronously on
  // every mode change would trigger cascading renders.
  function toggleListenMode() {
    const next = listenMode === "auto" ? "manual" : "auto";
    listenModeRef.current = next;
    setListenModePersisted(next);
    if (next !== "auto") {
      stopAutoMonitoring();
      stopAutoCapture();
    }
  }

  // Resumes volume monitoring whenever auto mode is idle (not mid-question,
  // not speaking, not waiting on the assistant). A 2s cooldown applies
  // only right after speech just finished, so the mic doesn't pick up the
  // tail end of the assistant's own voice; every other idle transition
  // (mode just enabled, an abandoned capture) resumes immediately.
  useEffect(() => {
    const justFinishedSpeaking = wasSpeakingRef.current && !speaking;
    wasSpeakingRef.current = speaking;

    if (
      listenMode !== "auto" ||
      listening ||
      speaking ||
      loading ||
      autoCapturing ||
      autoMonitorIntervalRef.current ||
      autoCaptureRecognitionRef.current
    )
      return;

    const timer = setTimeout(
      () => {
        autoResumeTimerRef.current = null;
        startAutoMonitoring();
      },
      justFinishedSpeaking ? AUTO_RESUME_DELAY_MS : 0
    );
    autoResumeTimerRef.current = timer;

    return () => {
      clearTimeout(timer);
      if (autoResumeTimerRef.current === timer) autoResumeTimerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listenMode, listening, speaking, loading, autoCapturing]);

  // Cleanup on unmount only — refs stay current across renders, so the
  // closure captured at mount is enough to tear everything down safely.
  useEffect(() => {
    return () => {
      stopListening();
      stopAutoMonitoring();
      stopAutoCapture();
      if (autoResumeTimerRef.current !== null) clearTimeout(autoResumeTimerRef.current);
      window.speechSynthesis?.cancel();
      naatAudioRef.current?.pause();
    };
  }, []);

  async function startListening() {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || listening || speaking) return;
    setMicError("");

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      setMicError(
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "Microphone permission denied. Please allow mic access in your browser settings and try again."
          : "Could not access the microphone."
      );
      return;
    }
    micStreamRef.current = stream;

    const AudioContextCtor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const audioCtx = new AudioContextCtor();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    audioCtxRef.current = audioCtx;
    analyserRef.current = analyser;

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    const sampleVolume = () => {
      if (!analyserRef.current) return;
      analyserRef.current.getByteTimeDomainData(dataArray);
      let sumSquares = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const v = (dataArray[i] - 128) / 128;
        sumSquares += v * v;
      }
      const rms = Math.sqrt(sumSquares / dataArray.length);
      micLevelRef.current = Math.min(1, rms * 4);
      volumeRafRef.current = requestAnimationFrame(sampleVolume);
    };
    volumeRafRef.current = requestAnimationFrame(sampleVolume);

    const recognition = new Ctor();
    recognition.lang = "en-IN";
    recognition.continuous = true;
    recognition.interimResults = true;

    const AUTO_SUBMIT_SILENCE_MS = 1500;

    recognition.onstart = () => {
      console.log("[LedgerFlow question] recognition.onstart fired — mic is live");
    };

    recognition.onresult = (event) => {
      if (noSpeechTimerRef.current !== null) {
        clearTimeout(noSpeechTimerRef.current);
        noSpeechTimerRef.current = null;
      }

      let combined = "";
      for (let i = 0; i < event.results.length; i++) {
        combined += event.results[i][0].transcript;
      }
      const lastResult = event.results[event.results.length - 1];
      logMicHeard("question", combined, lastResult?.isFinal ?? false);
      setQuestion(combined);

      if (silenceTimerRef.current !== null) clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = setTimeout(() => {
        stopListening();
        askRef.current();
      }, AUTO_SUBMIT_SILENCE_MS);
    };

    recognition.onerror = (event) => {
      console.error("[LedgerFlow question] recognition.onerror:", event.error);
      // Any error that reaches this handler is an unrequested abort — our own
      // stopListening() nulls onerror out *before* calling recognition.stop(),
      // so a user-initiated stop never fires this. That means "aborted" here
      // is always external (mic grabbed by another app, tab backgrounded,
      // OS-level hiccup, etc.) and deserves the same feedback as any other
      // failure — silently swallowing it just makes the mic look dead.
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setMicError("Microphone permission denied. Please allow mic access in your browser settings and try again.");
      } else if (event.error !== "no-speech") {
        setMicError(`Voice recognition error: ${event.error}`);
      }
      stopListening();
    };

    recognition.onend = () => {
      console.log("[LedgerFlow question] recognition.onend fired");
      stopListening();
    };

    recognitionRef.current = recognition;
    recognition.start();
    console.log("[LedgerFlow question] recognition.start() called");
    setListening(true);

    const NO_SPEECH_TIMEOUT_MS = 8000;
    noSpeechTimerRef.current = setTimeout(() => {
      stopListening();
    }, NO_SPEECH_TIMEOUT_MS);
  }

  function toggleListening() {
    if (listening) {
      stopListening();
    } else {
      startListening();
    }
  }

  // Speaks `text` aloud via the Web Speech API, picking the best available
  // male voice matching the language the reply is actually in (English
  // question -> English voice, Urdu question -> Urdu/Hindi voice, since the
  // system prompt already answers in the asker's language). Stops the mic
  // first so it can't hear itself, and — once the user hasn't hit Stop —
  // resumes listening after speech ends so the conversation stays hands-free.
  function speak(text: string) {
    if (!ttsSupported || !voiceEnabled || !text.trim()) return;

    stopListening();
    stopAutoMonitoring();
    stopAutoCapture();
    window.speechSynthesis.cancel();
    autoRestartRef.current = true;

    const replyLang = detectReplyLanguage(text);

    loadSpeechVoices().then((voices) => {
      const utterance = new SpeechSynthesisUtterance(text);
      const voice = pickSpeechVoice(voices, replyLang);
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      } else {
        utterance.lang = replyLang === "ur" ? "ur-PK" : "en-US";
      }

      utterance.onstart = () => setSpeaking(true);
      utterance.onend = () => {
        setSpeaking(false);
        // A naat request queues its target file here instead of resuming the
        // mic — the "Ji zaroor..." response has just finished being said, so
        // now's when playback actually starts.
        if (pendingNaatRef.current) {
          const track = pendingNaatRef.current;
          pendingNaatRef.current = null;
          startNaatPlayback(track);
          return;
        }
        // Manual mode resumes the mic immediately, exactly as before. Auto
        // mode's resume (volume monitoring, after a 2s cooldown) is handled
        // entirely by the effect above, keyed off `speaking` turning false —
        // calling startListening() here would wrongly re-open question
        // capture instead of going back to ambient monitoring.
        if (autoRestartRef.current && voiceEnabled && micSupported && listenModeRef.current === "manual") {
          startListening();
        }
      };
      utterance.onerror = () => setSpeaking(false);

      window.speechSynthesis.speak(utterance);
    });
  }

  function stopAll() {
    autoRestartRef.current = false;
    window.speechSynthesis?.cancel();
    setSpeaking(false);
    stopListening();
    stopAutoMonitoring();
    stopAutoCapture();
    if (autoResumeTimerRef.current !== null) {
      clearTimeout(autoResumeTimerRef.current);
      autoResumeTimerRef.current = null;
    }
  }

  function toggleVoiceEnabled() {
    const next = !voiceEnabled;
    setVoiceEnabledPersisted(next);
    if (!next) {
      autoRestartRef.current = false;
      window.speechSynthesis?.cancel();
      setSpeaking(false);
    }
  }

  async function ask() {
    const q = question.trim();
    if (!q || loading) return;

    if (matchesNaatTrigger(q)) {
      handleNaatRequest();
      return;
    }

    setLoading(true);
    setLog([]);
    setAnswer("");
    setError("");
    setPhase("thinking");
    setActiveTool(null);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q }),
      });

      if (!res.ok || !res.body) {
        setError(`Request failed (${res.status})`);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() ?? "";

        for (const chunk of chunks) {
          const line = chunk.trim();
          if (!line.startsWith("data:")) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;

          const event = JSON.parse(jsonStr) as ChatEvent;
          if (event.type === "status" && event.phase === "thinking") {
            addLog("Thinking...");
            setPhase("thinking");
          } else if (event.type === "status" && event.phase === "tool") {
            addLog(`Calling tool: ${event.tool}`);
            setPhase("tool");
            setActiveTool(event.tool);
          } else if (event.type === "status" && event.phase === "done") {
            addLog("Done");
            setPhase("done");
          } else if (event.type === "answer") {
            setAnswer(event.text);
            speak(event.text);
          } else if (event.type === "error") {
            setError(event.message);
          } else if (event.type === "card_update") {
            handleCardUpdate(event);
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    askRef.current = ask;
  });

  const autoModeStatusText =
    listenMode === "auto" && !speaking && !loading
      ? autoCapturing
        ? "Listening..."
        : autoMonitoring
        ? "Monitoring... (speak to ask)"
        : null
      : null;

  return (
    <main className="container">
      <div className="app-header">
        <h1>LedgerFlow Assistant</h1>
        <p className="subtitle">Ask anything about your workers and ledger.</p>
      </div>

      <div className="main-layout">
        <div className="scene-col">
          <div className="panel-header">
            <span className="panel-title">AI Assistant — Live Activity</span>
            <span className={`panel-status status-${speaking ? "tool" : phase}`}>
              <span className="status-dot" />
              {speaking ? "Speaking" : PANEL_STATUS[phase].label}
            </span>
          </div>
          <SystemOrb
            phase={phase}
            tool={activeTool}
            listening={listening || autoCapturing}
            speaking={speaking}
            micLevelRef={micLevelRef}
            cardDynamics={cardDynamics}
          />
          <PixelOfficeScene phase={phase} tool={activeTool} />
        </div>

        <div className="chat-col">
          <video className="chat-bg-video" autoPlay loop muted playsInline aria-hidden="true">
            <source src="/video/right-bg.mp4" type="video/mp4" />
          </video>
          <div className="chat-bg-overlay" aria-hidden="true" />

          {listenMode === "auto" && (
            <span
              className="auto-mode-indicator"
              title="Auto mode is on — just start talking, no wake word needed"
              aria-hidden="true"
            />
          )}

          {micSupported && (
            <div className="listen-mode-row">
              <span className={`listen-mode-label${listenMode === "manual" ? " active" : ""}`}>Manual</span>
              <button
                type="button"
                role="switch"
                aria-checked={listenMode === "auto"}
                className={`listen-mode-toggle${listenMode === "auto" ? " auto" : ""}`}
                onClick={toggleListenMode}
                aria-label={
                  listenMode === "auto" ? "Switch to manual listening mode" : "Switch to always-listening auto mode"
                }
                title={
                  listenMode === "auto"
                    ? "Auto mode: monitors mic volume and starts capturing the moment you speak — no wake word needed."
                    : "Manual mode: click the mic to talk"
                }
              >
                <span className="listen-mode-knob" />
              </button>
              <span className={`listen-mode-label${listenMode === "auto" ? " active" : ""}`}>Auto</span>
            </div>
          )}

          <div className="input-row">
            <input
              type="text"
              value={question}
              placeholder="e.g. What is Sohail's total payment?"
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && ask()}
              disabled={loading}
            />
            {micSupported && listenMode === "manual" && (
              <button
                type="button"
                className={`mic-button${listening ? " listening" : ""}`}
                onClick={toggleListening}
                disabled={loading}
                aria-label={listening ? "Stop listening" : "Speak your question"}
                title={listening ? "Stop listening" : "Speak your question"}
              >
                <IconMic />
                {listening && <span className="mic-pulse-dot" />}
              </button>
            )}
            {ttsSupported && (
              <button
                type="button"
                className={`speaker-button${voiceEnabled ? "" : " muted"}`}
                onClick={toggleVoiceEnabled}
                aria-label={voiceEnabled ? "Turn voice output off" : "Turn voice output on"}
                title={voiceEnabled ? "Turn voice output off" : "Turn voice output on"}
              >
                {voiceEnabled ? <IconSpeaker /> : <IconSpeakerOff />}
              </button>
            )}
            {(listening || speaking || autoCapturing) && (
              <button
                type="button"
                className="stop-button"
                onClick={stopAll}
                aria-label="Stop listening and speaking"
                title="Stop"
              >
                <IconStop />
              </button>
            )}
            <button onClick={ask} disabled={loading || !question.trim()}>
              {loading ? "Asking..." : "Ask"}
            </button>
          </div>

          {!micSupported && (
            <p className="mic-unsupported-note">Voice input is not supported in this browser.</p>
          )}
          {autoModeStatusText && <p className="auto-mode-status">{autoModeStatusText}</p>}
          {micError && <div className="mic-error">{micError}</div>}

          {log.length > 0 && (
            <ul className="status-log">
              {log.map((entry) => (
                <li key={entry.id}>{entry.label}</li>
              ))}
            </ul>
          )}

          {answer && <div className="answer">{answer}</div>}
          {error && <div className="error">Error: {error}</div>}
        </div>
      </div>

      <audio
        ref={naatAudioRef}
        onEnded={stopNaat}
        onPlay={() => setNaatPlaying(true)}
        onPause={() => setNaatPlaying(false)}
      />
      {naatCurrentTrack && (
        <div className="naat-player-bar">
          <span className="naat-player-track">{naatTrackLabel(naatCurrentTrack)}</span>
          <button
            type="button"
            className="naat-player-btn"
            onClick={toggleNaatPlayPause}
            aria-label={naatPlaying ? "Pause naat" : "Resume naat"}
            title={naatPlaying ? "Pause" : "Play"}
          >
            {naatPlaying ? <IconPause /> : <IconPlay />}
          </button>
          <button
            type="button"
            className="naat-player-btn"
            onClick={stopNaat}
            aria-label="Stop naat"
            title="Stop"
          >
            <IconStop />
          </button>
          <input
            type="range"
            className="naat-player-volume"
            min={0}
            max={1}
            step={0.01}
            value={naatVolume}
            onChange={(e) => handleNaatVolumeChange(Number(e.target.value))}
            aria-label="Naat volume"
          />
        </div>
      )}
    </main>
  );
}
