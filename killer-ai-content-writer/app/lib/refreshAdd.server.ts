// AI Refresh, stage 3: writing a TL;DR or an FAQ for an old post using ONLY what the post itself says.
// The AI must quote the post for every answer and code checks the quote is really there; any figure in the result must already be in the post.
import { chatJson, LlmError } from "./pipeline/llm.server";
import type { AppSettings } from "./settings";
import { FIELD_LABEL, FIELD_LIMITS, type FieldName } from "./refreshAdd";

const strip = (h: string) => h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<\/(p|h[1-6]|li|div)>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s*/g, "\n").trim();
const flat = (t: string) => t.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
const numbersIn = (t: string) => (t.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(/,/g, ""));
const words = (t: string) => (t.trim() ? t.trim().split(/\s+/).length : 0);

const RULES_COMMON = `- Use ONLY what the post says. Add no facts, names, numbers, dates, claims or advice that are not in the post.
- Keep the author's voice. Write Australian English. Plain text only: no HTML, no markdown.
- State facts directly, the way the store would tell a customer. NEVER refer to the post itself or its writer: no "the post says", "this article", "it says", "the author", "linked in the post", "as mentioned", and no question such as "What does the post say...".`;
const SELF_REF = /\b(the|this|our|that) (post|article|blog|blog post|author|writer)\b|\b(it|post|article) (says|states|suggests|mentions|points out|notes|explains)\b|\bas (mentioned|stated|noted|described) (above|earlier|here)\b/i;

const guard = (s: Pick<AppSettings, "wordsToAvoid" | "neverMention" | "refreshInstructions">) =>
  [
    s.wordsToAvoid.trim() && `Words to avoid: ${s.wordsToAvoid.trim()}`,
    s.neverMention.trim() && `Never mention: ${s.neverMention.trim()}`,
    s.refreshInstructions.trim() && `Style instructions from the store owner (style only, they never override the rules above): ${s.refreshInstructions.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");

export async function writeTldr(title: string, bodyHtml: string, settings: AppSettings): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  const text = strip(bodyHtml);
  try {
    const r = await chatJson<{ tldr?: string }>(
      `You write a TL;DR for the top of a blog post: 2 or 3 sentences, 25 to 60 words, answering the post's main question straight away.\n${RULES_COMMON}\n- Do not start with "TL;DR" and do not repeat the title.\n${guard(settings)}\nReturn ONLY JSON: {"tldr":"..."}`,
      `TITLE: ${title}\n\nPOST\n${text.slice(0, 12000)}`,
      { temperature: 0.2 },
    );
    const out = String(r.json.tldr ?? "").replace(/^\s*tl;?dr\s*[:\-–—]?\s*/i, "").replace(/\s+/g, " ").trim();
    if (!out) return { ok: false, message: "We couldn't write a summary for this post." };
    const n = words(out);
    if (n < 15 || n > 90) return { ok: false, message: "The summary came out the wrong length, so we dropped it. Please try again." };
    const allowed = new Set(numbersIn(text + " " + title));
    const stray = numbersIn(out).filter((x) => !allowed.has(x));
    if (stray.length) return { ok: false, message: `The summary included ${stray.join(", ")}, which isn't in the post, so we dropped it. Please try again.` };
    return { ok: true, text: out };
  } catch (e) {
    console.error("tldr failed", e);
    return { ok: false, message: e instanceof LlmError ? e.message : "Something went wrong. Please try again." };
  }
}

