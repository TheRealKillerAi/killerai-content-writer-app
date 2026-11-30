import { safeHtml } from "../lib/safeHtml";
import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { redirect, useFetcher, useLoaderData, useRevalidator, useRouteError } from "react-router";
import { saveChosen } from "../lib/facts.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { dedupeArticle, getArticle, removeFlaggedSentence, reviewSentence, saveEdits, setSent } from "../lib/articles.server";
import { autoPublishCleared, effectiveZone, shopInfo } from "../lib/schedule.server";
import db from "../db.server";
import { loadEffectiveSettings } from "../lib/settings.server";
import { PublishError, sendToShopify } from "../lib/publish.server";
import { pickedImage } from "../lib/files.server";
import type { Article, ArticleResult, SentInfo } from "../lib/pipeline/types";
import { getProduct, listBlogs, primaryDomain, productImages, productTitles, type BlogRow, type ProductImage } from "../lib/products.server";
import type { AppSettings } from "../lib/settings";
import { firstProductId, parseGuideKey } from "../lib/guide";
import { buildBodyHtml, linkify, linkedHtml, linkedPlain, safeHandle } from "../lib/articleHtml";
import { RichCopy } from "../components/RichCopy";
import { BodyEditor } from "../components/BodyEditor";
import { useFilePicker } from "../components/useFilePicker";
import { renderMarkdown } from "../lib/markdown";
import { ScoreCard } from "../components/ScoreCard";
import { Thumbs } from "../components/Thumbs";
import { scoreArticle } from "../lib/score";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const article = await getArticle(session.shop, params.id!);
  if (!article) throw new Response("Article not found", { status: 404 });
  const guideIds = parseGuideKey(article.productId);
  const product = await getProduct(admin, `gid://shopify/Product/${firstProductId(article.productId)}`);
  const guideTitles = guideIds ? await productTitles(admin, guideIds) : {};
  const settings = await loadEffectiveSettings(admin, session.shop);
  const images = (
    await Promise.all((guideIds ?? [article.productId]).map((id) => productImages(admin, `gid://shopify/Product/${id}`)))
  )
    .flat()
    .slice(0, 24);
  const due = await db.scheduledPost.findFirst({ where: { shop: session.shop, articleId: article.id }, select: { publishAt: true } });
  const dueText = due
    ? new Intl.DateTimeFormat("en-AU", {
        timeZone: effectiveZone(settings, (await shopInfo(admin)).tz),
        weekday: "long",
        day: "numeric",
        month: "long",
        hour: "numeric",
        minute: "2-digit",
      }).format(due.publishAt)
    : "";
  const dueFuture = !!due && due.publishAt.getTime() > Date.now();
  const blogs = await listBlogs(admin);
  const domain = await primaryDomain(admin);
  if (article.result) {
    const a = article.result.article;
    a.email_body = linkify(a.email_body, "email");
    a.social_post = linkify(a.social_post, "social");
  }
  return {
    images,
    blogs,
    domain,
    orgDefaults: {
      author: settings.defaultAuthor.trim() || settings.businessName,
      blogId: settings.blogId.startsWith("gid://shopify/Blog/") ? settings.blogId : blogs[0]?.id ?? "auto",
      tags: settings.keywordsAsTags && article.angle.target_query ? article.angle.target_query : "",
      templateSuffix: settings.articleTemplate.trim(),
    },
    tldrStyle: {
      tldrEnabled: settings.tldrEnabled,
      tldrLabel: settings.tldrLabel,
      tldrBg: settings.tldrBg,
      tldrText: settings.tldrText,
      tldrCorners: settings.tldrCorners,
      tldrFontSize: settings.tldrFontSize,
      tldrFont: settings.tldrFont,
    },
    article,
    dueText,
    dueFuture,
    handle: product?.facts.handle ?? "",
    productTitle: guideIds ? "Buying guide" : product?.facts.title ?? "",
    backHref: guideIds ? `/app/guide/${guideIds.join("-")}` : `/app/product/${article.productId}`,
    guideProducts: guideIds ? Object.values(guideTitles) : [],
    publishMode: settings.publishMode,
    toc: settings.toc,
    keyword: article.angle.target_query ?? "",
    author: settings.defaultAuthor.trim() || settings.businessName,
    store: session.shop.replace(".myshopify.com", ""),
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "send" || intent === "update") {
    try {
      const art = await getArticle(session.shop, params.id!);
      if (!art?.result) return { saved: false, error: "This article isn't ready to send yet." };
      const product = await getProduct(admin, `gid://shopify/Product/${firstProductId(art.productId)}`);
      if (!product) return { saved: false, error: "We couldn't find the product this article is about." };
      const settings = await loadEffectiveSettings(admin, session.shop);
      const { sent, warning } = await sendToShopify(admin, {
        article: art.result.article,
        angle: art.angle,
        productHandle: product.facts.handle,
        settings,
        shopName: settings.businessName,
        publish: form.get("mode") === "live",
        existing: intent === "update" ? art.result.sent ?? null : null,
      });
      await setSent(session.shop, params.id!, sent);
      return { saved: true, sentOk: true, warning };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      const error =
        e instanceof PublishError
          ? e.message
          : /access denied|required access|scope/i.test(msg)
            ? "The app doesn't have permission to publish to your blog yet. Reopen the app and approve the updated permissions."
            : `Something went wrong sending to Shopify${msg ? `: ${msg.slice(0, 300)}` : "."} Please try again.`;
      if (!(e instanceof PublishError)) console.error("Send to Shopify failed", e);
      return { saved: false, error };
    }
  }
  if (intent === "file-url") {
    try {
      const image = await pickedImage(admin, JSON.parse(String(form.get("ids") ?? "[]")));
      return { image };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      return {
        error: /access denied|required access|scope/i.test(msg)
          ? "The app needs permission to read your files. Reopen the app and approve the updated permissions."
          : msg || "We couldn't use that picture. Please try again.",
      };
    }
  }
  if (intent === "refine") {
    const art = await getArticle(session.shop, params.id!);
    if (!art) return { saved: false };
    await saveChosen(session.shop, art.productId, art.angle);
    const ids = parseGuideKey(art.productId);
    throw redirect(`${ids ? `/app/guide/${ids.join("-")}` : `/app/product/${art.productId}`}?refine=1`);
  }
  if (intent === "review") {
    const by = (session as { email?: string | null }).email || session.shop;
    if (form.get("decision") === "removed") {
      const next = await removeFlaggedSentence(session.shop, params.id!, String(form.get("text") ?? ""), by);
      if (next) await autoPublishCleared(admin, session.shop, params.id!);
      return next ? { saved: true } : { saved: false, error: "We couldn't find that sentence to remove it. Please remove it in the editor below." };
    }
    const decision = form.get("decision") === "accepted" ? "accepted" : "ignored";
    const next = await reviewSentence(session.shop, params.id!, String(form.get("text") ?? ""), decision, by);
    if (next) await autoPublishCleared(admin, session.shop, params.id!);
    return { saved: !!next };
  }
  if (form.get("intent") === "dedupe") {
    const result = await dedupeArticle(session.shop, params.id!);
    return { saved: !!result };
  }
  const article = JSON.parse(String(form.get("article"))) as Article;
  const result = await saveEdits(session.shop, params.id!, article);
  if (result) await autoPublishCleared(admin, session.shop, params.id!);
  return { saved: !!result };
};

