// AI Refresh, stage 2: updating a post in Shopify, the audit trail, undo, and protected posts.
import db from "../db.server";
import { gql, type Admin } from "./products.server";
import { buildContext, loadPost, proposeAdds } from "./refresh.server";
import { applyChanges, applyRewrites, proposeChanges, safeStorePath } from "./refreshChanges";
import { hasFaq, hasTldr, scoreExisting } from "./refresh";
import { applyAdditions, applyLinkAdds, FIELD_LABEL, FIELD_LIMITS, type FieldName } from "./refreshAdd";
import { UNDO_DAYS } from "./refreshRules";


const UPDATE_BODY = `#graphql
  mutation RefreshUpdate($id: ID!, $article: ArticleUpdateInput!) {
    articleUpdate(id: $id, article: $article) { article { id body } userErrors { field message } }
  }`;

async function writeBody(admin: Admin, gid: string, body: string, fields: { field: FieldName; text: string }[] = []): Promise<{ ok: true; body: string } | { ok: false; error: string }> {
  // The body is sent, plus only the listing or search fields the merchant accepted. The handle (URL), published date, author and image are never touched.
  const article: Record<string, unknown> = { body };
  const metafields = fields.filter((f) => f.field !== "summary" && f.text).map((f) => ({ namespace: "global", key: f.field, type: "single_line_text_field", value: f.text }));
  const sum = fields.find((f) => f.field === "summary");
  // A summary being put back after an undo is already HTML; a newly written one is plain text.
  if (sum) article.summary = /^\s*<|^$/.test(sum.text) ? sum.text : `<p>${sum.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`;
  if (metafields.length) article.metafields = metafields;
  const d = await gql<{ articleUpdate: { article: { body: string } | null; userErrors: { message: string }[] } }>(admin, UPDATE_BODY, { id: gid, article });
  const errs = d.articleUpdate.userErrors;
  if (errs.length || !d.articleUpdate.article) return { ok: false, error: errs.map((e) => e.message).join("; ") || "Shopify did not accept the update." };
  return { ok: true, body: d.articleUpdate.article.body };
}

export type RewriteIn = { id: string; before: string; after: string; decision: "accepted" | "ignored"; detail: string; rule?: "old_year" | "product_fact" };
export type AdditionIn = ({ id: string; kind: "tldr"; text: string } | { id: string; kind: "faq"; items: { q: string; a: string }[] } | { id: string; kind: "field"; field: FieldName; text: string }) & { decision: "accepted" | "ignored"; detail: string };

const notField = (x: AdditionIn): x is Exclude<AdditionIn, { kind: "field" }> => x.kind !== "field";

export type ApplyResult = { ok: true; applied: number; runId: string; skipped: number } | { ok: false; error: string };

const clean = (t: unknown, max: number) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The date shown on a "Last updated" line, in the store's own time zone. */
async function todayInStore(admin: Admin): Promise<string> {
  let tz = "UTC";
  try {
    tz = (await gql<{ shop: { ianaTimezone: string } }>(admin, `#graphql\n    query RefreshTz { shop { ianaTimezone } }`)).shop.ianaTimezone || "UTC";
  } catch {
    /* use UTC */
  }
  return new Date().toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone: tz });
}

const LAST_UPDATED = /<p data-ai-refresh="last-updated">[\s\S]*?<\/p>\s*/i;

