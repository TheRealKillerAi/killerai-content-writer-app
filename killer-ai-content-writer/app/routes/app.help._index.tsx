import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { HELP_TOPICS } from "../lib/help";
import { BackLink } from "../components/BackLink";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export default function Help() {
  return (
    <s-page heading="Help">
      <BackLink href="/app">Home</BackLink>
      <s-section>
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(260px, 1fr))" gap="base">
          {HELP_TOPICS.map((t) => (
            <s-box key={t.slug} padding="base" borderWidth="base" borderRadius="base">
              <s-stack direction="block" gap="small">
                <s-heading>{t.title}</s-heading>
                <s-paragraph>{t.summary}</s-paragraph>
                <s-stack direction="inline">
                  <s-button href={`/app/help/${t.slug}`}>Read</s-button>
                </s-stack>
              </s-stack>
            </s-box>
          ))}
        </s-grid>
      </s-section>
      <s-section>
        <s-stack direction="block" gap="small">
          <s-text color="subdued">
            Need something else? Email <s-link href="mailto:support@killerai.co">support@killerai.co</s-link> or send
            feedback below.
          </s-text>
          <s-stack direction="inline">
            <s-button variant="primary" href="/app/feedback?from=help">Send feedback</s-button>
          </s-stack>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
