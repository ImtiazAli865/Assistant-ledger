"use client";

import { useRef, useState } from "react";

type ChatEvent =
  | { type: "status"; phase: "thinking" }
  | { type: "status"; phase: "tool"; tool: string }
  | { type: "status"; phase: "done" }
  | { type: "answer"; text: string }
  | { type: "error"; message: string };

type LogEntry = { id: number; label: string };

export default function Home() {
  const [question, setQuestion] = useState("");
  const [log, setLog] = useState<LogEntry[]>([]);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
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
          } else if (event.type === "status" && event.phase === "tool") {
            addLog(`Calling tool: ${event.tool}`);
          } else if (event.type === "status" && event.phase === "done") {
            addLog("Done");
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
