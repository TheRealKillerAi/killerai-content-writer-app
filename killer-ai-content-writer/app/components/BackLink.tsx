import type { ReactNode } from "react";
import { useNavigate } from "react-router";

/** The page's back link. Goes to the page the merchant just came from; the fixed address is only used when there is nothing to go back to (opened directly or in a new tab). */
export function BackLink({ href, children }: { href: string; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <s-link
      slot="breadcrumb-actions"
      href={href}
      onClick={(e: { preventDefault: () => void }) => {
        const idx = typeof window !== "undefined" ? (window.history.state as { idx?: number } | null)?.idx : 0;
        if (typeof idx === "number" && idx > 0) {
          e.preventDefault();
          navigate(-1);
        }
      }}
    >
      {children}
    </s-link>
  );
}
