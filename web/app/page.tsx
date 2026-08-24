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
type CharacterId = "reader" | "writer" | "reporter" | "assistant";
type Point = { x: number; y: number };
type HairStyle = "cap" | "spiky" | "ponytail" | "fringe";

// Must match the .pixel-char { transition: transform ... } duration in globals.css.
const WALK_DURATION_MS = 900;

const CHARACTERS: Record<
  CharacterId,
  { name: string; shirt: string; skin: string; hair: string; hairStyle: HairStyle; pants: string; desk: Point }
> = {
  reader: {
    name: "Reader",
    shirt: "#5cc8f2",
    skin: "#e8b98c",
    hair: "#4a3222",
    hairStyle: "cap",
    pants: "#34394a",
    desk: { x: 75, y: 110 },
  },
  writer: {
    name: "Writer",
    shirt: "#f2b35c",
    skin: "#d9a066",
    hair: "#1f1f1f",
    hairStyle: "spiky",
    pants: "#3a4152",
    desk: { x: 175, y: 110 },
  },
  assistant: {
    name: "Assistant",
    shirt: "#6ee7a0",
    skin: "#c98a58",
    hair: "#7a4a2b",
    hairStyle: "ponytail",
    pants: "#33394a",
    desk: { x: 275, y: 110 },
  },
  reporter: {
    name: "Reporter",
    shirt: "#b98cf2",
    skin: "#f0c9a0",
    hair: "#d4b483",
    hairStyle: "fringe",
    pants: "#3a4152",
    desk: { x: 615, y: 110 },
  },
};

const CABINET_POINT: Point = { x: 450, y: 110 };

const TOOL_TO_CHARACTER: Record<string, CharacterId> = {
  list_workers: "reader",
  get_balance: "reader",
  total_payment: "reporter",
  profit_report: "reporter",
  add_payment: "writer",
};

const TOOL_LABELS: Record<string, string> = {
  list_workers: "Pulling worker list…",
  get_balance: "Checking balances…",
  total_payment: "Totaling payments…",
  profit_report: "Building profit report…",
  add_payment: "Recording payment…",
};

function characterForTool(tool: string | null): CharacterId {
  if (!tool) return "assistant";
  return TOOL_TO_CHARACTER[tool] ?? "assistant";
}

function labelForTool(tool: string | null): string {
  if (!tool) return "Working…";
  return TOOL_LABELS[tool] ?? `Running ${tool}…`;
}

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

