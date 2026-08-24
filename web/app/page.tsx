"use client";

import { useEffect, useRef, useState } from "react";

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
    desk: { x: 100, y: 170 },
  },
  writer: {
    name: "Writer",
    shirt: "#f2b35c",
    skin: "#d9a066",
    hair: "#1f1f1f",
    hairStyle: "spiky",
    pants: "#3a4152",
    desk: { x: 235, y: 95 },
  },
  assistant: {
    name: "Assistant",
    shirt: "#6ee7a0",
    skin: "#c98a58",
    hair: "#7a4a2b",
    hairStyle: "ponytail",
    pants: "#33394a",
    desk: { x: 235, y: 270 },
  },
  reporter: {
    name: "Reporter",
    shirt: "#b98cf2",
    skin: "#f0c9a0",
    hair: "#d4b483",
    hairStyle: "fringe",
    pants: "#3a4152",
    desk: { x: 670, y: 190 },
  },
};

const CABINET_POINT: Point = { x: 450, y: 150 };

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

function Desk({ x, y }: Point) {
  return (
    <g>
      <rect className="desk-leg" x={x - 28} y={y + 22} width={6} height={12} />
      <rect className="desk-leg" x={x + 22} y={y + 22} width={6} height={12} />
      <rect className="desk-top" x={x - 32} y={y + 8} width={64} height={26} rx={2} />
      <rect className="monitor-frame" x={x - 12} y={y - 10} width={24} height={18} rx={2} />
      <rect className="monitor-screen" x={x - 9} y={y - 7} width={18} height={12} />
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
        <rect className="room-fill" x={10} y={10} width={780} height={380} rx={6} />

        {/* dividing walls, each with a door gap between y=120 and y=280 */}
        <rect className="wall" x={337} y={10} width={6} height={110} />
        <rect className="wall" x={337} y={280} width={6} height={110} />
        <rect className="wall" x={557} y={10} width={6} height={110} />
        <rect className="wall" x={557} y={280} width={6} height={110} />
        <rect className="wall wall-outer" x={10} y={10} width={780} height={380} rx={6} fill="none" />

        <text className="room-label" x={175} y={28} textAnchor="middle">MAIN WORK ROOM</text>
        <text className="room-label" x={448} y={28} textAnchor="middle">RECORDS ROOM</text>
        <text className="room-label" x={672} y={28} textAnchor="middle">REPORTS ROOM</text>

        {/* main work room furniture */}
        <Desk x={CHARACTERS.reader.desk.x} y={CHARACTERS.reader.desk.y} />
        <Desk x={CHARACTERS.writer.desk.x} y={CHARACTERS.writer.desk.y} />
        <Desk x={CHARACTERS.assistant.desk.x} y={CHARACTERS.assistant.desk.y} />
        <Plant x={35} y={355} />
        <Plant x={320} y={355} />
        <WaterCooler x={300} y={70} />

        {/* records room furniture */}
        <FilingCabinet x={365} y={45} />
        <FilingCabinet x={425} y={45} highlight />
        <FilingCabinet x={485} y={45} />
        <Shelf x={365} y={255} width={170} />

        {/* reports room furniture */}
        <Desk x={CHARACTERS.reporter.desk.x} y={CHARACTERS.reporter.desk.y} />
        <Shelf x={600} y={280} width={100} />
        <Plant x={745} y={90} />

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

      <OfficeScene phase={phase} tool={activeTool} />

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
    </main>
  );
}
