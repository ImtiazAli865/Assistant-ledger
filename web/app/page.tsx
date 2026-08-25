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

const TOOLS: Array<{
  key: ToolKey;
  title: string;
  description: string;
  activeLabel: string;
  color: string;
  Icon: () => React.JSX.Element;
}> = [
  { key: "list_workers", title: "Workers", description: "Directory & roster", activeLabel: "Pulling worker list…", color: "#5cc8f2", Icon: IconUsers },
  { key: "get_balance", title: "Balances", description: "Outstanding & paid", activeLabel: "Checking balances…", color: "#4fd67a", Icon: IconScale },
  { key: "total_payment", title: "Payments", description: "Totals & history", activeLabel: "Totaling payments…", color: "#f2c14f", Icon: IconReceipt },
  { key: "profit_report", title: "Reports", description: "Profit summary", activeLabel: "Building profit report…", color: "#b98cf2", Icon: IconChart },
  { key: "add_payment", title: "Ledger Entry", description: "Record new payment", activeLabel: "Recording payment…", color: "#f2795c", Icon: IconPlusCircle },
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

type OrbNode = { key: string; label: string; color: string; y: number };

const ORB_NODES: OrbNode[] = [
  { key: "ledger", label: "Ledger", color: "#5cc8f2", y: 20 },
  { key: "tools", label: "Tools", color: "#f2a35c", y: 60 },
  { key: "memory", label: "Memory", color: "#6ee7a0", y: 100 },
  { key: "settings", label: "Settings", color: "#eef1f7", y: 140 },
];

const ORB_LINES_VIEWBOX_W = 210;
const ORB_LINES_VIEWBOX_H = 160;
const ORB_CONVERGE_Y = ORB_LINES_VIEWBOX_H / 2;

function orbCurveD(nodeY: number) {
  return `M 34,${nodeY} C 120,${nodeY} 170,${ORB_CONVERGE_Y} ${ORB_LINES_VIEWBOX_W},${ORB_CONVERGE_Y}`;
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
    spread: active ? 1.32 : 1.0,
    brightness: active ? 1.0 : 0.45,
    sizeScale: active ? 1.25 : 1.0,
    speed: active ? 0.02 : 0.0025,
    ringOpacity: active ? 0.32 : 0.12,
    haloOpacity: active ? 0.9 : 0.45,
    coreOpacity: active ? 0.85 : 0.3,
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
    const ringGeometries = ORB_RING_LATITUDES.map((lat) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(ringPositions(lat), 3));
      return g;
    });
    const ringsGroup = new THREE.Group();
    ringsGroup.renderOrder = 1;
    ringsGroup.scale.setScalar(orbRadius);
    ringsGroup.rotation.x = THREE.MathUtils.degToRad(24);
    ringsGroup.rotation.z = THREE.MathUtils.degToRad(8);
    for (const ringGeometry of ringGeometries) {
      ringsGroup.add(new THREE.Line(ringGeometry, ringMaterial));
    }
    scene.add(ringsGroup);

    const haloTexture = makeGlowTexture([
      [0, "rgba(143,123,245,0.35)"],
      [0.45, "rgba(79,214,200,0.18)"],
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

    function renderStatic() {
      const t = orbTargetsForPhase(phaseRef.current);
      material.uniforms.uSpread.value = t.spread;
      material.uniforms.uBrightness.value = t.brightness;
      material.uniforms.uSizeScale.value = t.sizeScale;
      ringMaterial.opacity = t.ringOpacity;
      haloMaterial.opacity = t.haloOpacity;
      coreMaterial.opacity = t.coreOpacity;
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
        const breathe = Math.sin(time / 900) * 0.05;
        haloMaterial.opacity = lerp(haloMaterial.opacity, t.haloOpacity, ease) + breathe;
        coreMaterial.opacity = lerp(coreMaterial.opacity, t.coreOpacity, ease) + breathe * 0.6;

        orbGroup.scale.setScalar(orbRadius * material.uniforms.uSpread.value);
        orbGroup.rotation.y += currentSpeed * (dt / 16.67);
        orbGroup.rotation.x = Math.sin(time / 4000) * 0.08;

        ringsGroup.rotation.y -= currentSpeed * 0.55 * (dt / 16.67);
        ringsGroup.scale.setScalar(orbRadius * material.uniforms.uSpread.value);

        const coreScale = orbRadius * 1.5 * (1 + breathe * 1.5);
        coreSprite.scale.setScalar(coreScale);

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
      haloTexture.dispose();
      haloMaterial.dispose();
      coreTexture.dispose();
      coreMaterial.dispose();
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

function SystemOrb({ phase }: { phase: Phase }) {
  const active = phase === "thinking" || phase === "tool";
  const toolActive = phase === "tool";
  const toolsNode = ORB_NODES[1];

  return (
    <div className="system-orb">
      <div className="orb-row">
        <svg
          className="orb-lines"
          viewBox={`0 0 ${ORB_LINES_VIEWBOX_W} ${ORB_LINES_VIEWBOX_H}`}
          preserveAspectRatio="xMidYMid meet"
        >
          {ORB_NODES.map((node, i) => (
            <g key={node.key}>
              <path
                className={`node-curve${toolActive && i === 1 ? " active" : ""}`}
                d={orbCurveD(node.y)}
                stroke={node.color}
              />
              <circle className="node-dot" cx={34} cy={node.y} r={4} fill={node.color} />
              <text className="node-label" x={26} y={node.y + 3} textAnchor="end">
                {node.label}
              </text>
            </g>
          ))}

          <circle
            className={`tool-pulse${toolActive ? " visible" : ""}`}
            r={3}
            fill={toolsNode.color}
            style={{ offsetPath: `path('${orbCurveD(toolsNode.y)}')` }}
          />
        </svg>

        <div className="orb-canvas-col">
          <ThreeOrb phase={phase} />
          <div className={`status-label-html${active ? " active" : ""}`}>
            {active ? "THINKING" : "SYSTEM ACTIVE"}
          </div>
        </div>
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

      <div className="layout">
        <div className="panel-col">
          <SystemPanel phase={phase} tool={activeTool} />
        </div>

        <div className="chat-col">
          <SystemOrb phase={phase} />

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
