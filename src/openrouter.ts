import { setTimeout as sleep } from "node:timers/promises";

export type Message = { role: "system" | "developer" | "user"; content: string };
export type Request = { messages: Message[]; schema: Record<string, unknown>; name: string };
export type Backend = (request: Request) => Promise<unknown>;
export const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
export const DEFAULT_MODEL = "openai/gpt-4o-mini";

export class APIError extends Error {
  status: number;
  retryAfter: string | null;
  constructor(status: number, retryAfter: string | null = null) {
    super(`Serviço indisponível (HTTP ${status}).`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class RateLimiter {
  private nextAt = 0;
  private queue = Promise.resolve();
  private interval: number;
  constructor(interval = 1200) {
    if (!Number.isFinite(interval) || interval < 0) throw new Error("Intervalo inválido.");
    this.interval = interval;
  }
  async wait(signal?: AbortSignal): Promise<void> {
    const turn = this.queue.then(async () => {
      await sleep(Math.max(0, this.nextAt - Date.now()), undefined, { signal });
      this.nextAt = Date.now() + this.interval;
    });
    this.queue = turn.catch(() => {});
    await turn;
  }
}

export async function withRetry<T>(task: () => Promise<T>, options: {
  wait?: (ms: number) => Promise<unknown>; random?: () => number; signal?: AbortSignal;
} = {}): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    options.signal?.throwIfAborted();
    try { return await task(); }
    catch (error) {
      options.signal?.throwIfAborted();
      const retryable = error instanceof TypeError ||
        (error instanceof Error && error.name === "TimeoutError") ||
        (error instanceof APIError && ([408, 409, 429].includes(error.status) || error.status >= 500));
      if (!retryable || attempt === 2) throw error;
      const header = error instanceof APIError ? error.retryAfter : null;
      const serverMs = header === null ? 0 : /^\d+(\.\d+)?$/.test(header)
        ? Number(header) * 1000 : Math.max(0, Date.parse(header) - Date.now());
      if (serverMs > 30_000) throw error; // Nunca ignorar espera longa do provedor.
      const delay = Math.max(Number.isFinite(serverMs) ? serverMs : 0,
        500 * 2 ** attempt + Math.floor((options.random ?? Math.random)() * 250));
      await (options.wait ?? (ms => sleep(ms, undefined, { signal: options.signal })))(delay);
    }
  }
  throw new Error("Tentativas esgotadas.");
}

/** SSE retido internamente: rascunhos jamais são impressos. */
export async function readStream(response: Response): Promise<unknown> {
  if (!response.body) throw new APIError(502);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", content = "", eventData: string[] = [];
  let finished = false, done = false, bytes = 0;
  const event = () => {
    if (!eventData.length) return;
    const data = eventData.join("\n");
    eventData = [];
    if (data === "[DONE]") { done = true; return; }
    const chunk = JSON.parse(data);
    if (chunk.error) {
      const status = Number(chunk.error.code);
      throw new APIError(Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502);
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.delta?.refusal) throw new Error("Recusa do modelo.");
    if (choice.delta?.content) content += choice.delta.content;
    if (content.length > 8000) throw new Error("Resposta excedeu limite.");
    if (choice.finish_reason) {
      if (choice.finish_reason !== "stop") throw new Error("Resposta incompleta.");
      finished = true;
    }
  };
  try {
    while (!done) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 64_000) throw new Error("Stream excedeu limite.");
      buffer += decoder.decode(part.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (line === "") event();
        else if (line.startsWith("data:")) eventData.push(line.slice(5).replace(/^ /, ""));
        // Comentários SSE e demais campos não contêm conteúdo do modelo.
        if (done) break;
      }
    }
    if (!done || !finished) throw new APIError(502);
    return JSON.parse(content) as unknown;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createOpenRouter(options: {
  apiKey: string; model?: string; intervalMs?: number; signal?: AbortSignal;
  disableReasoning?: boolean;
  fetch?: typeof fetch; wait?: (ms: number) => Promise<unknown>;
}): Backend {
  if (!options.apiKey.trim()) throw new Error("Configure OPENROUTER_API_KEY em .env.");
  const limiter = new RateLimiter(options.intervalMs);
  return request => withRetry(async () => {
    await limiter.wait(options.signal);
    const timeout = AbortSignal.timeout(20_000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await (options.fetch ?? fetch)(ENDPOINT, {
      method: "POST", signal,
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: options.model ?? DEFAULT_MODEL,
        messages: request.messages,
        stream: true,
        max_tokens: 300,
        ...(options.disableReasoning ? { reasoning: { enabled: false } } : {}),
        provider: { require_parameters: true },
        response_format: { type: "json_schema", json_schema: {
          name: request.name, strict: true, schema: request.schema,
        } },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new APIError(response.status, response.headers.get("retry-after"));
    }
    return readStream(response);
  }, { signal: options.signal, wait: options.wait });
}