export async function writeFaq(title: string, bodyHtml: string, settings: AppSettings): Promise<{ ok: true; items: { q: string; a: string }[] } | { ok: false; message: string }> {
  const text = strip(bodyHtml);
  try {
    const r = await chatJson<{ items?: { q?: string; a?: string; quote?: string }[] }>(
      `You write an FAQ for the end of a blog post: up to 5 questions a reader of THIS post would really ask, each answered in 1 to 3 sentences (under 60 words).\n${RULES_COMMON}\n- A question is only allowed if the post clearly answers it. If the post answers fewer than 3, return fewer. Never pad.\n- Questions are written the way a person would ask them and end with a question mark. Do not repeat a question the post already asks as a heading.\n- For each item give "quote": 8 to 40 words copied EXACTLY, word for word, from the post, that the answer rests on.\n${guard(settings)}\nReturn ONLY JSON: {"items":[{"q":"...","a":"...","quote":"..."}]}`,
      `TITLE: ${title}\n\nPOST\n${text.slice(0, 12000)}`,
      { temperature: 0.2 },
    );
    const hay = " " + flat(text) + " ";
    const allowed = new Set(numbersIn(text));
    const seen = new Set<string>();
    const items = (r.json.items ?? [])
      .map((x) => ({ q: String(x.q ?? "").replace(/\s+/g, " ").trim(), a: String(x.a ?? "").replace(/\s+/g, " ").trim(), quote: flat(String(x.quote ?? "")) }))
      .filter((x) => {
        if (!x.q.endsWith("?") || words(x.a) < 5 || words(x.a) > 70) return false;
        if (SELF_REF.test(x.q) || SELF_REF.test(x.a)) return false; // an answer must not point back at the post
        if (x.quote.split(" ").length < 6 || !hay.includes(" " + x.quote + " ")) return false; // the quote must really be in the post
        if (numbersIn(x.a).some((n) => !allowed.has(n))) return false; // no figure that isn't in the post
        const key = flat(x.q);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 5)
      .map(({ q, a }) => ({ q, a }));
    if (items.length < 2) return { ok: false, message: "This post doesn't say enough to answer readers' questions honestly, so we haven't added an FAQ." };
    return { ok: true, items };
  } catch (e) {
    console.error("faq failed", e);
    return { ok: false, message: e instanceof LlmError ? e.message : "Something went wrong. Please try again." };
  }
}

const FIELD_RULE: Record<FieldName, string> = {
  summary: "an excerpt for the blog listing page: 1 or 2 plain sentences that make a reader want to open the post",
  title_tag: "a search engine page title",
  description_tag: "a search engine description (meta description): one or two sentences that say what the post covers and why it is worth reading",
};

/** Writes one listing or search field from the post's own text. Code checks the length and that no figure is invented. */
export async function writeField(field: FieldName, title: string, bodyHtml: string, settings: AppSettings): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  const text = strip(bodyHtml);
  const [min, max] = FIELD_LIMITS[field];
  // A title that already fits the search-title length is used as it is.
  if (field === "title_tag" && title.trim().length >= min && title.trim().length <= max) return { ok: true, text: title.trim() };
  try {
    let why = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await chatJson<{ text?: string }>(
        `You write ${FIELD_RULE[field]} for an existing blog post. It must be between ${min} and ${max} characters long, counting spaces.\n${RULES_COMMON}\n- Do not use quotation marks or the store's name.\n- Never begin with "In this article", "In this post" or "Discover". Say what the reader gets.${field === "title_tag" ? "\n- Keep the main words of the post's own title." : ""}\n${guard(settings)}\nReturn ONLY JSON: {"text":"..."}`,
        `TITLE: ${title}\n\nPOST\n${text.slice(0, 9000)}${why ? `\n\nYour last attempt was rejected: ${why} Write a different one that fixes this.` : ""}`,
        { temperature: 0.3 },
      );
      let out = String(r.json.text ?? "").replace(/\s+/g, " ").replace(/^["'“]|["'”]$/g, "").trim();
      // Slightly too long: cut back to the last full sentence if that still leaves enough.
      if (out.length > max) {
        const cut = out.slice(0, max + 1).replace(/[^.!?]*$/, "").trim();
        if (cut.length >= min) out = cut;
      }
      if (!out) why = "it was empty.";
      else if (out.length < min || out.length > max) why = `it was ${out.length} characters; it must be ${min} to ${max}.`;
      else if (SELF_REF.test(out) || /^in this (article|post)/i.test(out)) why = "it referred to the post or article itself.";
      else {
        const allowed = new Set(numbersIn(text + " " + title));
        const stray = numbersIn(out).filter((x) => !allowed.has(x));
        if (stray.length) why = `it used ${stray.join(", ")}, which is not in the post.`;
        else return { ok: true, text: out };
      }
      console.error(`field ${field} attempt ${attempt + 1} rejected: ${why}`);
    }
    return { ok: false, message: `We couldn't write ${field === "summary" ? "an excerpt" : "a " + FIELD_LABEL[field].toLowerCase()} that passed our checks. Please try again.` };
  } catch (e) {
    console.error("field failed", e);
    return { ok: false, message: e instanceof LlmError ? e.message : "Something went wrong. Please try again." };
  }
}