const setOf = (a: Article) => JSON.stringify(a);

function ArticleReview({
  articleId,
  r,
  back,
  productTitle,
  url,
  publishMode,
  dueText,
  dueFuture,
  store,
  images,
  tldrStyle,
  toc,
  author,
  handle,
  blogs,
  domain,
  orgDefaults,
  keyword,
}: {
  keyword: string;
  articleId: string;
  blogs: BlogRow[];
  domain: string;
  orgDefaults: { author: string; blogId: string; tags: string; templateSuffix: string };
  images: ProductImage[];
  toc: boolean;
  author: string;
  handle: string;
  tldrStyle: Pick<AppSettings, "tldrEnabled" | "tldrLabel" | "tldrBg" | "tldrText" | "tldrCorners" | "tldrFontSize" | "tldrFont">;
  r: ArticleResult;
  back: string;
  productTitle: string;
  url: string;
  publishMode: "draft" | "live";
  dueText: string;
  dueFuture: boolean;
  store: string;
}) {
  const fetcher = useFetcher<{ saved: boolean }>();
  const reviewF = useFetcher<{ saved: boolean }>();
  const sendF = useFetcher<{ saved: boolean; error?: string; warning?: string; sentOk?: boolean }>();
  const sending = sendF.state !== "idle";
  const sent: SentInfo | undefined = r.sent;
  const send = (mode: "draft" | "live") => {
    if (mode === "live" && !window.confirm("Publish this article to your store's blog now? Anyone will be able to read it.")) return;
    sendF.submit({ intent: "send", mode }, { method: "POST" });
  };
  const adminUrl = sent ? `https://admin.shopify.com/store/${store}/content/articles/${sent.id.split("/").pop()}` : "";
  const [resetKey, setResetKey] = useState(0);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [draft, setDraft] = useState<Article>(r.article);
  const dirty = setOf(draft) !== setOf(r.article);
  const saving = fetcher.state !== "idle";
  const ready = r.status === "READY FOR MERCHANT APPROVAL";
  const val = (e: Event) => (e.currentTarget as unknown as { value: string }).value;
  const org = draft.organization ?? orgDefaults;
  const blogHandle = blogs.find((b) => b.id === org.blogId)?.handle ?? "news";
  const plannedUrl = domain ? `${domain}/blogs/${blogHandle}/${safeHandle(draft.handle, draft.h1)}` : "";
  const articleUrl = sent?.url ?? plannedUrl;
  const shown = (t: string | undefined) => (plannedUrl ? (t ?? "").replaceAll("{{ARTICLE_URL}}", plannedUrl) : t ?? "");
  const stored = (t: string) => (plannedUrl ? t.replaceAll(plannedUrl, "{{ARTICLE_URL}}") : t);
  const setOrg = (k: keyof typeof orgDefaults, v: string) => setDraft((d) => ({ ...d, organization: { ...(d.organization ?? orgDefaults), [k]: v } }));
  const copy = (text: string) => {
    const hasToken = text.includes("{{ARTICLE_URL}}");
    const out = articleUrl ? text.replaceAll("{{ARTICLE_URL}}", articleUrl) : text;
    const hasLink = /\[[^\]]+\]\(https?:\/\//.test(out);
    // Rich copy: pasting into an email editor gives a real hyperlink; plain-text fields get "anchor (url)".
    if (hasLink && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      void navigator.clipboard
        .write([new ClipboardItem({ "text/html": new Blob([linkedHtml(out)], { type: "text/html" }), "text/plain": new Blob([linkedPlain(out)], { type: "text/plain" }) })])
        .catch(() => void navigator.clipboard?.writeText(linkedPlain(out)));
    } else {
      void navigator.clipboard?.writeText(linkedPlain(out));
    }
    try {
      (window as unknown as { shopify?: { toast?: { show: (m: string) => void } } }).shopify?.toast?.show(
        hasToken && !articleUrl ? "Copied. We couldn't work out your store address, so the link is a placeholder." : "Copied",
      );
    } catch {
      /* ignore */
    }
  };
  const img = draft.featured_image;
  const score = scoreArticle(draft, {
    html: buildBodyHtml(draft, handle, toc, tldrStyle),
    keyword,
    productHandle: handle,
    author: org.author,
  });
  const set = <K extends keyof Article>(k: K, v: Article[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const [imgMenu, setImgMenu] = useState(false);
  const picker = useFilePicker((p) => set("featured_image", { url: p.url, alt: p.alt || draft.h1 || productTitle }));

  return (
    <s-page heading={draft.h1 || "Your article"}>
      <s-link slot="breadcrumb-actions" href={back}>{productTitle || "Product"}</s-link>
      {dirty ? (
        <>
          <s-button slot="secondary-actions" onClick={() => { setDraft(r.article); setResetKey((k) => k + 1); }}>Discard changes</s-button>
          <s-button
            slot="primary-action"
            variant="primary"
            {...(saving ? { loading: true } : {})}
            onClick={() => fetcher.submit({ article: JSON.stringify(draft) }, { method: "POST" })}
          >
            Save changes
          </s-button>
        </>
      ) : null}

      {ready ? (
        <s-banner tone="success" heading="Your article is ready!">
          Every claim is backed by your product facts. Review it below, edit anything you like, and copy it when you're happy.
        </s-banner>
      ) : (
        <s-banner tone="warning" heading="Nearly there">
          A few items below need a quick look before you use this article.
        </s-banner>
      )}
      {score.words < 500 ? (
        <s-banner tone="warning" heading={`This article is a little short (${score.words} words)`}>
          <s-stack direction="block" gap="small">
            <s-text>
              We only had so many facts to work with, and we never pad with guesses. Answer a few more questions about
              this product and we'll write a fuller version of 500+ words.
            </s-text>
            <s-stack direction="inline">
              <s-button onClick={() => fetcher.submit({ intent: "refine" }, { method: "POST" })}>
                Answer more questions and write a new version
              </s-button>
            </s-stack>
          </s-stack>
        </s-banner>
      ) : null}
      {sendF.data?.error ? <s-banner tone="critical" heading="We couldn't send it to Shopify">{sendF.data.error}</s-banner> : null}
      {sendF.data?.warning ? <s-banner tone="warning">{sendF.data.warning}</s-banner> : null}

      <s-section>
        <s-stack direction="inline" gap="small">
          <s-button variant={tab === "edit" ? "primary" : "secondary"} onClick={() => setTab("edit")}>Edit</s-button>
          <s-button variant={tab === "preview" ? "primary" : "secondary"} onClick={() => setTab("preview")}>Preview</s-button>
        </s-stack>
      </s-section>

      {tab === "edit" ? (
      <>
      {r.remaining.length || r.issues.length || r.reviewed?.length ? (
        <s-section heading="Things to check">
          <s-stack direction="block" gap="base">
            {r.remaining.length ? (
              <s-text color="subdued">
                If one of these is actually true for your product, choose "This is correct" and it won't be flagged again. You're confirming it's true. Choose "Remove sentence" to take it out of the article. "Ignore" keeps it in the article exactly as it is.
                {dirty ? " Save your changes first to use these buttons." : ""}
              </s-text>
            ) : null}
            {r.remaining.some((p) => /^copies an earlier/.test(p.problem)) && !dirty ? (
              <s-stack direction="inline">
                <s-button
                  {...(saving ? { loading: true } : {})}
                  onClick={() => fetcher.submit({ intent: "dedupe" }, { method: "POST" })}
                >
                  Remove copied sentences
                </s-button>
              </s-stack>
            ) : null}
            {r.remaining.map((p, i) => (
              <s-stack key={"p" + i} direction="block" gap="small-300">
                <s-paragraph>
                  <strong>"{p.text.replace(/\*\*/g, "").slice(0, 140)}"</strong> — {p.problem}
                </s-paragraph>
                <s-stack direction="inline" gap="small">
                  <s-button
                    {...(dirty || reviewF.state !== "idle" ? { disabled: true } : {})}
                    onClick={() => reviewF.submit({ intent: "review", decision: "accepted", text: p.text }, { method: "POST" })}
                  >
                    This is correct
                  </s-button>
                  <s-button
                    variant="tertiary"
                    {...(dirty || reviewF.state !== "idle" ? { disabled: true } : {})}
                    onClick={() => reviewF.submit({ intent: "review", decision: "ignored", text: p.text }, { method: "POST" })}
                  >
                    Ignore
                  </s-button>
                  <s-button
                    variant="tertiary"
                    tone="critical"
                    {...(dirty || reviewF.state !== "idle" ? { disabled: true } : {})}
                    onClick={() => reviewF.submit({ intent: "review", decision: "removed", text: p.text }, { method: "POST" })}
                  >
                    Remove sentence
                  </s-button>
                </s-stack>
              </s-stack>
            ))}
            {r.issues.map((i, n) => (
              <s-text key={"i" + n}>{i}</s-text>
            ))}
            {r.reviewed?.length ? (
              <s-stack direction="block" gap="small-300">
                <s-text color="subdued"><strong>Checked by you</strong></s-text>
                {r.reviewed.map((v, n) => (
                  <s-paragraph key={"v" + n} color="subdued">
                    {v.decision === "accepted" ? "Confirmed correct" : v.decision === "removed" ? "Removed" : "Ignored (kept in the article)"} {v.remembered ? "from an earlier decision" : `by ${v.by} on ${new Date(v.at).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" })}`}: "{v.text.replace(/\*\*/g, "").slice(0, 120)}"
                  </s-paragraph>
                ))}
              </s-stack>
            ) : null}
          </s-stack>
        </s-section>
      ) : null}

      <s-section heading="Article">
        <s-stack direction="block" gap="base">
          <s-text-field label="Heading (H1)" value={draft.h1} onInput={(e) => set("h1", val(e as unknown as Event))} />
          <s-text-area
            label="TL;DR"
            rows={3}
            value={draft.tldr}
            onInput={(e) => set("tldr", val(e as unknown as Event))}
          />
          <div>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>Body</div>
            <BodyEditor
              key={`body-${resetKey}`}
              html={draft.body_html ?? renderMarkdown(draft.body_markdown, `/products/${handle}`)}
              productUrl={`/products/${handle}`}
              onChange={(h, md) => setDraft((d) => ({ ...d, body_html: h, body_markdown: md }))}
            />
          </div>
        </s-stack>
      </s-section>

      <s-section heading="Frequently asked questions">
        <s-stack direction="block" gap="base">
          {draft.faq.map((f, i) => (
            <s-box key={i} padding="base" borderWidth="base" borderRadius="base">
              <s-stack direction="block" gap="small">
                <s-text-field
                  label="Question"
                  value={f.q}
                  onInput={(e) => {
                    const v = val(e as unknown as Event);
                    set("faq", draft.faq.map((x, n) => (n === i ? { ...x, q: v } : x)));
                  }}
                />
                <s-text-area
                  label="Answer"
                  rows={3}
                  value={f.a}
                  onInput={(e) => {
                    const v = val(e as unknown as Event);
                    set("faq", draft.faq.map((x, n) => (n === i ? { ...x, a: v } : x)));
                  }}
                />
              </s-stack>
            </s-box>
          ))}
        </s-stack>
      </s-section>

      <s-section heading="Excerpt">
        <s-stack direction="block" gap="small">
          <s-text-area
            label="Excerpt (shown on your blog's listing page)"
            rows={3}
            value={draft.excerpt ?? ""}
            onInput={(e) => set("excerpt", val(e as unknown as Event))}
          />
          <s-text color="subdued">Shown on your blog's listing page. This is separate from the search description below.</s-text>
        </s-stack>
      </s-section>

      <s-section heading="Search engine listing">
        <s-stack direction="block" gap="base">
          <s-text-field
            label={`Title tag (${draft.title_tag.length}/60)`}
            value={draft.title_tag}
            onInput={(e) => set("title_tag", val(e as unknown as Event))}
          />
          <s-text-area
            label={`Meta description (${draft.meta_description.length}/155)`}
            rows={2}
            value={draft.meta_description}
            onInput={(e) => set("meta_description", val(e as unknown as Event))}
          />
          <s-text-field
            label="URL handle"
            value={draft.handle}
            onInput={(e) => set("handle", val(e as unknown as Event))}
          />
        </s-stack>
      </s-section>

      {draft.missing_info_for_merchant?.length ? (
        <s-section heading="Facts that would make this article better">
          <s-stack direction="block" gap="base">
            <s-unordered-list>
              {draft.missing_info_for_merchant.map((m, i) => (
                <s-list-item key={i}>{m}</s-list-item>
              ))}
            </s-unordered-list>
            <s-text color="subdued">
              Know any of these? Add them and we'll write a new version that includes them. This article stays in your
              Articles list.
            </s-text>
            <s-stack direction="inline">
              <s-button onClick={() => fetcher.submit({ intent: "refine" }, { method: "POST" })}>
                Add details and write a new version
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      ) : null}

      <s-section heading="Email and social copy">
        <s-stack direction="block" gap="base">
          <s-text color="subdued">
            {articleUrl
              ? "Linked words show underlined. The link follows your URL handle and blog, and only works once the article is published. Copy keeps the hyperlinks when you paste into an email editor."
              : "The article link couldn't be worked out, so a placeholder is used."}
          </s-text>
          <s-text-field
            label="Email subject"
            value={draft.email_subject ?? ""}
            onInput={(e) => set("email_subject", val(e as unknown as Event))}
          />
          <s-stack direction="inline">
            <s-button onClick={() => copy(draft.email_subject ?? "")}>Copy subject</s-button>
          </s-stack>
          <RichCopy
            key={`email-${plannedUrl}-${resetKey}`}
            label="Email body"
            rows={8}
            url={plannedUrl}
            value={shown(draft.email_body)}
            onChange={(t) => set("email_body", stored(t))}
          />
          <s-stack direction="inline">
            <s-button onClick={() => copy(draft.email_body ?? "")}>Copy email body</s-button>
          </s-stack>
          <RichCopy
            key={`social-${plannedUrl}-${resetKey}`}
            label="Social post"
            rows={4}
            url={plannedUrl}
            value={shown(draft.social_post)}
            onChange={(t) => set("social_post", stored(t))}
          />
          <s-stack direction="inline">
            <s-button onClick={() => copy(draft.social_post ?? "")}>Copy social post</s-button>
          </s-stack>
        </s-stack>
      </s-section>
      </>
      ) : (
      <>
      <s-section heading="Preview">
        <s-stack direction="block" gap="base">
          <s-text color="subdued">
            An approximate preview with neutral styling. Your theme controls fonts and spacing on your store. For the
            exact look, send it as a draft and use Preview in Shopify.
          </s-text>
          <div style={{ background: "#fff", border: "1px solid #e3e3e3", borderRadius: 12, padding: "32px 24px" }}>
            <div style={{ maxWidth: 720, margin: "0 auto", lineHeight: 1.65 }}>
              {img?.url ? (
                <img src={img.url} alt={img.alt} style={{ width: "100%", maxHeight: 380, objectFit: "cover", borderRadius: 8, marginBottom: 24 }} />
              ) : null}
              <h1 style={{ fontSize: 32, lineHeight: 1.2, margin: "0 0 8px" }}>{draft.h1}</h1>
              <p style={{ margin: "0 0 24px", color: "#6a6a6a", fontSize: 14 }}>
                {author ? `By ${author} · ` : ""}{new Date().toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" })}
              </p>
              <div dangerouslySetInnerHTML={{ __html: safeHtml(buildBodyHtml(draft, handle, toc, tldrStyle)) }} />
            </div>
          </div>
        </s-stack>
      </s-section>

      </>
      )}

      {r.edited && !dirty ? (
        <s-banner tone="info" heading="Your edits are saved">
          We re-run our format checks after you save, but we don't fact-check your own changes.
        </s-banner>
      ) : null}

      <s-section slot="aside">
        <s-text color="subdued">
          {r.seconds ? `Written in ${r.seconds} seconds · ` : ""}{score.words.toLocaleString()} words
        </s-text>
      </s-section>

      <s-section slot="aside" heading="Article score">
        <ScoreCard score={score} liveUrl={sent?.published ? sent.url : null} />
      </s-section>

      <s-section slot="aside" heading="Send to your Shopify blog">
        {sent ? (
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small" alignItems="center">
              <s-badge tone={sent.published ? "success" : "info"}>{sent.published ? (sent.scheduledFor && new Date(sent.scheduledFor).getTime() > Date.now() ? "Scheduled" : "Published") : "Draft"}</s-badge>
              <s-text>
                {sent.published ? (sent.scheduledFor && new Date(sent.scheduledFor).getTime() > Date.now() ? `Shopify will publish this article on ${new Date(sent.scheduledFor).toLocaleString("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}.` : "This article is live on your blog.") : "This article is saved as a draft in your blog."}
              </s-text>
            </s-stack>
            <s-stack direction="inline" gap="small">
              <s-button href={adminUrl} target="_blank">Open in Shopify</s-button>
              {sent.url ? <s-button href={sent.url} target="_blank">View on your store</s-button> : null}
              <s-button
                {...(sending ? { loading: true } : {})}
                {...(dirty ? { disabled: true } : {})}
                onClick={() => sendF.submit({ intent: "update", mode: sent.published ? "live" : "draft" }, { method: "POST" })}
              >
                Update in Shopify with my latest edits
              </s-button>
            </s-stack>
            {!sent.published ? (
              <s-button
                variant="primary"
                {...(sending ? { loading: true } : {})}
                {...(dirty ? { disabled: true } : {})}
                onClick={() => {
                  if (!window.confirm("Publish this article to your store's blog now? Anyone will be able to read it.")) return;
                  sendF.submit({ intent: "update", mode: "live" }, { method: "POST" });
                }}
              >
                Publish now
              </s-button>
            ) : null}
            {!sent.published && dueText ? (
              <s-text color="subdued">{dueFuture ? `Due to be published: ${dueText}` : `Was due to be published: ${dueText}`}</s-text>
            ) : null}
            {dirty ? <s-text color="subdued">Save your changes first, then update Shopify.</s-text> : null}
          </s-stack>
        ) : (
          <s-stack direction="block" gap="base">
            <s-paragraph>
              {publishMode === "draft"
                ? "Your settings send articles to Shopify as drafts, so nothing goes live until you publish it."
                : "Your settings publish articles straight away."}
            </s-paragraph>
            <s-stack direction="inline" gap="small">
              <s-button
                variant="primary"
                {...(sending ? { loading: true } : {})}
                {...(dirty ? { disabled: true } : {})}
                onClick={() => send(publishMode)}
              >
                {publishMode === "draft" ? "Save as draft in Shopify" : "Publish to my blog"}
              </s-button>
              <s-button {...(sending ? { disabled: true } : {})} {...(dirty ? { disabled: true } : {})} onClick={() => send(publishMode === "draft" ? "live" : "draft")}>
                {publishMode === "draft" ? "Publish now instead" : "Save as draft instead"}
              </s-button>
            </s-stack>
            {dirty ? <s-text color="subdued">Save your changes first, then send.</s-text> : null}
            {!img?.url ? <s-text color="subdued">Reminder: this article has no featured image yet (see "Featured image" below).</s-text> : null}
          </s-stack>
        )}
      </s-section>

      <s-section slot="aside" heading="Featured image">
        <s-stack direction="block" gap="base">
          {img?.url ? (
            <div style={{ position: "relative" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <s-text><strong>Image</strong></s-text>
                <div style={{ position: "relative" }}>
                  <button
                    type="button"
                    onClick={() => setImgMenu((o) => !o)}
                    style={{ padding: "6px 12px", border: 0, borderRadius: 999, background: "#e3e3e3", cursor: "pointer", fontSize: 14, fontWeight: 550 }}
                  >
                    Edit ▾
                  </button>
                  {imgMenu ? (
                    <div
                      style={{ position: "absolute", right: 0, top: 38, zIndex: 20, minWidth: 190, padding: 6, background: "#fff", borderRadius: 12, boxShadow: "0 4px 18px rgba(0,0,0,.18)" }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setImgMenu(false);
                          void picker.pick();
                        }}
                        style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 12px", border: 0, background: "transparent", borderRadius: 8, cursor: "pointer", fontSize: 15 }}
                      >
                        Change image
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setImgMenu(false);
                          set("featured_image", undefined);
                        }}
                        style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 12px", border: 0, background: "transparent", borderRadius: 8, cursor: "pointer", fontSize: 15, color: "#c70a24" }}
                      >
                        Remove
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
              <img src={img.url} alt={img.alt} style={{ width: "100%", maxHeight: 280, borderRadius: 8, objectFit: "cover", display: "block", border: "1px solid #e3e3e3" }} />
            </div>
          ) : (
            <s-stack direction="block" gap="small">
              <s-banner tone="warning" heading="This article has no featured image yet">
                Articles with a picture look better on your blog and when shared.
              </s-banner>
              <s-stack direction="inline">
                <s-button onClick={() => void picker.pick()} {...(picker.busy ? { loading: true } : {})}>Add image</s-button>
              </s-stack>
              {images.length ? (
                <s-stack direction="block" gap="small">
                  <s-text color="subdued">Or use one of this product's photos</s-text>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {images.map((im) => (
                      <button
                        key={im.url}
                        type="button"
                        onClick={() => set("featured_image", { url: im.url, alt: im.alt || productTitle })}
                        style={{ padding: 2, border: "1px solid #c9c9c9", borderRadius: 8, background: "#fff", cursor: "pointer" }}
                      >
                        <img src={im.url} alt={im.alt || productTitle} style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 6, display: "block" }} />
                      </button>
                    ))}
                  </div>
                </s-stack>
              ) : null}
            </s-stack>
          )}
          {picker.error ? <s-banner tone="critical">{picker.error}</s-banner> : null}
          {(() => {
            // Older drafts sometimes hold just the placeholder word ("hero"): only show a real, descriptive idea.
            const ideas = (draft.image_prompts ?? []).filter((x) => x && x.trim().split(/\s+/).length >= 4);
            return (
              <s-stack direction="block" gap="small-300">
                <s-paragraph><strong>Need a new picture?</strong></s-paragraph>
                {ideas.map((idea, i) => (
                  <s-paragraph key={i} color="subdued">{i === 0 ? "Hero idea" : "In-use idea"}: {idea}</s-paragraph>
                ))}
                <s-paragraph color="subdued">Suggested size: 1200 × 800 pixels (3:2, landscape), under 3 MB. Some themes crop the edges, so keep the main subject near the centre.</s-paragraph>
              </s-stack>
            );
          })()}
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Organization">
        <s-stack direction="block" gap="base">
          <s-text-field label="Author" value={org.author} onInput={(e) => setOrg("author", val(e as unknown as Event))} />
          {blogs.length ? (
            <s-select label="Blog" value={org.blogId} onChange={(e) => setOrg("blogId", val(e as unknown as Event))}>
              {blogs.map((b) => (
                <s-option key={b.id} value={b.id}>{b.title}</s-option>
              ))}
            </s-select>
          ) : (
            <s-text color="subdued">No blog found, so we'll create one called "News" when you send.</s-text>
          )}
          <s-text-field
            label="Tags"
            details="Separate tags with commas."
            value={org.tags}
            onInput={(e) => setOrg("tags", val(e as unknown as Event))}
          />
          <s-text-field
            label="Theme template"
            details="Leave blank for your theme's default blog post. Otherwise enter the template name, for example: recipe."
            value={org.templateSuffix}
            onInput={(e) => setOrg("templateSuffix", val(e as unknown as Event))}
          />
          {sent ? <s-text color="subdued">After sending, use "Update in Shopify" to apply changes here.</s-text> : null}
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="How did we do?">
        <Thumbs context={`article:${articleId}`} question="Happy with this article?" />
      </s-section>

    </s-page>
  );
}

