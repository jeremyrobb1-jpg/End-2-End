// One conversation with whichever AI the job uses. The run loop speaks in plain
// terms (ask, tool calls, tool results); this turns that into Claude's Messages
// format or ChatGPT's Responses format. Nothing is stored at the vendor: the whole
// conversation is sent each turn, and ChatGPT is asked not to keep it.
import { type Keyless, aiName, askClaude, askOpenAI } from './vendor.js';

export interface Tool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface Turn {
  calls: ToolCall[];
  refused: boolean;
  tokens_in: number;
  tokens_out: number;
}

export interface Conversation {
  /** What people call this AI: Claude or ChatGPT. */
  ai: string;
  ask(): Promise<Turn>;
  /** Hand back what each tool call produced. */
  answer(results: { id: string; text: string; isError: boolean }[]): void;
  /** Say something as the user, when the AI wrote prose instead of using a tool. */
  say(text: string): void;
}

const MAX_OUTPUT = 8000;

export function converse(k: Keyless, system: string, tools: Tool[], first: string): Conversation {
  const ai = aiName(k.vendor);
  if (k.vendor === 'openai') {
    const input: unknown[] = [{ role: 'user', content: first }];
    const functions = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema, strict: false }));
    return {
      ai,
      async ask() {
        const res = await askOpenAI(k, { model: k.model, instructions: system, input, tools: functions, max_output_tokens: MAX_OUTPUT, store: false, include: ['reasoning.encrypted_content'] });
        const output: any[] = Array.isArray(res?.output) ? res.output : [];
        // Everything the model produced goes back in next turn, as it was given.
        input.push(...output);
        const calls = output
          .filter((o) => o?.type === 'function_call')
          .map((o) => {
            let args: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(String(o.arguments ?? '{}'));
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
            } catch {
              args = {};
            }
            return { id: String(o.call_id ?? o.id ?? ''), name: String(o.name ?? ''), input: args };
          });
        const refused = output.some((o) => o?.type === 'message' && Array.isArray(o.content) && o.content.some((c: any) => c?.type === 'refusal'));
        return { calls, refused: refused && calls.length === 0, tokens_in: Number(res?.usage?.input_tokens) || 0, tokens_out: Number(res?.usage?.output_tokens) || 0 };
      },
      answer(results) {
        for (const r of results) input.push({ type: 'function_call_output', call_id: r.id, output: (r.isError ? `Refused: ${r.text}` : r.text).slice(0, 60_000) });
      },
      say(text) {
        input.push({ role: 'user', content: text });
      },
    };
  }
  const messages: { role: 'user' | 'assistant'; content: unknown }[] = [{ role: 'user', content: first }];
  return {
    ai,
    async ask() {
      const res = await askClaude(k, { model: k.model, max_tokens: MAX_OUTPUT, system, tools, messages });
      const content: any[] = Array.isArray(res?.content) ? res.content : [];
      messages.push({ role: 'assistant', content });
      return {
        calls: content.filter((b) => b?.type === 'tool_use').map((b) => ({ id: String(b.id), name: String(b.name), input: (b.input ?? {}) as Record<string, unknown> })),
        refused: res?.stop_reason === 'refusal',
        tokens_in: Number(res?.usage?.input_tokens) || 0,
        tokens_out: Number(res?.usage?.output_tokens) || 0,
      };
    },
    answer(results) {
      messages.push({ role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.text.slice(0, 60_000), ...(r.isError ? { is_error: true } : {}) })) });
    },
    say(text) {
      messages.push({ role: 'user', content: text });
    },
  };
}
