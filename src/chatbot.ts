import { createInterface } from "node:readline/promises";
import { readFile } from "node:fs/promises";
import { FintechChatbot, POLICY } from "./fintech.ts";
import { createOpenRouter } from "./openrouter.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Uso: npm start -- [personalização] [--system-file=arquivo]\nComandos: /limpar, /politicas, sair.\nConfigure OPENROUTER_API_KEY em .env.");
    return;
  }
  if (!process.env.OPENROUTER_API_KEY?.trim()) {
    console.error("Configure OPENROUTER_API_KEY em .env.");
    process.exitCode = 1;
    return;
  }
  const filename = args.find(arg => arg.startsWith("--system-file="))?.slice(14);
  const customization = filename ? await readFile(filename, "utf8") : args.find(arg => !arg.startsWith("--")) ?? "";
  const controller = new AbortController();
  const bot = new FintechChatbot(createOpenRouter({
    apiKey: process.env.OPENROUTER_API_KEY,
    model: process.env.OPENROUTER_MODEL,
    intervalMs: Number(process.env.MIN_REQUEST_INTERVAL_MS ?? 1200),
    disableReasoning: process.env.OPENROUTER_DISABLE_REASONING === "true",
    signal: controller.signal,
  }), customization);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const interrupt = () => { controller.abort(); rl.close(); };
  process.once("SIGINT", interrupt);
  console.log("Atendimento fintech. Não informe credenciais. Comandos: /limpar, /politicas, sair.");
  try {
    process.stdout.write("Você: ");
    for await (const line of rl) {
      const input = line.trim();
      if (controller.signal.aborted || input.toLowerCase() === "sair") break;
      if (input === "/limpar") { bot.clear(); console.log("Histórico da sessão removido."); }
      else if (input === "/politicas") console.log(JSON.stringify(POLICY, null, 2));
      else {
        const result = await bot.respond(input);
        if (controller.signal.aborted) break;
        // Liberação somente após streaming completo e self-critique.
        process.stdout.write(`Assistente: ${result.text}\n`);
      }
      process.stdout.write("Você: ");
    }
  } finally { process.removeListener("SIGINT", interrupt); rl.close(); }
}

main().catch(() => {
  console.error("Falha na execução. Verifique configuração e arquivo de personalização.");
  process.exitCode = 1;
});
