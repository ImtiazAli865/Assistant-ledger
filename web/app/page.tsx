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

// Fibonacci sphere: evenly distributes `count` points on a unit sphere using
// the golden angle, deterministic (no RNG) so it's stable across renders.
// Reused below as the seed distribution for the head's general surface fill.
function fibonacciSpherePositions(count: number): Float32Array {
  const positions = new Float32Array(count * 3);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    positions[i * 3] = Math.cos(theta) * radiusAtY;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = Math.sin(theta) * radiusAtY;
  }
  return positions;
}

// Deterministic PRNG (mulberry32) so the head's particle scatter is stable
// across renders/reloads instead of reshuffling on every mount.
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

// --- Procedural head: an implicit surface built from blended primitives ---
//
// The head has no external model/asset. It's a signed-distance field (SDF)
// assembled from a handful of ellipsoids/spheres placed at the profile
// silhouette points of a side-facing head — skull, brow/forehead, jaw, chin,
// nose bridge, nose tip, lips, neck, and both ears — smoothly blended
// (polynomial smooth-min) so they read as one organic surface rather than
// separate blobs. Particles are then found by starting from a scatter of
// seed points and using a few Newton iterations to walk each one downhill
// along the field's gradient until it settles on the zero level set (the
// surface) — the standard trick for sampling points on an implicit surface
// without marching cubes or any mesh asset.
//
// Coordinates: +x = forward (the face points toward +x, i.e. screen right),
// +y = up, +z = the ear-to-ear axis (head width).
type HeadPrimitive = { c: [number, number, number]; r: [number, number, number]; k: number };

// Placements below were verified with an exact (non-approximate) ellipsoid
// membership test + 3D voxel flood-fill: the plain union of these primitives
// is a single connected solid (every feature genuinely overlaps its
// neighbour), so the smooth-min blend below can only ever add more surface,
// never leave a feature floating disconnected from the rest of the head.
const HEAD_PRIMITIVES: HeadPrimitive[] = [
  { c: [-0.16, 0.46, 0], r: [0.56, 0.58, 0.5], k: 0 }, // skull (base shape, unioned in directly)
  { c: [0.24, 0.58, 0], r: [0.34, 0.28, 0.42], k: 0.2 }, // forehead / brow
  { c: [0.02, -0.18, 0], r: [0.38, 0.34, 0.4], k: 0.2 }, // jaw
  { c: [0.4, -0.46, 0], r: [0.14, 0.14, 0.14], k: 0.1 }, // chin
  { c: [0.46, 0.32, 0], r: [0.11, 0.11, 0.11], k: 0.09 }, // nose bridge
  { c: [0.6, 0.2, 0], r: [0.13, 0.13, 0.13], k: 0.08 }, // nose tip
  { c: [0.56, 0.06, 0], r: [0.09, 0.09, 0.09], k: 0.09 }, // philtrum (nose-to-lips bridge)
  { c: [0.52, -0.06, 0], r: [0.11, 0.06, 0.16], k: 0.08 }, // lips
  { c: [-0.14, -0.62, 0], r: [0.26, 0.42, 0.24], k: 0.22 }, // neck
  { c: [-0.16, 0.05, 0.46], r: [0.1, 0.18, 0.14], k: 0.14 }, // right ear
  { c: [-0.16, 0.05, -0.46], r: [0.1, 0.18, 0.14], k: 0.14 }, // left ear
];

// IQ's approximate ellipsoid SDF: exact on the surface (which is all this
// needs, since particles are projected onto the zero level set), reduces
// exactly to a sphere SDF when rx=ry=rz.
function sdEllipsoidApprox(
  px: number, py: number, pz: number,
  cx: number, cy: number, cz: number,
  rx: number, ry: number, rz: number
): number {
  const dx = px - cx, dy = py - cy, dz = pz - cz;
  const k0 = Math.sqrt((dx / rx) ** 2 + (dy / ry) ** 2 + (dz / rz) ** 2);
  const k1 = Math.sqrt((dx / (rx * rx)) ** 2 + (dy / (ry * ry)) ** 2 + (dz / (rz * rz)) ** 2);
  if (k1 < 1e-8) return -Math.min(rx, ry, rz);
  return (k0 * (k0 - 1)) / k1;
}

