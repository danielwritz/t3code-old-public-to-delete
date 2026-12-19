import { T } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { InlineButton } from "../ui/button";
import { noteBrief } from "./designEvidence.logic";

/**
 * A dense decision note opens as its first two whole sentences and its warnings, with the full
 * note one click away. Short notes and one-way notes render as written. Only one copy is ever on screen.
 */
export function CardNote({
  body,
  className,
  briefClassName,
  toggleClassName,
  renderFull,
  renderLinks,
  oneWay = false,
}: {
  body: string;
  className?: string | undefined;
  briefClassName?: string | undefined;
  toggleClassName?: string | undefined;
  /** `opened` is true when a dense note was opened from its brief. */
  renderFull: (body: string, opened: boolean) => ReactNode;
  /** Renders the note's own links, joined as one markdown line. */
  renderLinks: (markdown: string) => ReactNode;
  /** A one-way card's warnings and drafts take many shapes, so its note is never shortened. */
  oneWay?: boolean | undefined;
}) {
  const [expandedBody, setExpandedBody] = useState<string | null>(null);
  const brief = oneWay ? null : noteBrief(body);
  if (brief === null) return <>{renderFull(body, false)}</>;
  const expanded = expandedBody === body;
  return (
    <div data-design-card-note className={cn("flex min-w-0 flex-col gap-1", className)}>
      {expanded ? (
        renderFull(body, true)
      ) : (
        <div data-design-card-brief className={cn("flex min-w-0 flex-col gap-1", briefClassName)}>
          <p className="text-foreground/90">{brief.lead}</p>
          {brief.warnings.map((warning) => (
            <p
              key={warning}
              className="inline-flex items-start gap-1.5 font-medium text-warning-foreground"
            >
              <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>{warning}</span>
            </p>
          ))}
          {brief.links.length > 0 ? renderLinks(brief.links.join(" · ")) : null}
        </div>
      )}
      <div className={cn("flex items-center text-xs", toggleClassName)}>
        <InlineButton
          tone="muted"
          aria-expanded={expanded}
          data-design-card-body-toggle=""
          onClick={(event) => {
            event.stopPropagation();
            setExpandedBody(expanded ? null : body);
          }}
        >
          {expanded ? <T>Show less</T> : <T>Show full note</T>}
        </InlineButton>
      </div>
    </div>
  );
}