/** Applies the changes the merchant accepted. Everything is worked out again from the post as it is now, so a post edited since the page opened is never overwritten blindly. */
export async function applyRefresh(
  admin: Admin,
  shop: string,
  gid: string,
  accepted: string[],
  ignored: string[],
  replace: Record<string, string>,
  rewrites: RewriteIn[],
  additions: AdditionIn[],
  by: string,
): Promise<ApplyResult> {
  const post = await loadPost(admin, gid);
  if (!post) return { ok: false, error: "We couldn't find this post any more." };
  const { ctx, settings } = await buildContext(admin, shop, [post]);
  const changes = [...proposeChanges(post, ctx).changes, ...(await proposeAdds(admin, shop, post, ctx, settings))];
  const take = changes.filter((c) => accepted.includes(c.id));
  const removes = take.filter((c) => c.kind === "remove_link");
  const adds = take.filter((c) => c.kind === "add_link");
  const rwTake = rewrites.filter((r) => r.decision === "accepted");
  // A summary or FAQ is only added if the post still lacks one.
  const fieldTake = additions
    .filter((x): x is Extract<AdditionIn, { kind: "field" }> => x.kind === "field" && x.decision === "accepted")
    .filter((x) => {
      const [min, max] = FIELD_LIMITS[x.field] ?? [0, 0];
      const t = clean(x.text, 400);
      return !!max && t.length >= min && t.length <= max && !t.includes("<");
    })
    .map((x) => ({ id: x.id, field: x.field, text: clean(x.text, FIELD_LIMITS[x.field][1]) }));
  const addTake = additions
    .filter((x) => x.decision === "accepted")
    .filter(notField)
    .filter((x) => (x.kind === "tldr" ? !hasTldr(post.body) && ctx.rules?.add_tldr !== "off" : !hasFaq(post.body) && ctx.rules?.add_faq !== "off"))
    .map((x) => (x.kind === "tldr" ? ({ id: x.id, kind: "tldr", text: clean(x.text, 600) } as const) : ({ id: x.id, kind: "faq", items: x.items.slice(0, 5).map((f) => ({ q: clean(f.q, 200), a: clean(f.a, 600) })).filter((f) => f.q && f.a) } as const)))
    .filter((x) => (x.kind === "tldr" ? !!x.text : x.items.length >= 2));
  if (!take.length && !rwTake.length && !addTake.length && !fieldTake.length) return { ok: false, error: "None of the accepted changes apply to this post any more. Reload the page to see what is left." };

  const newOf = (id: string) => (replace[id] ? safeStorePath(replace[id]) ?? undefined : undefined);
  const next = applyChanges(post.body, removes.map((c) => ({ index: c.index, href: c.href, newHref: newOf(c.id) })));
  const addedLinks = applyLinkAdds(next.html, adds.map((c) => ({ index: c.index, link: c.link, href: c.href })));
  const rw = applyRewrites(addedLinks.html, rwTake);
  let html = applyAdditions(rw.html, addTake, settings);
  const count = next.applied.length + addedLinks.applied.length + rw.applied.length + addTake.length + fieldTake.length;
  if (!count || (html === post.body && !fieldTake.length)) return { ok: false, error: "The post has changed since you opened this page. Reload to see what is left." };
  if (settings.refreshLastUpdated) {
    const line = `<p data-ai-refresh="last-updated"><em>Last updated: ${await todayInStore(admin)}</em></p>\n`;
    html = LAST_UPDATED.test(html) ? html.replace(LAST_UPDATED, line) : line + html;
  }

  const before = scoreExisting(post, ctx.hosts);
  const saved = await writeBody(admin, gid, html, fieldTake);
  if (!saved.ok) return { ok: false, error: saved.error };
  const after = scoreExisting({ ...post, body: saved.body, ...(fieldTake.find((f) => f.field === "summary") ? { summary: fieldTake.find((f) => f.field === "summary")!.text } : {}), ...(fieldTake.find((f) => f.field === "title_tag") ? { titleTag: fieldTake.find((f) => f.field === "title_tag")!.text } : {}), ...(fieldTake.find((f) => f.field === "description_tag") ? { metaDescription: fieldTake.find((f) => f.field === "description_tag")!.text } : {}) }, ctx.hosts);

  const doneRemoves = removes.filter((c) => next.applied.includes(c.index));
  const doneAdds = adds.filter((c) => addedLinks.applied.includes(c.index));
  const skipped = take.length - doneRemoves.length - doneAdds.length + (rwTake.length - rw.applied.length);
  const rest = changes.filter((c) => ignored.includes(c.id) && !accepted.includes(c.id));
  const rec = (c: (typeof changes)[number], decision: string, replaced?: string) => ({
    shop,
    articleId: gid,
    rule: c.rule,
    kind: replaced ? "replace_link" : c.kind,
    before: `${c.pre}${c.link}${c.post}`.trim(),
    after: replaced ? `${c.link} (now links to ${replaced})` : c.kind === "add_link" ? `${c.link} (now links to ${c.href})` : c.link,
    detail: `${c.href} — ${c.detail}`,
    decision,
  });
  const run = await db.refreshRun.create({
    data: {
      shop,
      articleId: gid,
      articleTitle: post.title,
      handle: post.handle,
      bodyBefore: post.body,
      bodyAfter: saved.body,
      wordsBefore: before.words,
      wordsAfter: after.words,
      seoBefore: before.seo,
      seoAfter: after.seo,
      aiBefore: before.ai.passed,
      aiAfter: after.ai.passed,
      appliedBy: by,
      changes: {
        create: [
          ...doneRemoves.map((c) => rec(c, "accepted", newOf(c.id))),
          ...doneAdds.map((c) => rec(c, "accepted")),
          ...rewrites
            .filter((r) => (r.decision === "accepted" ? rw.applied.includes(r.id) : true))
            .map((r) => ({ shop, articleId: gid, rule: r.rule === "product_fact" ? "product_fact" : "old_year", kind: "rewrite_sentence", before: r.before.slice(0, 1500), after: r.after.slice(0, 1500), detail: r.detail.slice(0, 3000), decision: r.decision })),
          ...fieldTake.map((f) => ({
            shop,
            articleId: gid,
            rule: "add_tldr",
            kind: "set_field",
            before: clean(f.field === "summary" ? post.summary : f.field === "title_tag" ? post.titleTag : post.metaDescription, 1500),
            after: f.text,
            detail: f.field,
            decision: "accepted",
          })),
          ...additions
            .filter(notField)
            .filter((x) => (x.decision === "accepted" ? addTake.some((t) => t.id === x.id) : true))
            .map((x) => ({
              shop,
              articleId: gid,
              rule: x.kind === "tldr" ? "add_tldr" : "add_faq",
              kind: x.kind === "tldr" ? "add_tldr" : "add_faq",
              before: "",
              after: x.kind === "tldr" ? clean(x.text, 1500) : x.items.map((f) => `Q: ${clean(f.q, 200)} A: ${clean(f.a, 600)}`).join("\n").slice(0, 3000),
              detail: clean(x.detail, 1000),
              decision: x.decision,
            })),
          ...rest.map((c) => rec(c, "ignored")),
        ],
      },
    },
  });
  return { ok: true, applied: count, runId: run.id, skipped };
}