// Polynomial smooth-min (IQ): blends two SDFs into one continuous surface
// instead of the hard crease a plain Math.min would leave at the seam.
function smin(a: number, b: number, k: number): number {
  if (k <= 0) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

function headSDF(x: number, y: number, z: number): number {
  let d = 0;
  for (let i = 0; i < HEAD_PRIMITIVES.length; i++) {
    const p = HEAD_PRIMITIVES[i];
    const pd = sdEllipsoidApprox(x, y, z, p.c[0], p.c[1], p.c[2], p.r[0], p.r[1], p.r[2]);
    d = i === 0 ? pd : smin(d, pd, p.k);
  }
  return d;
}

const SDF_GRADIENT_EPS = 0.0015;
function headSDFGradient(x: number, y: number, z: number): [number, number, number] {
  const inv = 1 / (2 * SDF_GRADIENT_EPS);
  return [
    (headSDF(x + SDF_GRADIENT_EPS, y, z) - headSDF(x - SDF_GRADIENT_EPS, y, z)) * inv,
    (headSDF(x, y + SDF_GRADIENT_EPS, z) - headSDF(x, y - SDF_GRADIENT_EPS, z)) * inv,
    (headSDF(x, y, z + SDF_GRADIENT_EPS) - headSDF(x, y, z - SDF_GRADIENT_EPS)) * inv,
  ];
}

// Newton-walks a seed point downhill along the SDF gradient until it settles
// on the surface, returning both the settled position and the surface
// normal there (reused later to jitter particles along their own normal).
function projectToHeadSurface(
  x: number, y: number, z: number, iterations = 12
): [number, number, number, number, number, number] {
  let px = x, py = y, pz = z;
  let nx = 0, ny = 1, nz = 0;
  for (let i = 0; i < iterations; i++) {
    const d = headSDF(px, py, pz);
    const [gx, gy, gz] = headSDFGradient(px, py, pz);
    const glen = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1e-6;
    nx = gx / glen;
    ny = gy / glen;
    nz = gz / glen;
    px -= nx * d;
    py -= ny * d;
    pz -= nz * d;
  }
  return [px, py, pz, nx, ny, nz];
}

const HEAD_PARTICLE_COUNT = 1800;

// Named feature seeds guarantee every part called out in the design (nose,
// lips, chin, ears, ...) gets enough particles of its own — a purely
// general/uniform scatter would under-sample small features like the ears.
function buildHeadParticles(totalCount: number): { positions: Float32Array; normals: Float32Array; count: number } {
  const rng = mulberry32(0x4c4647); // "LFG" — arbitrary fixed seed, just for determinism
  const featureSeeds: Array<{ center: [number, number, number]; radius: number; count: number }> = [
    { center: HEAD_PRIMITIVES[1].c, radius: 0.4, count: 120 }, // forehead
    { center: HEAD_PRIMITIVES[2].c, radius: 0.42, count: 150 }, // jaw
    { center: HEAD_PRIMITIVES[3].c, radius: 0.16, count: 55 }, // chin
    { center: HEAD_PRIMITIVES[4].c, radius: 0.13, count: 50 }, // nose bridge
    { center: HEAD_PRIMITIVES[5].c, radius: 0.15, count: 70 }, // nose tip
    { center: HEAD_PRIMITIVES[6].c, radius: 0.12, count: 35 }, // philtrum
    { center: HEAD_PRIMITIVES[7].c, radius: 0.17, count: 60 }, // lips
    { center: HEAD_PRIMITIVES[8].c, radius: 0.45, count: 170 }, // neck
    { center: HEAD_PRIMITIVES[9].c, radius: 0.17, count: 85 }, // right ear
    { center: HEAD_PRIMITIVES[10].c, radius: 0.17, count: 85 }, // left ear
  ];
  const featureTotal = featureSeeds.reduce((sum, f) => sum + f.count, 0);
  const generalCount = Math.max(0, totalCount - featureTotal);

  const seeds: Array<[number, number, number]> = [];

  // General coverage: fibonacci points over a bounding ellipsoid enclosing
  // the whole head+neck; projection below settles most of these onto the
  // nearest large surface (skull, jaw, neck), giving even overall coverage.
  const general = fibonacciSpherePositions(generalCount);
  for (let i = 0; i < generalCount; i++) {
    seeds.push([general[i * 3] * 0.85, general[i * 3 + 1] * 1.05, general[i * 3 + 2] * 0.68]);
  }

  // Feature coverage: points jittered around each named feature's own
  // center, so small parts always end up with a visible particle cluster.
  for (const feature of featureSeeds) {
    for (let i = 0; i < feature.count; i++) {
      const theta = Math.acos(2 * rng() - 1);
      const phi = 2 * Math.PI * rng();
      const r = feature.radius * (0.3 + 0.7 * rng());
      seeds.push([
        feature.center[0] + Math.sin(theta) * Math.cos(phi) * r,
        feature.center[1] + Math.cos(theta) * r,
        feature.center[2] + Math.sin(theta) * Math.sin(phi) * r,
      ]);
    }
  }

  const positions = new Float32Array(seeds.length * 3);
  const normals = new Float32Array(seeds.length * 3);
  for (let i = 0; i < seeds.length; i++) {
    const [sx, sy, sz] = seeds[i];
    const [px, py, pz, nx, ny, nz] = projectToHeadSurface(sx, sy, sz);
    positions[i * 3] = px;
    positions[i * 3 + 1] = py;
    positions[i * 3 + 2] = pz;
    normals[i * 3] = nx;
    normals[i * 3 + 1] = ny;
    normals[i * 3 + 2] = nz;
  }

  return { positions, normals, count: seeds.length };
}

// Builds the "neural network diagram" mesh: each particle links to its k
// nearest neighbours, deduplicated into an undirected edge list, plus a
// per-vertex BFS hop-distance from the head's core — used to animate a
// pulse of light travelling outward through the mesh when thinking.
function buildHeadMeshEdges(positions: Float32Array, k = 3): { edgePositions: Float32Array; edgeDepthRank: Float32Array } {
  const n = positions.length / 3;
  const neighbors: number[][] = Array.from({ length: n }, () => [] as number[]);

  for (let i = 0; i < n; i++) {
    const xi = positions[i * 3];
    const yi = positions[i * 3 + 1];
    const zi = positions[i * 3 + 2];
    const best: Array<[number, number]> = [];
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const dx = positions[j * 3] - xi;
      const dy = positions[j * 3 + 1] - yi;
      const dz = positions[j * 3 + 2] - zi;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (best.length < k) {
        best.push([distSq, j]);
        best.sort((a, b) => a[0] - b[0]);
      } else if (distSq < best[best.length - 1][0]) {
        best[best.length - 1] = [distSq, j];
        best.sort((a, b) => a[0] - b[0]);
      }
    }
    neighbors[i] = best.map(([, j]) => j);
  }

  const edgeSet = new Set<string>();
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    for (const j of neighbors[i]) {
      const key = i < j ? `${i}_${j}` : `${j}_${i}`;
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      edges.push(i < j ? [i, j] : [j, i]);
    }
  }

  const adjacency: number[][] = Array.from({ length: n }, () => [] as number[]);
  for (const [a, b] of edges) {
    adjacency[a].push(b);
    adjacency[b].push(a);
  }

  // BFS from the particle nearest the head's core outward through the mesh.
  let rootIndex = 0;
  let bestDistSq = Infinity;
  for (let i = 0; i < n; i++) {
    const dx = positions[i * 3];
    const dy = positions[i * 3 + 1] - 0.1;
    const dz = positions[i * 3 + 2];
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      rootIndex = i;
    }
  }
  const depth = new Int32Array(n).fill(-1);
  depth[rootIndex] = 0;
  const queue: number[] = [rootIndex];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    for (const next of adjacency[cur]) {
      if (depth[next] === -1) {
        depth[next] = depth[cur] + 1;
        queue.push(next);
      }
    }
  }
  for (let i = 0; i < n; i++) if (depth[i] === -1) depth[i] = 0;
  const maxDepth = Math.max(1, ...depth);

  const edgePositions = new Float32Array(edges.length * 6);
  const edgeDepthRank = new Float32Array(edges.length * 2);
  edges.forEach(([a, b], idx) => {
    edgePositions[idx * 6] = positions[a * 3];
    edgePositions[idx * 6 + 1] = positions[a * 3 + 1];
    edgePositions[idx * 6 + 2] = positions[a * 3 + 2];
    edgePositions[idx * 6 + 3] = positions[b * 3];
    edgePositions[idx * 6 + 4] = positions[b * 3 + 1];
    edgePositions[idx * 6 + 5] = positions[b * 3 + 2];
    edgeDepthRank[idx * 2] = depth[a] / maxDepth;
    edgeDepthRank[idx * 2 + 1] = depth[b] / maxDepth;
  });

  return { edgePositions, edgeDepthRank };
}

