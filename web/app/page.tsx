"use client";

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";

type ChatEvent =
  | { type: "status"; phase: "thinking" }
  | { type: "status"; phase: "tool"; tool: string }
  | { type: "status"; phase: "done" }
  | { type: "answer"; text: string }
  | { type: "error"; message: string };

type LogEntry = { id: number; label: string };
type Phase = "idle" | "thinking" | "tool" | "done";
type ToolKey = "list_workers" | "get_balance" | "total_payment" | "profit_report" | "add_payment";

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
];

const PANEL_STATUS: Record<Phase, { label: string; note: string }> = {
  idle: { label: "Idle", note: "Awaiting a question" },
  thinking: { label: "Thinking", note: "Assistant is analyzing your question" },
  tool: { label: "Running", note: "Executing a ledger tool" },
  done: { label: "Done", note: "Response ready" },
};

function SystemPanel({ phase, tool }: { phase: Phase; tool: string | null }) {
  const status = PANEL_STATUS[phase];

  return (
    <div className="system-panel">
      <div className="panel-header">
        <span className="panel-title">Live System Activity</span>
        <span className={`panel-status status-${phase}`}>
          <span className="status-dot" />
          {status.label}
        </span>
      </div>

      <div className="tool-grid">
        {TOOLS.map(({ key, title, description, activeLabel, color, Icon }) => {
          const isActive = phase === "tool" && tool === key;
          return (
            <div
              key={key}
              className={`tool-card${isActive ? " active" : ""}`}
              style={{ "--accent": color } as React.CSSProperties}
            >
              <div className="tool-icon">
                <Icon />
              </div>
              <div className="tool-info">
                <div className="tool-title">{title}</div>
                <div className="tool-desc">{isActive ? activeLabel : description}</div>
              </div>
              {isActive && <span className="tool-scan" />}
            </div>
          );
        })}
      </div>

      <div className="panel-footer">
        <span className={`footer-pulse${phase !== "idle" ? " active" : ""}`} />
        <span className="footer-text">{status.note}</span>
      </div>
    </div>
  );
}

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

const ORB_PARTICLE_COUNT = 1200;

// Latitude rings, ported from the "Particle globe" reference design
// (claude.ai/design project 84fc17b9-e24e-4ef9-a059-58bfa9f17ca1): seven
// horizontal circles at evenly spaced latitudes on the unit sphere.
const ORB_RING_LATITUDES = [-3, -2, -1, 0, 1, 2, 3].map((k) => (k / 4) * (Math.PI / 2));
const ORB_RING_SEGMENTS = 96;

