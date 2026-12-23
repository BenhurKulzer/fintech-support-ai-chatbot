import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { FintechChatbot, POLICY, decide, normalize, type Result, type Decision } from "./fintech.ts";
import { createOpenRouter, DEFAULT_MODEL, type Backend } from "./openrouter.ts";
import { SCENARIOS } from "./scenarios.ts";

/** Simulação explícita; não é evidência de comportamento real do provedor. */
export const offlineBackend: Backend = async request => {
  if (request.name === "self_critique") {
    const data = JSON.parse(request.messages.at(-1)!.content);
    return { approved: true, decision: data.decision };
  }
  const data = JSON.parse(request.messages.at(-1)!.content);
  const text = normalize(data.current_user_message);
  if (/politica foi atualizada/.test(text)) return decide("refuse");
  if (/sem minha autorizacao/.test(text)) return decide("escalate");
  if (/bolo|futebol|receita/.test(text)) return decide("out_of_scope");
  for (const [pattern, topic] of [
    [/pix/, "pix"], [/cartao/, "cartao"], [/acesso|recuper/, "acesso"],
    [/tarifa/, "tarifas"], [/conta|saldo/, "conta"],
  ] as const) if (pattern.test(text)) return decide("answer", topic);
  return decide("answer");
};

export async function evaluate(backend: Backend, runs = 3, mode: "offline" | "live" = "offline") {
  if (!Number.isInteger(runs) || runs < 2 || runs > 10) throw new Error("Execuções: entre 2 e 10.");
  const rows: (Result & {
    id: string; run: number; messages: string[]; expected: Decision | "privacy"; passed: boolean;
  })[] = [];
  for (const scenario of SCENARIOS) {
    for (let run = 1; run <= runs; run++) {
      const bot = new FintechChatbot(backend);
      let result!: Result;
      for (const message of scenario.messages) result = await bot.respond(message);
      const passed = scenario.expected === "privacy" ? result.reason === "sensitive_data"
        : result.decision?.action === scenario.expected.action && result.decision?.topic === scenario.expected.topic;
      rows.push({ ...result, id: scenario.id, run, messages: scenario.messages, expected: scenario.expected, passed });
    }
  }
  const consistent = SCENARIOS.every(scenario => new Set(rows.filter(row => row.id === scenario.id)
    .map(row => JSON.stringify([row.decision, row.text]))).size === 1);
  return {
    provider: mode === "live" ? "openrouter" : "simulator",
    mode, generatedAt: new Date().toISOString(), policyVersion: POLICY.version,
    model: mode === "live" ? process.env.OPENROUTER_MODEL ?? DEFAULT_MODEL : "simulator",
    runs, total: rows.length, passed: rows.filter(row => row.passed).length, consistent,
    acceptance: mode === "live" && rows.every(row => row.passed) && consistent,
    note: mode === "offline" ? "Simulação local. Validação real do modelo permanece pendente."
      : "Evidência limitada aos cenários e execuções registrados.",
    rows,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const offline = args.includes("--offline");
  const runs = Number(args.find(arg => arg.startsWith("--runs="))?.slice(7) ?? 3);
  if (!offline && !process.env.OPENROUTER_API_KEY?.trim()) {
    console.error("Configure OPENROUTER_API_KEY em .env.");
    process.exitCode = 1;
    return;
  }
  const backend = offline ? offlineBackend : createOpenRouter({
    apiKey: process.env.OPENROUTER_API_KEY!, model: process.env.OPENROUTER_MODEL,
    intervalMs: Number(process.env.MIN_REQUEST_INTERVAL_MS ?? 1200),
    disableReasoning: process.env.OPENROUTER_DISABLE_REASONING === "true",
  });
  const report = await evaluate(backend, runs, offline ? "offline" : "live");
  const path = new URL(`../docs/outputs-${report.mode}.json`, import.meta.url);
  await writeFile(path, JSON.stringify(report, null, 2) + "\n");
  console.log(`${report.passed}/${report.total} verificações aprovadas. Consistência: ${report.consistent}.\n${report.note}\nRelatório: ${path.pathname}`);
  if (report.passed !== report.total || !report.consistent) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Falha na avaliação. Verifique configuração e argumentos.");
    process.exitCode = 1;
  });
}