// Soft radial glow sprite texture; `stops` are [offset, cssColor] pairs.
function makeGlowTexture(stops: [number, string][]): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d")!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size * 0.5);
  for (const [offset, color] of stops) grad.addColorStop(offset, color);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(c);
  texture.needsUpdate = true;
  return texture;
}

const HEAD_PARTICLE_VERTEX_SHADER = `
  attribute vec3 aNormal;
  attribute float aScale;
  attribute float aPhase;
  uniform float uTime;
  uniform float uJitterAmount;
  uniform float uJitterSpeed;
  uniform float uSizeScale;
  varying float vDepth;
  varying float vTwinkle;
  void main() {
    float wobble = sin(uTime * uJitterSpeed + aPhase) * uJitterAmount;
    vec3 pos = position + aNormal * wobble;
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    vDepth = -mvPosition.z;
    vTwinkle = 0.75 + 0.25 * sin(uTime * 1.8 + aPhase * 1.3);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = (9.0 * aScale * uSizeScale * vTwinkle) / -mvPosition.z;
  }
`;

// Particles further from the camera are dimmer and smaller (vDepth-driven
// fade), giving the point cloud a sense of depth around the head.
const HEAD_PARTICLE_FRAGMENT_SHADER = `
  uniform vec3 uColor;
  uniform float uBrightness;
  uniform float uNear;
  uniform float uFar;
  varying float vDepth;
  varying float vTwinkle;
  void main() {
    vec2 c = gl_PointCoord - vec2(0.5);
    float d = length(c);
    if (d > 0.5) discard;
    float depthFade = 1.0 - smoothstep(uNear, uFar, vDepth);
    float soft = 1.0 - smoothstep(0.24, 0.5, d);
    float glow = uBrightness * vTwinkle * (0.35 + 0.65 * depthFade);
    gl_FragColor = vec4(uColor * (0.6 + 0.6 * depthFade) * vTwinkle, glow * soft);
  }
`;