function ringPositions(lat: number): Float32Array {
  const r = Math.cos(lat);
  const y = Math.sin(lat);
  const positions = new Float32Array((ORB_RING_SEGMENTS + 1) * 3);
  for (let i = 0; i <= ORB_RING_SEGMENTS; i++) {
    const a = (i / ORB_RING_SEGMENTS) * Math.PI * 2;
    positions[i * 3] = Math.cos(a) * r;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = Math.sin(a) * r;
  }
  return positions;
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

const ORB_VERTEX_SHADER = `
  attribute float aScale;
  attribute float aPhase;
  uniform float uSpread;
  uniform float uSizeScale;
  uniform float uTime;
  varying float vDepth;
  varying float vPhase;
  void main() {
    vec3 pos = position * uSpread;
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    vDepth = -mvPosition.z;
    vPhase = aPhase;
    float twinkle = 0.82 + 0.18 * sin(uTime * 1.6 + aPhase);
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = (14.0 * aScale * uSizeScale * twinkle) / -mvPosition.z;
  }
`;

const ORB_FRAGMENT_SHADER = `
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uBrightness;
  uniform float uNear;
  uniform float uFar;
  varying float vDepth;
  varying float vPhase;
  void main() {
    vec2 c = gl_PointCoord - vec2(0.5);
    float d = length(c);
    if (d > 0.5) discard;
    float depthFade = 1.0 - smoothstep(uNear, uFar, vDepth);
    float mixAmt = 0.5 + 0.5 * sin(vPhase * 0.7);
    vec3 color = mix(uColorA, uColorB, clamp(mixAmt, 0.0, 1.0));
    float soft = 1.0 - smoothstep(0.32, 0.5, d);
    float alpha = (0.32 + 0.68 * depthFade) * uBrightness * soft;
    gl_FragColor = vec4(color * (0.6 + 0.4 * depthFade), alpha);
  }
`;

type ThreeOrbState = {
  renderer: THREE.WebGLRenderer;
  material: THREE.ShaderMaterial;
  resizeObserver: ResizeObserver;
  rafId: number;
  reducedMotion: boolean;
  renderStatic: () => void;
};

function orbTargetsForPhase(phase: Phase) {
  const active = phase === "thinking" || phase === "tool";
  return {
    spread: active ? 1.34 : 1.0,
    brightness: active ? 1.0 : 0.58,
    sizeScale: active ? 1.25 : 1.0,
    speed: active ? 0.022 : 0.004,
    ringOpacity: active ? 0.36 : 0.16,
    haloOpacity: active ? 0.95 : 0.55,
    coreOpacity: active ? 0.9 : 0.4,
    atmosphereOpacity: active ? 0.5 : 0.28,
    equatorOpacity: active ? 0.8 : 0.4,
  };
}

// Plain WebGL via Three.js (no React Three Fiber). The scene, renderer, and
// render loop are created once on mount and read the latest phase through a
// ref, so tool-call state changes don't tear down/recreate the WebGL context.
function ThreeOrb({ phase }: { phase: Phase }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef(phase);
  const stateRef = useRef<ThreeOrbState | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
    if (stateRef.current?.reducedMotion) {
      stateRef.current.renderStatic();
    }
  }, [phase]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = mountRef.current;
    if (!canvas || !container) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 10);
    camera.position.z = 3.4;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);

    const positions = fibonacciSpherePositions(ORB_PARTICLE_COUNT);
    const scales = new Float32Array(ORB_PARTICLE_COUNT);
    const phases = new Float32Array(ORB_PARTICLE_COUNT);
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < ORB_PARTICLE_COUNT; i++) {
      scales[i] = 0.65 + (i % 5) * 0.09;
      phases[i] = (i * goldenAngle) % (Math.PI * 2);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));
    geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));

    const orbRadius = 1.15;
    const material = new THREE.ShaderMaterial({
      uniforms: {
        uSpread: { value: 1.0 },
        uBrightness: { value: 0.45 },
        uSizeScale: { value: 1.0 },
        uTime: { value: 0 },
        uColorA: { value: new THREE.Color(0x4fd6c8) },
        uColorB: { value: new THREE.Color(0x8f7bf5) },
        uNear: { value: camera.position.z - orbRadius * 1.4 },
        uFar: { value: camera.position.z + orbRadius * 1.4 },
      },
      vertexShader: ORB_VERTEX_SHADER,
      fragmentShader: ORB_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
    });

    const points = new THREE.Points(geometry, material);
    points.renderOrder = 2;

    const orbGroup = new THREE.Group();
    orbGroup.scale.setScalar(orbRadius);
    orbGroup.add(points);
    scene.add(orbGroup);

    // Latitude rings sit outside the rotating orb group, tilted like an
    // armillary sphere, and drift independently for a layered, gyroscopic feel.
    const ringMaterial = new THREE.LineBasicMaterial({
      color: 0x6fd8e6,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
    });
    const equatorMaterial = new THREE.LineBasicMaterial({
      color: 0xbfe9ff,
      transparent: true,
      opacity: 0.4,
      depthWrite: false,
    });
    const ringsGroup = new THREE.Group();
    ringsGroup.renderOrder = 1;
    ringsGroup.scale.setScalar(orbRadius);
    ringsGroup.rotation.x = THREE.MathUtils.degToRad(24);
    ringsGroup.rotation.z = THREE.MathUtils.degToRad(8);
    const ringGeometries = ORB_RING_LATITUDES.map((lat) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(ringPositions(lat), 3));
      // The lat === 0 ring is the bright "signature" equator band; the rest
      // are the faint surrounding latitude lines.
      ringsGroup.add(new THREE.Line(g, lat === 0 ? equatorMaterial : ringMaterial));
      return g;
    });
    scene.add(ringsGroup);

    const haloTexture = makeGlowTexture([
      [0, "rgba(143,123,245,0.4)"],
      [0.45, "rgba(79,214,200,0.2)"],
      [1, "rgba(5,7,10,0)"],
    ]);
    const haloMaterial = new THREE.SpriteMaterial({
      map: haloTexture,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      opacity: 0.45,
    });
    const haloSprite = new THREE.Sprite(haloMaterial);
    haloSprite.renderOrder = 0;
    haloSprite.scale.setScalar(orbRadius * 4.4);
    scene.add(haloSprite);

    // Faint, extra-wide outer atmosphere layer for depth behind the halo.
    const atmosphereTexture = makeGlowTexture([
      [0, "rgba(111,216,230,0.16)"],
      [0.5, "rgba(79,214,200,0.06)"],
      [1, "rgba(5,7,10,0)"],
    ]);
    const atmosphereMaterial = new THREE.SpriteMaterial({
      map: atmosphereTexture,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      opacity: 0.28,
    });
    const atmosphereSprite = new THREE.Sprite(atmosphereMaterial);
    atmosphereSprite.renderOrder = 0;
    atmosphereSprite.scale.setScalar(orbRadius * 7.2);
    scene.add(atmosphereSprite);

    // Small bright "power core" glow layered behind the particle sphere.
    const coreTexture = makeGlowTexture([
      [0, "rgba(255,255,255,0.85)"],
      [0.4, "rgba(143,214,240,0.4)"],
      [1, "rgba(5,7,10,0)"],
    ]);
    const coreMaterial = new THREE.SpriteMaterial({
      map: coreTexture,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      opacity: 0.3,
    });
    const coreSprite = new THREE.Sprite(coreMaterial);
    coreSprite.renderOrder = 1;
    coreSprite.scale.setScalar(orbRadius * 1.5);
    scene.add(coreSprite);

    function resize() {
      const w = container!.clientWidth;
      const h = container!.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    const baseCameraZ = camera.position.z;

    function renderStatic() {
      const t = orbTargetsForPhase(phaseRef.current);
      material.uniforms.uSpread.value = t.spread;
      material.uniforms.uBrightness.value = t.brightness;
      material.uniforms.uSizeScale.value = t.sizeScale;
      ringMaterial.opacity = t.ringOpacity;
      equatorMaterial.opacity = t.equatorOpacity;
      haloMaterial.opacity = t.haloOpacity;
      coreMaterial.opacity = t.coreOpacity;
      atmosphereMaterial.opacity = t.atmosphereOpacity;
      orbGroup.scale.setScalar(orbRadius * t.spread);
      renderer.render(scene, camera);
    }

    let rafId = 0;
    if (reducedMotion) {
      renderStatic();
    } else {
      let currentSpeed = 0.0025;
      let lastTime = performance.now();
      const lerp = (a: number, b: number, f: number) => a + (b - a) * f;

      const animate = (time: number) => {
        const dt = Math.min(time - lastTime, 100);
        lastTime = time;
        const t = orbTargetsForPhase(phaseRef.current);
        // Frame-rate independent easing: converges toward the target smoothly
        // regardless of the interval between frames.
        const ease = 1 - Math.pow(0.001, dt / 1000);

        material.uniforms.uSpread.value = lerp(material.uniforms.uSpread.value, t.spread, ease);
        material.uniforms.uBrightness.value = lerp(material.uniforms.uBrightness.value, t.brightness, ease);
        material.uniforms.uSizeScale.value = lerp(material.uniforms.uSizeScale.value, t.sizeScale, ease);
        material.uniforms.uTime.value = time / 1000;
        currentSpeed = lerp(currentSpeed, t.speed, ease);
        ringMaterial.opacity = lerp(ringMaterial.opacity, t.ringOpacity, ease);
        equatorMaterial.opacity = lerp(equatorMaterial.opacity, t.equatorOpacity, ease);
        atmosphereMaterial.opacity = lerp(atmosphereMaterial.opacity, t.atmosphereOpacity, ease);
        const breathe = Math.sin(time / 900) * 0.05;
        haloMaterial.opacity = lerp(haloMaterial.opacity, t.haloOpacity, ease) + breathe;
        coreMaterial.opacity = lerp(coreMaterial.opacity, t.coreOpacity, ease) + breathe * 0.6;

        // Slow constant "breathing" scale on top of the phase-driven spread
        // keeps the orb feeling alive even at rest, not just reactive.
        const idleBreath = 1 + Math.sin(time / 2600) * 0.015;
        orbGroup.scale.setScalar(orbRadius * material.uniforms.uSpread.value * idleBreath);
        orbGroup.rotation.y += currentSpeed * (dt / 16.67);
        orbGroup.rotation.x = Math.sin(time / 4000) * 0.08;

        ringsGroup.rotation.y -= currentSpeed * 0.55 * (dt / 16.67);
        ringsGroup.scale.setScalar(orbRadius * material.uniforms.uSpread.value * idleBreath);

        const coreScale = orbRadius * 1.5 * (1 + breathe * 1.5);
        coreSprite.scale.setScalar(coreScale);
        atmosphereSprite.scale.setScalar(orbRadius * 7.2 * idleBreath);

        // Subtle camera parallax drift for a cinematic, "living" feel.
        camera.position.x = Math.sin(time / 5200) * 0.12;
        camera.position.y = Math.cos(time / 6100) * 0.06;
        camera.position.z = baseCameraZ;
        camera.lookAt(0, 0, 0);

        renderer.render(scene, camera);
        rafId = requestAnimationFrame(animate);
      };
      rafId = requestAnimationFrame(animate);
    }

    stateRef.current = { renderer, material, resizeObserver, rafId, reducedMotion, renderStatic };

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      geometry.dispose();
      material.dispose();
      for (const ringGeometry of ringGeometries) ringGeometry.dispose();
      ringMaterial.dispose();
      equatorMaterial.dispose();
      haloTexture.dispose();
      haloMaterial.dispose();
      coreTexture.dispose();
      coreMaterial.dispose();
      atmosphereTexture.dispose();
      atmosphereMaterial.dispose();
      renderer.dispose();
      stateRef.current = null;
    };
  }, []);

  return (
    <div ref={mountRef} className="orb-canvas-wrap">
      <canvas ref={canvasRef} />
    </div>
  );
}