function Couch({ x, y }: Point) {
  return (
    <g>
      <rect className="couch-arm" x={x - 6} y={y} width={10} height={34} rx={3} />
      <rect className="couch-arm" x={x + 60} y={y} width={10} height={34} rx={3} />
      <rect className="couch-back" x={x} y={y} width={64} height={16} rx={4} />
      <rect className="couch-seat" x={x} y={y + 14} width={64} height={20} rx={4} />
      <rect className="couch-cushion" x={x + 6} y={y + 16} width={24} height={16} rx={3} />
      <rect className="couch-cushion" x={x + 34} y={y + 16} width={24} height={16} rx={3} />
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

const ORB_PARTICLE_COUNT = 1000;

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

// Soft radial glow halo behind the sphere, also ported from that reference
// design's canvas radial-gradient recipe.
function makeHaloTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d")!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, size * 0.08, size / 2, size / 2, size * 0.5);
  grad.addColorStop(0, "rgba(79,214,200,0.55)");
  grad.addColorStop(0.5, "rgba(52,211,153,0.16)");
  grad.addColorStop(1, "rgba(5,7,10,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(c);
  texture.needsUpdate = true;
  return texture;
}

const ORB_VERTEX_SHADER = `
  attribute float aScale;
  uniform float uSpread;
  uniform float uSizeScale;
  varying float vDepth;
  void main() {
    vec3 pos = position * uSpread;
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    vDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
    gl_PointSize = (14.0 * aScale * uSizeScale) / -mvPosition.z;
  }
`;

const ORB_FRAGMENT_SHADER = `
  uniform vec3 uColor;
  uniform float uBrightness;
  uniform float uNear;
  uniform float uFar;
  varying float vDepth;
  void main() {
    vec2 c = gl_PointCoord - vec2(0.5);
    float d = length(c);
    if (d > 0.5) discard;
    float depthFade = 1.0 - smoothstep(uNear, uFar, vDepth);
    float alpha = (0.35 + 0.65 * depthFade) * uBrightness;
    gl_FragColor = vec4(uColor * (0.55 + 0.45 * depthFade), alpha);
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
    ringOpacity: active ? 0.3 : 0.12,
    haloOpacity: active ? 0.85 : 0.45,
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
    for (let i = 0; i < ORB_PARTICLE_COUNT; i++) scales[i] = 0.65 + (i % 5) * 0.09;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));

    const orbRadius = 1.15;
    const material = new THREE.ShaderMaterial({
      uniforms: {
        uSpread: { value: 1.0 },
        uBrightness: { value: 0.45 },
        uSizeScale: { value: 1.0 },
        uColor: { value: new THREE.Color(0x4fd6c8) },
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
    points.scale.setScalar(orbRadius);

    const ringMaterial = new THREE.LineBasicMaterial({
      color: 0x4fd6c8,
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
    for (const ringGeometry of ringGeometries) {
      ringsGroup.add(new THREE.Line(ringGeometry, ringMaterial));
    }

    const orbGroup = new THREE.Group();
    orbGroup.add(points);
    orbGroup.add(ringsGroup);
    scene.add(orbGroup);

    const haloTexture = makeHaloTexture();
    const haloMaterial = new THREE.SpriteMaterial({
      map: haloTexture,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      opacity: 0.45,
    });
    const haloSprite = new THREE.Sprite(haloMaterial);
    haloSprite.renderOrder = 0;
    haloSprite.scale.setScalar(orbRadius * 4.2);
    scene.add(haloSprite);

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
      ringsGroup.scale.setScalar(orbRadius * t.spread);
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
        currentSpeed = lerp(currentSpeed, t.speed, ease);
        ringMaterial.opacity = lerp(ringMaterial.opacity, t.ringOpacity, ease);
        haloMaterial.opacity = lerp(haloMaterial.opacity, t.haloOpacity, ease);
        ringsGroup.scale.setScalar(orbRadius * material.uniforms.uSpread.value);

        orbGroup.rotation.y += currentSpeed * (dt / 16.67);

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

function OfficeScene({ phase, tool }: { phase: Phase; tool: string | null }) {
  const atCabinet = phase === "tool";
  const activeChar = characterForTool(tool);
  const bubbleText = labelForTool(tool);
  const [moving, setMoving] = useState(false);
  const isFirstRender = useRef(true);

  // Driven by a timer rather than the transitionend event: if the target flips
  // again before the walk finishes (e.g. a fast tool call), transitionend may
  // never fire for the interrupted transition and would leave the character
  // stuck mid-stride. A timer restarted on every change always settles.
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    setMoving(true);
    const timer = setTimeout(() => setMoving(false), WALK_DURATION_MS);
    return () => clearTimeout(timer);
  }, [atCabinet]);

  const showBubble = moving || atCabinet;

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

        <Rug x={10} y={296} width={150} height={84} />

        {/* dividing walls, each with a door gap between y=75 and y=145 */}
        <rect className="wall" x={337} y={10} width={6} height={65} />
        <rect className="wall" x={337} y={145} width={6} height={245} />
        <rect className="wall" x={557} y={10} width={6} height={65} />
        <rect className="wall" x={557} y={145} width={6} height={245} />
        <rect className="wall-outer" x={10} y={10} width={780} height={380} rx={6} />

        <text className="room-label" x={175} y={24} textAnchor="middle">MAIN WORK ROOM</text>
        <text className="room-label" x={448} y={24} textAnchor="middle">RECORDS ROOM</text>
        <text className="room-label" x={672} y={24} textAnchor="middle">REPORTS ROOM</text>

        {/* main work room furniture */}
        <Poster x={30} y={40} />
        <Poster x={270} y={40} />
        <Desk x={CHARACTERS.reader.desk.x} y={CHARACTERS.reader.desk.y} screenColor="#4fd67a" />
        <Desk x={CHARACTERS.writer.desk.x} y={CHARACTERS.writer.desk.y} screenColor="#5cc8f2" />
        <Desk x={CHARACTERS.assistant.desk.x} y={CHARACTERS.assistant.desk.y} screenColor="#f2c14f" />
        <Desk x={75} y={235} screenColor="#7b869e" />
        <Chair x={75} y={235} />
        <Printer x={175} y={235} />
        <Shelf x={220} y={205} width={90} />
        <Couch x={14} y={300} />
        <WaterCooler x={300} y={320} />
        <Plant x={320} y={60} />
        <Plant x={320} y={370} />

        {/* records room furniture */}
        <FilingCabinet x={365} y={45} />
        <FilingCabinet x={425} y={45} highlight />
        <FilingCabinet x={485} y={45} />
        <Clock x={545} y={26} />
        <Shelf x={365} y={140} width={170} />
        <Shelf x={365} y={195} width={170} />
        <Shelf x={365} y={250} width={170} />
        <Plant x={545} y={350} />
        <Plant x={365} y={350} />

        {/* reports room furniture */}
        <Poster x={700} y={40} />
        <Desk x={CHARACTERS.reporter.desk.x} y={CHARACTERS.reporter.desk.y} screenColor="#b98cf2" />
        <Shelf x={640} y={230} width={130} />
        <Plant x={745} y={90} />
        <Plant x={770} y={340} />

        {/* chairs (drawn before characters so characters sit "in front" of them) */}
        {(Object.keys(CHARACTERS) as CharacterId[]).map((id) => (
          <Chair key={id} x={CHARACTERS[id].desk.x} y={CHARACTERS[id].desk.y} />
        ))}

        {/* name labels, fixed above each desk */}
        {(Object.keys(CHARACTERS) as CharacterId[]).map((id) => (
          <text
            key={id}
            className="name-label"
            x={CHARACTERS[id].desk.x}
            y={CHARACTERS[id].desk.y - 48}
            textAnchor="middle"
          >
            {CHARACTERS[id].name}
          </text>
        ))}

        {/* characters */}
        {(Object.keys(CHARACTERS) as CharacterId[]).map((id) => {
          const char = CHARACTERS[id];
          const isActive = id === activeChar && (moving || atCabinet);
          const pos = isActive ? (atCabinet ? CABINET_POINT : char.desk) : char.desk;
          const pose = !isActive ? "sitting" : moving ? "walking" : atCabinet ? "working" : "sitting";

          const direction = atCabinet ? CABINET_POINT.x - char.desk.x : char.desk.x - CABINET_POINT.x;
          const flip = (pose === "walking" || pose === "working") && direction < 0;

          return (
            <g key={id}>
              <g
                className={`pixel-char ${pose}`}
                style={{ transform: `translate(${pos.x}px, ${pos.y}px)` }}
              >
                <g className="facing" style={{ transform: flip ? "scaleX(-1)" : "scaleX(1)" }}>
                  <g className="rig">
                    <PersonRig
                      shirt={char.shirt}
                      skin={char.skin}
                      hair={char.hair}
                      hairStyle={char.hairStyle}
                      pants={char.pants}
                    />
                  </g>
                </g>
              </g>

              {isActive && showBubble && (
                <g className="speech-bubble" transform={`translate(${pos.x}, ${pos.y - 50})`}>
                  <rect x={-62} y={-24} width={124} height={22} rx={6} />
                  <polygon points="-6,-2 6,-2 0,6" />
                  <text x={0} y={-9} textAnchor="middle">
                    {bubbleText}
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </svg>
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
        <div className="office-col">
          <OfficeScene phase={phase} tool={activeTool} />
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