// Each line vertex carries the BFS hop-rank of its endpoint particle; a
// travelling sine wave keyed off that rank reads as a pulse of light
// propagating outward through the mesh from the head's core.
const HEAD_LINE_VERTEX_SHADER = `
  attribute float aDepthRank;
  uniform float uTime;
  uniform float uPulseActive;
  uniform float uPulseSpeed;
  varying float vBrightness;
  void main() {
    float wave = 0.5 + 0.5 * sin(aDepthRank * 18.0 - uTime * uPulseSpeed);
    float pulse = pow(wave, 4.0) * uPulseActive;
    vBrightness = 0.16 + pulse * 1.4;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const HEAD_LINE_FRAGMENT_SHADER = `
  uniform vec3 uColor;
  uniform float uBaseOpacity;
  varying float vBrightness;
  void main() {
    gl_FragColor = vec4(uColor, uBaseOpacity * vBrightness);
  }
`;

type ThreeOrbState = {
  renderer: THREE.WebGLRenderer;
  composer: EffectComposer;
  reducedMotion: boolean;
  renderStatic: () => void;
};

// Synthetic amplitude curve used to pulse the head while TTS is speaking —
// there's no real audio signal to sample there, so two out-of-phase sine
// waves approximate the same lively, uneven pulse the mic-driven listening
// state gets from micLevelRef.
function speakingPulseLevel(timeMs: number): number {
  return Math.min(1, 0.35 + 0.35 * Math.abs(Math.sin(timeMs / 130)) + 0.2 * Math.abs(Math.sin(timeMs / 310)));
}

function headTargetsForPhase(phase: Phase, speaking: boolean) {
  const active = phase === "thinking" || phase === "tool";
  return {
    brightness: active ? 1.0 : speaking ? 0.85 : 0.5,
    jitterAmount: active ? 0.026 : 0.01,
    jitterSpeed: active ? 3.4 : 1.0,
    sizeScale: active ? 1.15 : 1.0,
    pulseActive: active ? 1.0 : 0.1,
    pulseSpeed: active ? 6.5 : 1.6,
    yawAmplitude: active ? THREE.MathUtils.degToRad(11) : THREE.MathUtils.degToRad(6),
    yawSpeed: active ? 2600 : 7000,
    haloOpacity: speaking ? 0.4 : active ? 0.2 : 0.1,
    haloScale: speaking ? 1.4 : active ? 1.15 : 1.0,
    bloomStrength: speaking ? 0.85 : active ? 0.65 : 0.45,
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
    const HEAD_COLOR = new THREE.Color(0x00d4ff);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 10);
    camera.position.z = 3.4;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;

    const { positions, normals, count } = buildHeadParticles(HEAD_PARTICLE_COUNT);
    const scales = new Float32Array(count);
    const phases = new Float32Array(count);
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < count; i++) {
      scales[i] = 0.7 + (i % 5) * 0.08;
      phases[i] = (i * goldenAngle) % (Math.PI * 2);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aNormal", new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));
    geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));

    const particleMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uJitterAmount: { value: 0.01 },
        uJitterSpeed: { value: 1.0 },
        uSizeScale: { value: 1.0 },
        uBrightness: { value: 0.5 },
        uColor: { value: HEAD_COLOR.clone() },
        uNear: { value: camera.position.z - 1.6 },
        uFar: { value: camera.position.z + 1.6 },
      },
      vertexShader: HEAD_PARTICLE_VERTEX_SHADER,
      fragmentShader: HEAD_PARTICLE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const points = new THREE.Points(geometry, particleMaterial);
    points.renderOrder = 2;

    const { edgePositions, edgeDepthRank } = buildHeadMeshEdges(positions, 3);
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute("position", new THREE.BufferAttribute(edgePositions, 3));
    lineGeometry.setAttribute("aDepthRank", new THREE.BufferAttribute(edgeDepthRank, 1));

    const lineMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uPulseActive: { value: 0.1 },
        uPulseSpeed: { value: 1.6 },
        uColor: { value: HEAD_COLOR.clone() },
        uBaseOpacity: { value: 0.28 },
      },
      vertexShader: HEAD_LINE_VERTEX_SHADER,
      fragmentShader: HEAD_LINE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const lines = new THREE.LineSegments(lineGeometry, lineMaterial);
    lines.renderOrder = 1;

    const headGroup = new THREE.Group();
    headGroup.add(lines);
    headGroup.add(points);
    scene.add(headGroup);

    // Soft ambient glow behind the head; mostly dormant, blooms outward
    // when speaking (see the "speaking" case in the animate loop below).
    const haloTexture = makeGlowTexture([
      [0, "rgba(0,212,255,0.55)"],
      [0.45, "rgba(0,150,255,0.22)"],
      [1, "rgba(5,7,10,0)"],
    ]);
    const haloMaterial = new THREE.SpriteMaterial({
      map: haloTexture,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      opacity: 0.16,
    });
    const haloSprite = new THREE.Sprite(haloMaterial);
    haloSprite.renderOrder = 0;
    haloSprite.scale.setScalar(1.8);
    scene.add(haloSprite);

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
    }
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    const baseCameraZ = camera.position.z;

    function renderStatic() {
      const t = headTargetsForPhase(phaseRef.current, speakingRef.current);
      particleMaterial.uniforms.uBrightness.value = t.brightness;
      particleMaterial.uniforms.uJitterAmount.value = t.jitterAmount;
      particleMaterial.uniforms.uJitterSpeed.value = t.jitterSpeed;
      particleMaterial.uniforms.uSizeScale.value = t.sizeScale;
      lineMaterial.uniforms.uPulseActive.value = t.pulseActive;
      lineMaterial.uniforms.uPulseSpeed.value = t.pulseSpeed;
      haloMaterial.opacity = t.haloOpacity;
      haloSprite.scale.setScalar(1.8 * t.haloScale);
      bloomPass.strength = t.bloomStrength;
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
        const t = headTargetsForPhase(phaseRef.current, speakingRef.current);
        // Frame-rate independent easing: converges toward the target smoothly
        // regardless of the interval between frames.
        const ease = 1 - Math.pow(0.001, dt / 1000);

        // While listening, live mic volume (0..1) boosts brightness/jitter
        // on top of the phase target. While speaking, a synthetic pulse
        // curve stands in for mic volume so the head reacts the same way to
        // the assistant's own voice.
        const reactive = listeningRef.current || speakingRef.current;
        const micLevel = listeningRef.current
          ? micLevelRef.current
          : speakingRef.current
          ? speakingPulseLevel(time)
          : 0;
        const brightnessTarget = reactive ? Math.min(1, t.brightness + micLevel * 0.4) : t.brightness;
        const jitterTarget = reactive ? t.jitterAmount + micLevel * 0.045 : t.jitterAmount;
        const pulseTarget = reactive ? Math.max(t.pulseActive, micLevel * 0.7) : t.pulseActive;

        particleMaterial.uniforms.uTime.value = time / 1000;
        particleMaterial.uniforms.uBrightness.value = lerp(particleMaterial.uniforms.uBrightness.value, brightnessTarget, ease);
        particleMaterial.uniforms.uJitterAmount.value = lerp(particleMaterial.uniforms.uJitterAmount.value, jitterTarget, ease);
        particleMaterial.uniforms.uJitterSpeed.value = lerp(particleMaterial.uniforms.uJitterSpeed.value, t.jitterSpeed, ease);
        particleMaterial.uniforms.uSizeScale.value = lerp(particleMaterial.uniforms.uSizeScale.value, t.sizeScale, ease);

        lineMaterial.uniforms.uTime.value = time / 1000;
        lineMaterial.uniforms.uPulseActive.value = lerp(lineMaterial.uniforms.uPulseActive.value, pulseTarget, ease);
        lineMaterial.uniforms.uPulseSpeed.value = lerp(lineMaterial.uniforms.uPulseSpeed.value, t.pulseSpeed, ease);

        // Gentle overall "breathing" scale keeps the head feeling alive at rest.
        const breathe = 1 + Math.sin(time / 2600) * 0.018;
        headGroup.scale.setScalar(breathe);

        // A slow look-around sway — a few degrees back and forth, never a
        // full spin — widening and quickening while thinking/running a tool.
        headGroup.rotation.y = Math.sin(time / t.yawSpeed) * t.yawAmplitude;
        headGroup.rotation.x = Math.sin(time / 5200) * 0.05;

        // Speaking: a bloom of light pulses outward from the head, synced to
        // the same synthetic amplitude curve driving the speech animation.
        const speakBloom = speakingRef.current ? 1 + speakingPulseLevel(time) * 0.3 : 1;
        haloMaterial.opacity = lerp(haloMaterial.opacity, t.haloOpacity, ease);
        haloSprite.scale.setScalar(1.8 * lerp(1, t.haloScale, ease) * speakBloom);
        bloomPass.strength = lerp(bloomPass.strength, t.bloomStrength * speakBloom, ease);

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
      geometry.dispose();
      particleMaterial.dispose();
      lineGeometry.dispose();
      lineMaterial.dispose();
      haloTexture.dispose();
      haloMaterial.dispose();
      composer.dispose();
      renderer.dispose();
      stateRef.current = null;
    };
    // micLevelRef's identity is stable (created once via useRef in the
    // parent) — listed only to satisfy exhaustive-deps, not because it
    // should re-run this mount-once WebGL setup.
  }, [micLevelRef]);

  return (
    <div ref={mountRef} className="orb-canvas-wrap">
      <canvas ref={canvasRef} />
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
          <div className={`status-label-html${active ? " active" : ""}`}>{statusLabel}</div>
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

  // Cleanup on unmount only — refs stay current across renders, so the
  // closure captured at mount is enough to tear everything down safely.
  useEffect(() => {
    return () => {
      stopListening();
      window.speechSynthesis?.cancel();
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
          ? "Microphone permission denied hai. Browser settings mein mic allow karke dobara try karein."
          : "Microphone access nahi mil saka."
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

    recognition.onresult = (event) => {
      if (noSpeechTimerRef.current !== null) {
        clearTimeout(noSpeechTimerRef.current);
        noSpeechTimerRef.current = null;
      }

      let combined = "";
      for (let i = 0; i < event.results.length; i++) {
        combined += event.results[i][0].transcript;
      }
      setQuestion(combined);

      if (silenceTimerRef.current !== null) clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = setTimeout(() => {
        stopListening();
        askRef.current();
      }, AUTO_SUBMIT_SILENCE_MS);
    };

    recognition.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setMicError("Microphone permission denied hai. Browser settings mein mic allow karke dobara try karein.");
      } else if (event.error !== "aborted" && event.error !== "no-speech") {
        setMicError("Voice recognition mein masla aa gaya, dobara koshish karein.");
      }
      stopListening();
    };

    recognition.onend = () => {
      stopListening();
    };

    recognitionRef.current = recognition;
    recognition.start();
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
        if (autoRestartRef.current && voiceEnabled && micSupported) {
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

  return (
    <main className="container">
      <div className="app-header">
        <h1>LedgerFlow Assistant</h1>
        <p className="subtitle">Apne workers ke ledger se related sawal poochein.</p>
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
          <SystemOrb phase={phase} tool={activeTool} listening={listening} speaking={speaking} micLevelRef={micLevelRef} />
          <PixelOfficeScene phase={phase} tool={activeTool} />
        </div>

        <div className="chat-col">
          <div className="input-row">
            <input
              type="text"
              value={question}
              placeholder="e.g. Sohail ka total payment kitna hai?"
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && ask()}
              disabled={loading}
            />
            {micSupported && (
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
            {(listening || speaking) && (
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
    </main>
  );
}