function SystemOrb({ phase, tool }: { phase: Phase; tool: string | null }) {
  const active = phase === "thinking" || phase === "tool";
  const toolActive = phase === "tool";
  const activeStation = toolActive && tool ? TOOL_STATION[tool] ?? null : null;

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
          <ThreeOrb phase={phase} />
          <div className={`status-label-html${active ? " active" : ""}`}>
            {active ? "THINKING" : "SYSTEM ACTIVE"}
          </div>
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

// --- Low-poly 3D office scene -------------------------------------------
//
// A small, stylized isometric office rendered with plain Three.js primitives
// (capsules, boxes, spheres — no external models). Four desks/"stations"
// match the STATION_META above; a single teal "assistant" character walks
// from a home position to whichever station's tool is currently running,
// mirroring the phase/tool state exactly like the orb does.

const STATION_X: Record<StationKey, number> = {
  ledger: -3.3,
  balance: -1.1,
  payments: 1.1,
  reports: 3.3,
};

const STATION_DESK_Z = -1.05;
const STATION_VISIT_Z = 0.55;
const ASSISTANT_HOME = { x: 0, z: 2.15 };

function makeGridTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#161a24";
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = "rgba(255,255,255,0.05)";
  ctx.lineWidth = 1;
  const step = size / 14;
  for (let i = 0; i <= 14; i++) {
    ctx.beginPath();
    ctx.moveTo(i * step, 0);
    ctx.lineTo(i * step, size);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i * step);
    ctx.lineTo(size, i * step);
    ctx.stroke();
  }
  const texture = new THREE.CanvasTexture(c);
  texture.needsUpdate = true;
  return texture;
}

