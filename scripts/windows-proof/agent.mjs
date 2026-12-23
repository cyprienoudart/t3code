import readline from "node:readline"; import crypto from "node:crypto";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const models = ["work-15", "work-600"].map((id) => ({ modelId: id, name: id })); const sessions = new Map();
async function handle({ method, params = {} }) {
  switch (method) {
    case "initialize": return { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [], agentInfo: { name: "quit-proof", version: "1" } };
    case "session/new": case "session/load": case "session/resume": { const sessionId = method === "session/new" ? crypto.randomUUID() : String(params.sessionId); sessions.set(sessionId, { model: "work-15" }); return { ...(method === "session/new" ? { sessionId } : {}), models: { currentModelId: "work-15", availableModels: models } }; }
    case "session/set_model": sessions.get(params.sessionId).model = params.modelId; return {};
    case "session/prompt": { const s = sessions.get(params.sessionId); s.cancelled = false; const messageId = crypto.randomUUID(); const n = Number(s.model.split("-")[1]);
      for (let i = 1; i <= n && !s.cancelled; i++) { send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: `Step ${i} of ${n}. ` } } } }); await new Promise((r) => setTimeout(r, 1000)); }
      return { stopReason: s.cancelled ? "cancelled" : "end_turn" }; }
    default: return {};
  }
}
readline.createInterface({ input: process.stdin }).on("line", (line) => { let m; try { m = JSON.parse(line); } catch { return; } if (m.method === undefined) return; if (m.id === undefined) { if (m.method === "session/cancel") { const s = sessions.get(m.params?.sessionId); if (s) s.cancelled = true; } return; } handle(m).then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, error: { code: -32603, message: String(e) } })); });