export function canUndo(run: { appliedAt: Date; undoneAt: Date | null; bodyBefore: string | null }) {
  return !run.undoneAt && !!run.bodyBefore && Date.now() - run.appliedAt.getTime() < UNDO_DAYS * 86400000;
}

export async function undoRefresh(admin: Admin, shop: string, runId: string, force = false): Promise<{ ok: true } | { ok: false; error: string }> {
  const run = await db.refreshRun.findFirst({ where: { id: runId, shop } });
  if (!run) return { ok: false, error: "We couldn't find that update." };
  if (!canUndo(run)) return { ok: false, error: `This update can no longer be undone. Updates can be undone for ${UNDO_DAYS} days.` };
  const post = await loadPost(admin, run.articleId);
  if (!post) return { ok: false, error: "We couldn't find this post any more." };
  if (post.body !== run.bodyAfter && !force) {
    return { ok: false, error: "This post has been edited since the update. Choose 'Restore backup' and confirm to put the older version back anyway." };
  }
  // Listing and search fields set by this update go back to what they were.
  const set = await db.refreshChange.findMany({ where: { runId: run.id, kind: "set_field" } });
  const back = set.filter((c) => c.detail === "summary" || c.detail === "title_tag" || c.detail === "description_tag");
  const restore = back.filter((c) => c.before.trim() || c.detail === "summary").map((c) => ({ field: c.detail as FieldName, text: c.before }));
  const saved = await writeBody(admin, run.articleId, run.bodyBefore!, restore);
  if (!saved.ok) return { ok: false, error: saved.error };
  for (const c of back.filter((x) => !x.before.trim() && x.detail !== "summary")) {
    await gql(admin, `#graphql\n    mutation RefreshUnset($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { message } } }`, { m: [{ ownerId: run.articleId, namespace: "global", key: c.detail }] }).catch(() => null);
  }
  await db.refreshRun.update({ where: { id: run.id }, data: { undoneAt: new Date() } });
  return { ok: true };
}

export async function refreshHistory(shop: string, gid: string, currentBody: string) {
  const runs = await db.refreshRun.findMany({ where: { shop, articleId: gid }, orderBy: { appliedAt: "desc" }, take: 10, include: { changes: true } });
  return runs.map((r) => ({
    id: r.id,
    appliedAt: r.appliedAt.toISOString(),
    appliedBy: r.appliedBy,
    undone: !!r.undoneAt,
    canUndo: canUndo(r),
    editedSince: r.bodyAfter !== null && r.bodyAfter !== currentBody,
    wordsBefore: r.wordsBefore,
    wordsAfter: r.wordsAfter,
    seoBefore: r.seoBefore,
    seoAfter: r.seoAfter,
    aiBefore: r.aiBefore,
    aiAfter: r.aiAfter,
    accepted: r.changes.filter((c) => c.decision === "accepted").length,
    ignored: r.changes.filter((c) => c.decision === "ignored").length,
  }));
}

export async function setProtected(shop: string, kind: "post" | "blog", ref: string, label: string, on: boolean) {
  if (on) {
    await db.refreshProtected.upsert({ where: { shop_kind_ref: { shop, kind, ref } }, create: { shop, kind, ref, label }, update: { label } });
  } else {
    await db.refreshProtected.deleteMany({ where: { shop, kind, ref } });
  }
}

export async function listProtected(shop: string) {
  return db.refreshProtected.findMany({ where: { shop }, orderBy: { createdAt: "desc" } });
}