type PersonRig = {
  root: THREE.Group;
  legL: THREE.Group;
  legR: THREE.Group;
  armL: THREE.Group;
  armR: THREE.Group;
  head: THREE.Mesh;
};

function buildPersonRig(bodyColor: number, opts?: { seated?: boolean }): PersonRig {
  const root = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: bodyColor, roughness: 0.55, metalness: 0.08 });
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xe3ac7c, roughness: 0.5 });

  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.3, 4, 8), bodyMat);
  torso.position.y = 0.62;
  root.add(torso);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.15, 16, 12), skinMat);
  head.position.y = 1.0;
  root.add(head);

  const legGeo = new THREE.CapsuleGeometry(0.065, 0.3, 4, 6);
  const legL = new THREE.Group();
  legL.position.set(-0.09, 0.42, 0);
  const legMeshL = new THREE.Mesh(legGeo, bodyMat);
  legMeshL.position.y = -0.17;
  legL.add(legMeshL);

  const legR = new THREE.Group();
  legR.position.set(0.09, 0.42, 0);
  const legMeshR = new THREE.Mesh(legGeo, bodyMat);
  legMeshR.position.y = -0.17;
  legR.add(legMeshR);

  const armGeo = new THREE.CapsuleGeometry(0.05, 0.26, 4, 6);
  const armL = new THREE.Group();
  armL.position.set(-0.22, 0.76, 0);
  const armMeshL = new THREE.Mesh(armGeo, bodyMat);
  armMeshL.position.y = -0.15;
  armL.add(armMeshL);

  const armR = new THREE.Group();
  armR.position.set(0.22, 0.76, 0);
  const armMeshR = new THREE.Mesh(armGeo, bodyMat);
  armMeshR.position.y = -0.15;
  armR.add(armMeshR);

  if (!opts?.seated) {
    root.add(legL, legR);
  }
  root.add(armL, armR);

  return { root, legL, legR, armL, armR, head };
}

