"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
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
  | { type: "error"; message: string };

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


function SystemOrb({
  phase,
  tool,
  listening,
  speaking,
  micLevelRef,
}: {
  phase: Phase;
  tool: string | null;
  listening: boolean;
  speaking: boolean;
  micLevelRef: React.RefObject<number>;
}) {
  const active = phase === "thinking" || phase === "tool" || listening || speaking;
  const toolActive = phase === "tool";
  const activeStation = toolActive && tool ? TOOL_STATION[tool] ?? null : null;
  const statusLabel = speaking ? "SPEAKING" : listening ? "LISTENING" : active ? "THINKING" : "SYSTEM ACTIVE";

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
                <circle className="node-dot" cx={30} cy={y} r={4} fill={meta.hex} />
                <text className="node-label" x={22} y={y + 3} textAnchor="end">
                  {meta.label}
                </text>
                {isActive && (
                  <circle className="tool-pulse visible" r={3} fill={meta.hex} style={{ offsetPath: `path('${d}')` }} />
                )}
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
                <circle className="node-dot" cx={HUB_VIEWBOX_W - 30} cy={y} r={4} fill={meta.hex} />
                <text className="node-label" x={HUB_VIEWBOX_W - 22} y={y + 3} textAnchor="start">
                  {meta.label}
                </text>
                {isActive && (
                  <circle className="tool-pulse visible" r={3} fill={meta.hex} style={{ offsetPath: `path('${d}')` }} />
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

// --- Pixel-art office scene ----------------------------------------------
//
// A top-down, retro-game-style office (hand-drawn SVG, no external sprite
// assets) with four walled rooms — one per station — connected by an open
// aisle. Each room has a seated worker at a desk; a single teal "assistant"
// character walks the aisle to whichever room's tool is currently running
// and pops a speech bubble with what it's doing, mirroring the hub above.

type Point = { x: number; y: number };
type HairStyle = "cap" | "spiky" | "ponytail" | "fringe";

// Must match the .pixel-char { transition: transform ... } duration in globals.css.
const WALK_DURATION_MS = 900;

function Desk({ x, y, screenColor = "#4fd67a" }: Point & { screenColor?: string }) {
  return (
    <g>
      <rect className="desk-leg" x={x - 28} y={y + 22} width={6} height={12} />
      <rect className="desk-leg" x={x + 22} y={y + 22} width={6} height={12} />
      <rect className="desk-top" x={x - 32} y={y + 8} width={64} height={26} rx={2} />
      <rect className="monitor-frame" x={x - 12} y={y - 10} width={24} height={18} rx={2} />
      <rect className="monitor-screen" x={x - 9} y={y - 7} width={18} height={12} fill={screenColor} />
      <rect className="papers papers-2" x={x - 27} y={y + 11} width={13} height={9} rx={1} />
      <rect className="papers" x={x - 26} y={y + 13} width={13} height={9} rx={1} />
      <rect className="mug-body" x={x + 16} y={y + 15} width={8} height={8} rx={2} />
      <path className="mug-handle" d={`M ${x + 24},${y + 17} q4,0 4,3 q0,3 -4,3`} />
    </g>
  );
}

function Chair({ x, y }: Point) {
  return <rect className="chair" x={x - 9} y={y + 10} width={18} height={14} rx={3} />;
}

function FilingCabinet({ x, y, highlight = false }: Point & { highlight?: boolean }) {
  return (
    <g>
      <rect className={highlight ? "cabinet-body cabinet-highlight" : "cabinet-body"} x={x} y={y} width={50} height={72} rx={2} />
      <line className="cabinet-drawer-line" x1={x} y1={y + 24} x2={x + 50} y2={y + 24} />
      <line className="cabinet-drawer-line" x1={x} y1={y + 48} x2={x + 50} y2={y + 48} />
      <rect className="cabinet-handle" x={x + 21} y={y + 9} width={8} height={3} rx={1} />
      <rect className="cabinet-handle" x={x + 21} y={y + 33} width={8} height={3} rx={1} />
      <rect className="cabinet-handle" x={x + 21} y={y + 57} width={8} height={3} rx={1} />
    </g>
  );
}

function Shelf({ x, y, width = 90 }: Point & { width?: number }) {
  return (
    <g>
      <rect className="shelf" x={x} y={y} width={width} height={44} />
      <line className="shelf-line" x1={x} y1={y + 15} x2={x + width} y2={y + 15} />
      <line className="shelf-line" x1={x} y1={y + 30} x2={x + width} y2={y + 30} />
      <rect className="shelf-item" x={x + 6} y={y + 3} width={8} height={10} />
      <rect className="shelf-item" x={x + 20} y={y + 4} width={6} height={9} />
      <rect className="shelf-item" x={x + width - 16} y={y + 18} width={9} height={10} />
      <rect className="shelf-item" x={x + 12} y={y + 33} width={7} height={9} />
    </g>
  );
}

function Plant({ x, y }: Point) {
  return (
    <g>
      <path className="plant-leaf" d={`M${x},${y} q-10,-18 -2,-24 q6,10 2,24 Z`} />
      <path className="plant-leaf" d={`M${x},${y} q10,-20 3,-26 q-7,10 -3,26 Z`} />
      <path className="plant-leaf" d={`M${x},${y} q0,-22 0,-28 q4,12 0,28 Z`} />
      <rect className="plant-pot" x={x - 8} y={y} width={16} height={12} rx={2} />
    </g>
  );
}

function WaterCooler({ x, y }: Point) {
  return (
    <g>
      <rect className="cooler-base" x={x - 8} y={y + 20} width={16} height={8} rx={1} />
      <rect className="cooler-body" x={x - 7} y={y - 6} width={14} height={26} rx={2} />
      <rect className="cooler-jug" x={x - 6} y={y - 18} width={12} height={14} rx={5} />
    </g>
  );
}

function Printer({ x, y }: Point) {
  return (
    <g>
      <rect className="printer-body" x={x - 16} y={y - 10} width={32} height={22} rx={3} />
      <rect className="printer-tray" x={x - 12} y={y - 16} width={24} height={8} rx={1} />
      <rect className="printer-paper" x={x - 8} y={y - 19} width={16} height={5} rx={1} />
      <rect className="printer-light" x={x + 6} y={y - 3} width={4} height={3} rx={1} />
    </g>
  );
}

function Rug({ x, y, width, height }: Point & { width: number; height: number }) {
  return (
    <g>
      <rect className="rug" x={x} y={y} width={width} height={height} rx={10} />
      <rect className="rug-inner" x={x + 8} y={y + 8} width={width - 16} height={height - 16} rx={8} />
    </g>
  );
}

function Poster({ x, y }: Point) {
  return (
    <g>
      <rect className="poster" x={x} y={y} width={22} height={16} rx={1} />
      <line className="poster-line" x1={x + 4} y1={y + 5} x2={x + 18} y2={y + 5} />
      <line className="poster-line" x1={x + 4} y1={y + 9} x2={x + 14} y2={y + 9} />
    </g>
  );
}

function Clock({ x, y }: Point) {
  return (
    <g>
      <circle className="clock-face" cx={x} cy={y} r={9} />
      <line className="clock-hand" x1={x} y1={y} x2={x} y2={y - 5} />
      <line className="clock-hand" x1={x} y1={y} x2={x + 4} y2={y} />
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

// Room layout: 4 equal rooms in a row, each divided by a wall with a door
// gap between y=75 and y=145 — that same open band is reused as the aisle
// the assistant walks along, so a straight horizontal move never clips a wall.
const ROOM_BOUNDS: Record<StationKey, { start: number; end: number }> = {
  ledger: { start: 10, end: 202 },
  balance: { start: 208, end: 400 },
  payments: { start: 406, end: 598 },
  reports: { start: 604, end: 790 },
};
const DIVIDER_XS = [202, 400, 598];

const WORKER_DESK: Record<StationKey, Point> = {
  ledger: { x: 90, y: 110 },
  balance: { x: 288, y: 110 },
  payments: { x: 486, y: 110 },
  reports: { x: 675, y: 110 },
};

const STATION_VISIT: Record<StationKey, Point> = {
  ledger: { x: 155, y: 110 },
  balance: { x: 353, y: 110 },
  payments: { x: 551, y: 110 },
  reports: { x: 735, y: 110 },
};

const ASSISTANT_HOME_2D: Point = { x: 403, y: 110 };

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

function PixelOfficeScene({ phase, tool }: { phase: Phase; tool: string | null }) {
  const targetStation = phase === "tool" && tool ? TOOL_STATION[tool] ?? null : null;
  const targetPos = targetStation ? STATION_VISIT[targetStation] : ASSISTANT_HOME_2D;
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

  return (
    <div className="office-scene">
      <svg viewBox="0 0 800 400" preserveAspectRatio="xMidYMid meet">
        <defs>
          <pattern id="floor-tiles" width={24} height={24} patternUnits="userSpaceOnUse">
            <path className="tile-line" d="M 24 0 L 0 0 0 24" />
          </pattern>
        </defs>

        <rect className="room-fill" x={10} y={10} width={780} height={380} rx={6} />
        <rect x={10} y={10} width={780} height={380} rx={6} fill="url(#floor-tiles)" />

        <Rug x={16} y={296} width={140} height={84} />

        {/* dividing walls, each with a door gap between y=75 and y=145 */}
        {DIVIDER_XS.map((x) => (
          <g key={x}>
            <rect className="wall" x={x} y={10} width={6} height={65} />
            <rect className="wall" x={x} y={145} width={6} height={245} />
          </g>
        ))}
        <rect className="wall-outer" x={10} y={10} width={780} height={380} rx={6} />

        {STATION_ORDER.map((key) => (
          <text
            key={key}
            className="room-label"
            x={(ROOM_BOUNDS[key].start + ROOM_BOUNDS[key].end) / 2}
            y={24}
            textAnchor="middle"
          >
            {STATION_META[key].label.toUpperCase()}
          </text>
        ))}

        {/* ledger room: directory & roster */}
        <Poster x={30} y={40} />
        <Shelf x={40} y={205} width={110} />
        <Plant x={175} y={330} />

        {/* balance room: filed records */}
        <FilingCabinet x={230} y={45} />
        <FilingCabinet x={290} y={45} highlight />
        <Clock x={370} y={26} />
        <Plant x={355} y={330} />

        {/* payments room: transactions */}
        <Poster x={420} y={40} />
        <Printer x={430} y={235} />
        <WaterCooler x={565} y={330} />

        {/* reports room: analytics */}
        <Poster x={620} y={40} />
        <Shelf x={615} y={210} width={130} />
        <Plant x={760} y={65} />
        <Plant x={760} y={330} />

        {/* desks + chairs (drawn before workers so workers sit "in front") */}
        {STATION_ORDER.map((key) => (
          <g key={key}>
            <Desk x={WORKER_DESK[key].x} y={WORKER_DESK[key].y} screenColor={STATION_META[key].hex} />
            <Chair x={WORKER_DESK[key].x} y={WORKER_DESK[key].y} />
          </g>
        ))}

        {/* seated workers, one per station, always at their desk */}
        {STATION_ORDER.map((key) => {
          const look = WORKER_LOOKS[key];
          const pos = WORKER_DESK[key];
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