export default function ArticlePage() {
  const { article, dueText, dueFuture, handle, backHref, productTitle, publishMode, store, images, tldrStyle, toc, author, blogs, domain, orgDefaults, keyword } = useLoaderData<typeof loader>();
  const { revalidate, state } = useRevalidator();

  useEffect(() => {
    if (article.state !== "writing") return;
    const t = setInterval(() => {
      if (state === "idle") revalidate();
    }, 3000);
    return () => clearInterval(t);
  }, [article.state, state, revalidate]);

  const back = backHref;
  const r = article.result;

  if (article.state === "writing") {
    return (
      <s-page heading="Writing your article">
        <s-link slot="breadcrumb-actions" href={back}>{productTitle || "Product"}</s-link>
        <s-section>
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-spinner accessibilityLabel="Working" />
              <s-heading>{article.stage}…</s-heading>
            </s-stack>
            <s-paragraph>
              "{article.angle.working_title}". Every sentence is checked against your product facts, and anything we
              can't support is rewritten or removed. This usually takes one to two minutes. You can stay on this page.
            </s-paragraph>
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  if (article.state === "failed" || !r) {
    return (
      <s-page heading="We couldn't write the article">
        <s-link slot="breadcrumb-actions" href={back}>{productTitle || "Product"}</s-link>
        <s-banner tone="critical" heading="Something went wrong">{article.error ?? "Please try again."}</s-banner>
        <s-section>
          <s-button href={back}>Back to the product</s-button>
        </s-section>
      </s-page>
    );
  }

  const url = handle ? `/products/${handle}` : "#";
  return <ArticleReview key={JSON.stringify(r)} articleId={article.id} r={r} back={back} productTitle={productTitle} url={url} publishMode={publishMode} dueText={dueText} dueFuture={dueFuture} store={store} images={images} tldrStyle={tldrStyle} toc={toc} author={author} handle={handle} blogs={blogs} domain={domain} orgDefaults={orgDefaults} keyword={keyword} />;
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