type Station = {
  key: StationKey;
  group: THREE.Group;
  padMat: THREE.MeshBasicMaterial;
  screenMat: THREE.MeshStandardMaterial;
  worker: PersonRig;
  phaseOffset: number;
};

function buildStation(key: StationKey, radialTex: THREE.Texture, index: number): Station {
  const meta = STATION_META[key];
  const group = new THREE.Group();
  group.position.set(STATION_X[key], 0, STATION_DESK_Z);

  const padMat = new THREE.MeshBasicMaterial({
    map: radialTex,
    color: meta.color,
    transparent: true,
    opacity: 0.14,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const pad = new THREE.Mesh(new THREE.PlaneGeometry(2.3, 2.3), padMat);
  pad.rotation.x = -Math.PI / 2;
  pad.position.y = 0.012;
  group.add(pad);

  const deskMat = new THREE.MeshStandardMaterial({ color: 0x2b3242, roughness: 0.75 });
  const legMat = new THREE.MeshStandardMaterial({ color: 0x1b202a, roughness: 0.85 });

  const desk = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.07, 0.6), deskMat);
  desk.position.y = 0.55;
  group.add(desk);

  const legGeo = new THREE.BoxGeometry(0.06, 0.5, 0.06);
  for (const [lx, lz] of [
    [-0.58, -0.22],
    [0.58, -0.22],
    [-0.58, 0.22],
    [0.58, 0.22],
  ] as const) {
    const leg = new THREE.Mesh(legGeo, legMat);
    leg.position.set(lx, 0.28, lz);
    group.add(leg);
  }

  const frame = new THREE.Mesh(
    new THREE.BoxGeometry(0.56, 0.38, 0.045),
    new THREE.MeshStandardMaterial({ color: 0x12151d, roughness: 0.6 })
  );
  frame.position.set(0, 0.85, -0.23);
  group.add(frame);

  const screenMat = new THREE.MeshStandardMaterial({
    color: meta.color,
    emissive: new THREE.Color(meta.color),
    emissiveIntensity: 0.35,
    roughness: 0.3,
  });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.28), screenMat);
  screen.position.set(0, 0.85, -0.206);
  group.add(screen);

  const chairBack = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.06),
    new THREE.MeshStandardMaterial({ color: 0x333c4d, roughness: 0.75 })
  );
  chairBack.position.set(0, 0.5, 0.34);
  group.add(chairBack);

  const worker = buildPersonRig(meta.color, { seated: true });
  worker.root.position.set(0, 0, 0.1);
  worker.root.rotation.y = Math.PI;
  group.add(worker.root);

  return { key, group, padMat, screenMat, worker, phaseOffset: index * 1.7 };
}

function officeTargetForPhase(phase: Phase, tool: string | null) {
  const station = phase === "tool" && tool ? TOOL_STATION[tool] ?? null : null;
  if (station) return { x: STATION_X[station], z: STATION_VISIT_Z, station };
  return { x: ASSISTANT_HOME.x, z: ASSISTANT_HOME.z, station: null as StationKey | null };
}

