/**
 * Best-effort repair of JSON text emitted by a language model.
 *
 * Scoring long calls, the model sometimes hands a nested object back as a JSON
 * *string* — and that string is frequently not valid JSON on its own: raw
 * newlines inside quoted text, an unescaped double quote inside a
 * justification ("He said "I'm driving" so..."), trailing commas, or a
 * truncated tail. `JSON.parse` rejects all of these, and until Dec 8 2026 the
 * scorer then left the field as a string, failed validation, and the call
 * stayed stuck for every retry.
 *
 * `repairJsonText` rewrites the text so that `JSON.parse` has a fair chance:
 *   - raw control characters inside strings are escaped
 *   - a `"` inside a string that is NOT followed (after whitespace) by a
 *     structural character (, } ] :) is treated as an embedded quote and
 *     escaped instead of terminating the string
 *   - trailing commas before } or ] are removed
 *   - an unterminated string and any unclosed { / [ are closed (truncation)
 *   - a leading ```json fence is stripped
 */
export function repairJsonText(input: string): string {
  let text = input.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }

  let out = "";
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  const n = text.length;

  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        esc = true;
        continue;
      }
      if (ch === '"') {
        // Terminator only if the next non-space char is structural (or EOF).
        let j = i + 1;
        while (j < n && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) j++;
        const next = j < n ? text[j] : "";
        if (next === "" || next === "," || next === "}" || next === "]" || next === ":") {
          inStr = false;
          out += ch;
        } else {
          out += '\\"';
        }
        continue;
      }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) { out += " "; continue; }
      out += ch;
    } else {
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{" || ch === "[") {
        stack.push(ch === "{" ? "}" : "]");
      } else if (ch === "}" || ch === "]") {
        if (stack.length && stack[stack.length - 1] === ch) stack.pop();
      }
      out += ch;
    }
  }

  // Truncated output: close the open string and every open container.
  if (inStr) {
    if (esc) out = out.slice(0, -1);
    out += '"';
  }
  out = out.replace(/,\s*$/, "");
  while (stack.length) out += stack.pop();

  out = out.replace(/,\s*([}\]])/g, "$1");
  return out;
}

/**
 * Parse model-emitted JSON text, repairing it when plain `JSON.parse` fails.
 * Returns undefined when it still isn't valid JSON after repair.
 */
export function lenientJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    /* fall through to repair */
  }
  try {
    return JSON.parse(repairJsonText(text));
  } catch {
    return undefined;
  }
}

/** Short, human-readable reason `JSON.parse` rejects `text` (for error logs). */
export function jsonParseFailure(text: string): string {
  try {
    JSON.parse(text);
    return "parses";
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    const m = /position (\d+)/.exec(msg);
    if (m) {
      const pos = Number(m[1]);
      const around = text.slice(Math.max(0, pos - 80), pos + 80).replace(/\s+/g, " ");
      return `${msg} :: …${around}…`;
    }
    return msg;
  }
}
