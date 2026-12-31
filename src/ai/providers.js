// One small adapter per AI provider. Each returns { text, tokensIn, tokensOut } or throws an
// AIError that says whether trying again could help.
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";

export class AIError extends Error {
  constructor(message, { retry = false, after = 0 } = {}) {
    super(message);
    this.retry = retry;
    this.after = after;
  }
}

async function post(name, url, headers, body, signal) {
  let res;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  } catch (e) {
    throw new AIError(`${name} did not answer (${e.name === "TimeoutError" ? "timed out" : "network error"})`, { retry: true });
  }
  if (!res.ok) {
    const after = Number(res.headers.get("retry-after")) * 1000 || 0;
    await res.body?.cancel();
    throw new AIError(`${name} answered with error ${res.status}`, { retry: res.status === 429 || res.status >= 500, after });
  }
  return res.json();
}

function gemini({ key, model }) {
  return async ({ system, user, schema, maxTokens, signal }) => {
    const data = await post("Gemini", `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { "x-goog-api-key": key }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, maxOutputTokens: maxTokens },
    }, signal);
    const text = (data.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
    const u = data.usageMetadata ?? {};
    return { text, tokensIn: u.promptTokenCount ?? 0, tokensOut: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
  };
}

function groq({ key, model }) {
  return async ({ system, user, schema, maxTokens, signal }) => {
    const data = await post("Groq", "https://api.groq.com/openai/v1/chat/completions", { authorization: `Bearer ${key}` }, {
      model, max_completion_tokens: maxTokens,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      response_format: { type: "json_schema", json_schema: { name: "answer", strict: true, schema } },
    }, signal);
    return { text: data.choices?.[0]?.message?.content ?? "", tokensIn: data.usage?.prompt_tokens ?? 0, tokensOut: data.usage?.completion_tokens ?? 0 };
  };
}

function claude({ key, model }) {
  const client = new Anthropic({ apiKey: key, maxRetries: 0 }); // the gateway does the retrying
  return async ({ system, user, schema, maxTokens, signal }) => {
    try {
      const r = await client.beta.messages.create({
        model, max_tokens: Math.max(maxTokens, 8000), system,
        betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        output_config: { effort: "low", format: { type: "json_schema", schema: jsonSchemaOutputFormat(schema).schema } },
        messages: [{ role: "user", content: user }],
      }, { signal });
      if (r.stop_reason !== "end_turn") throw new AIError(`Claude stopped early (${r.stop_reason})`, { retry: r.stop_reason === "schema_enforcement_failed" });
      return { text: r.content.filter((b) => b.type === "text").map((b) => b.text).join(""), tokensIn: r.usage.input_tokens, tokensOut: r.usage.output_tokens };
    } catch (e) {
      if (e instanceof AIError) throw e;
      if (e instanceof Anthropic.APIConnectionError || e.name === "TimeoutError") throw new AIError("Claude did not answer", { retry: true });
      if (e instanceof Anthropic.APIError) throw new AIError(`Claude answered with error ${e.status}`, { retry: e.status === 429 || e.status >= 500, after: Number(e.headers?.get?.("retry-after")) * 1000 || 0 });
      throw new AIError("Claude could not be reached", { retry: true });
    }
  };
}

const KINDS = { gemini, groq, claude };
export const createProvider = (config) => ({ ...config, key: undefined, call: KINDS[config.kind](config) });