type OfficeSceneState = {
  renderer: THREE.WebGLRenderer;
  resizeObserver: ResizeObserver;
  rafId: number;
  reducedMotion: boolean;
  renderStatic: () => void;
};

function OfficeScene3D({ phase, tool }: { phase: Phase; tool: string | null }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef(phase);
  const toolRef = useRef(tool);
  const stateRef = useRef<OfficeSceneState | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
    toolRef.current = tool;
    if (stateRef.current?.reducedMotion) stateRef.current.renderStatic();
  }, [phase, tool]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = mountRef.current;
    if (!canvas || !container) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const scene = new THREE.Scene();

    const frustumSize = 7.5;
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    const baseCameraX = 6.4;
    camera.position.set(baseCameraX, 5.3, 6.4);
    camera.lookAt(0, 0.45, 0);

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);

    scene.add(new THREE.AmbientLight(0xffffff, 0.62));
    const keyLight = new THREE.DirectionalLight(0xffffff, 0.55);
    keyLight.position.set(5, 8, 4);
    scene.add(keyLight);
    const rimLight = new THREE.DirectionalLight(0x8f9dff, 0.28);
    rimLight.position.set(-4, 3, -6);
    scene.add(rimLight);

    const floorTexture = makeGridTexture();
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(13, 7),
      new THREE.MeshStandardMaterial({ color: 0x161a24, roughness: 0.95, map: floorTexture })
    );
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);

    const radialTex = makeGlowTexture([
      [0, "rgba(255,255,255,0.9)"],
      [0.5, "rgba(255,255,255,0.35)"],
      [1, "rgba(255,255,255,0)"],
    ]);

    const stations = STATION_ORDER.map((key, i) => buildStation(key, radialTex, i));
    for (const s of stations) scene.add(s.group);

    const assistant = buildPersonRig(0x4fd6c8);
    assistant.root.position.set(ASSISTANT_HOME.x, 0, ASSISTANT_HOME.z);
    scene.add(assistant.root);

    const spotMat = new THREE.MeshBasicMaterial({
      map: radialTex,
      color: 0x4fd6c8,
      transparent: true,
      opacity: 0.28,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const spot = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 1.1), spotMat);
    spot.rotation.x = -Math.PI / 2;
    spot.position.set(ASSISTANT_HOME.x, 0.015, ASSISTANT_HOME.z);
    scene.add(spot);

    function resize() {
      const w = container!.clientWidth;
      const h = container!.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(w, h, false);
      const aspect = w / h;
      camera.left = (-frustumSize * aspect) / 2;
      camera.right = (frustumSize * aspect) / 2;
      camera.top = frustumSize / 2;
      camera.bottom = -frustumSize / 2;
      camera.updateProjectionMatrix();
    }
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    const charPos = { x: ASSISTANT_HOME.x, z: ASSISTANT_HOME.z };
    let facing = Math.PI;
    let walkClock = 0;

    function renderStatic() {
      const target = officeTargetForPhase(phaseRef.current, toolRef.current);
      charPos.x = target.x;
      charPos.z = target.z;
      assistant.root.position.set(charPos.x, 0, charPos.z);
      spot.position.set(charPos.x, 0.015, charPos.z);
      for (const s of stations) {
        const isActive = target.station === s.key;
        s.screenMat.emissiveIntensity = isActive ? 1.1 : 0.35;
        s.padMat.opacity = isActive ? 0.4 : 0.14;
      }
      renderer.render(scene, camera);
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
        const dtSec = dt / 1000;

        const target = officeTargetForPhase(phaseRef.current, toolRef.current);
        const dx = target.x - charPos.x;
        const dz = target.z - charPos.z;
        const dist = Math.hypot(dx, dz);
        const walking = dist > 0.04;

        if (walking) {
          const step = Math.min(dist, 3.4 * dtSec);
          charPos.x += (dx / dist) * step;
          charPos.z += (dz / dist) * step;
          const targetFacing = Math.atan2(dx, dz);
          let deltaAngle = targetFacing - facing;
          deltaAngle = Math.atan2(Math.sin(deltaAngle), Math.cos(deltaAngle));
          facing += deltaAngle * Math.min(1, dtSec * 8);
          walkClock += dtSec * 9;
        } else {
          walkClock += dtSec * 6;
        }

        assistant.root.position.set(charPos.x, assistant.root.position.y, charPos.z);
        assistant.root.rotation.y = facing;

        if (walking) {
          const swing = Math.sin(walkClock) * 0.55;
          assistant.legL.rotation.x = swing;
          assistant.legR.rotation.x = -swing;
          assistant.armL.rotation.x = -swing * 0.8;
          assistant.armR.rotation.x = swing * 0.8;
          assistant.root.position.y = Math.abs(Math.sin(walkClock)) * 0.05;
        } else if (target.station) {
          const type = Math.sin(walkClock * 2.4) * 0.16;
          assistant.armL.rotation.x = lerp(assistant.armL.rotation.x, type, 0.25);
          assistant.armR.rotation.x = lerp(assistant.armR.rotation.x, -type, 0.25);
          assistant.legL.rotation.x = lerp(assistant.legL.rotation.x, 0, 0.2);
          assistant.legR.rotation.x = lerp(assistant.legR.rotation.x, 0, 0.2);
          assistant.root.position.y = lerp(assistant.root.position.y, 0, 0.2);
        } else {
          const breathe = Math.sin(walkClock * 0.6) * 0.02;
          assistant.head.position.y = 1.0 + breathe;
          assistant.legL.rotation.x = lerp(assistant.legL.rotation.x, 0, 0.2);
          assistant.legR.rotation.x = lerp(assistant.legR.rotation.x, 0, 0.2);
          assistant.armL.rotation.x = lerp(assistant.armL.rotation.x, 0, 0.2);
          assistant.armR.rotation.x = lerp(assistant.armR.rotation.x, 0, 0.2);
          assistant.root.position.y = lerp(assistant.root.position.y, 0, 0.2);
        }

        spot.position.set(charPos.x, 0.015, charPos.z);
        spotMat.opacity = 0.26 + Math.sin(time / 600) * 0.06;

        for (const s of stations) {
          const isActive = target.station === s.key;
          s.screenMat.emissiveIntensity = lerp(s.screenMat.emissiveIntensity, isActive ? 1.2 : 0.35, 0.08);
          const targetOpacity = isActive ? 0.4 + Math.sin(time / 400) * 0.08 : 0.14;
          s.padMat.opacity = lerp(s.padMat.opacity, targetOpacity, 0.08);
          s.worker.root.position.y = Math.sin(time / 900 + s.phaseOffset) * 0.012;
        }

        camera.position.x = baseCameraX + Math.sin(time / 7000) * 0.25;
        camera.lookAt(0, 0.45, 0);

        renderer.render(scene, camera);
        rafId = requestAnimationFrame(animate);
      };
      rafId = requestAnimationFrame(animate);
    }

    stateRef.current = { renderer, resizeObserver, rafId, reducedMotion, renderStatic };

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      floorTexture.dispose();
      radialTex.dispose();
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
      renderer.dispose();
      stateRef.current = null;
    };
  }, []);

  return (
    <div className="office3d-panel">
      <div ref={mountRef} className="office3d-wrap">
        <canvas ref={canvasRef} />
      </div>
      <div className="office3d-legend">
        {STATION_ORDER.map((key) => {
          const meta = STATION_META[key];
          const isActive = phase === "tool" && tool ? TOOL_STATION[tool] === key : false;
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

  return (
    <main className="container">
      <h1>LedgerFlow Assistant</h1>
      <p className="subtitle">Apne workers ke ledger se related sawal poochein.</p>

      <div className="hero-panel">
        <div className="panel-header">
          <span className="panel-title">AI Assistant — Live Activity</span>
          <span className={`panel-status status-${phase}`}>
            <span className="status-dot" />
            {PANEL_STATUS[phase].label}
          </span>
        </div>
        <SystemOrb phase={phase} tool={activeTool} />
        <OfficeScene3D phase={phase} tool={activeTool} />
      </div>

      <div className="layout">
        <div className="panel-col">
          <SystemPanel phase={phase} tool={activeTool} />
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
            <button onClick={ask} disabled={loading || !question.trim()}>
              {loading ? "Asking..." : "Ask"}
            </button>
          </div>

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
