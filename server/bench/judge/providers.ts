/// The text models that can sit as judge.
///
/// Two vendors on purpose. Every model benchmarked today is Google's, and a
/// Google model grading Google's translations may share their blind spots:
/// prefer `anthropic:` for the numbers a decision rests on, and use `gemini:`
/// when one key is all there is. The report names the judge either way.

import Anthropic from "@anthropic-ai/sdk";
import type { JudgeProvider } from "./judge";

/// `gemini:<model id>`, through the REST API with the same key as the models
/// under test. The model id is whatever Google currently serves for text; this
/// file does not guess one. `npm run bench -- models` lists them.
export function geminiJudge(model: string, apiKey: string, fetcher: typeof fetch = fetch): JudgeProvider {
  const name = model.replace(/^models\//, "");
  return {
    id: `gemini:${name}`,
    async complete(system, user) {
      const response = await fetcher(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: user }] }],
            generationConfig: { responseMimeType: "application/json" },
          }),
        },
      );
      const body = (await response.json().catch(() => null)) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
        error?: { message?: string };
      } | null;
      if (!response.ok) throw new Error(`Gemini ${response.status}: ${body?.error?.message ?? "request failed"}`);
      const text = (body?.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("");
      if (!text) throw new Error("Gemini returned no text");
      return text;
    },
  };
}

/// `anthropic:<model id>`, through the official SDK, which reads its
/// credentials from the environment (ANTHROPIC_API_KEY, or an `ant auth login`
/// profile) and retries rate limits itself.
///
/// No fallback model is configured, deliberately. A judge that silently became
/// a different model for some translations would be scoring them on a different
/// scale; a refusal is reported as a failed verdict instead.
export function anthropicJudge(model: string, client: Anthropic = new Anthropic()): JudgeProvider {
  return {
    id: `anthropic:${model}`,
    async complete(system, user) {
      const response = await client.messages.create({
        model,
        max_tokens: 16000,
        system,
        messages: [{ role: "user", content: user }],
      });
      if (response.stop_reason === "refusal") throw new Error("the judge declined this passage");
      if (response.stop_reason === "max_tokens") throw new Error("the judge's reply was cut off");
      let text = "";
      for (const block of response.content) if (block.type === "text") text += block.text;
      if (!text) throw new Error("the judge returned no text");
      return text;
    },
  };
}

/// `provider:model` from the command line → a judge.
export function judgeFromSpec(spec: string, env: NodeJS.ProcessEnv = process.env): JudgeProvider {
  const at = spec.indexOf(":");
  const provider = at < 0 ? "" : spec.slice(0, at);
  const model = at < 0 ? "" : spec.slice(at + 1).trim();
  if (!model) throw new Error(`--judge takes provider:model, for example anthropic:claude-opus-5-5 (got "${spec}")`);
  if (provider === "anthropic") return anthropicJudge(model);
  if (provider === "gemini") {
    if (!env.GEMINI_API_KEY) throw new Error("--judge gemini:… needs GEMINI_API_KEY");
    return geminiJudge(model, env.GEMINI_API_KEY);
  }
  throw new Error(`unknown judge provider "${provider}": use anthropic: or gemini:`);
}
