import { TurnItemId, type AssetResource, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FileIcon, ImageIcon, MusicIcon, RotateCwIcon, VideoIcon } from "lucide-react";
import { useState } from "react";
import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { AudioPreview } from "../files/AudioPreview";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import { Button, InlineButton } from "../ui/button";
import {
  evidenceView,
  isSafeRelativePath,
  type DesignEvidence,
  type EvidenceKind,
} from "./designEvidence.logic";

function resourceOf(evidence: DesignEvidence, thread: ScopedThreadRef): AssetResource | null {
  const { source } = evidence;
  if (source._tag === "url") return null;
  if (source._tag === "output-image") {
    return {
      _tag: "tool-output-image",
      threadId: thread.threadId,
      itemId: TurnItemId.make(source.itemId),
      index: source.index,
    };
  }
  return {
    _tag: "media-file",
    threadId: thread.threadId,
    path: source.path,
    // Written relative to the owner's workspace, so only that host's file is meant.
    ...(isSafeRelativePath(source.path) ? { hostOnly: true as const } : {}),
  };
}

function KindIcon({ kind }: { kind: EvidenceKind }) {
  const Icon =
    kind === "video"
      ? VideoIcon
      : kind === "audio"
        ? MusicIcon
        : kind === "image"
          ? ImageIcon
          : FileIcon;
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

/** Loads a file the card or the tool already shared, and plays or shows it. Never autoplays. */
function SharedMedia({ evidence, thread }: { evidence: DesignEvidence; thread: ScopedThreadRef }) {
  const gt = useGT();
  const resource = resourceOf(evidence, thread);
  const state = useAssetUrlState(thread.environmentId, resource);
  const refresh = useAssetUrlRefresh(thread.environmentId, resource);
  const [audioFailed, setAudioFailed] = useState(false);
  const direct = evidence.source._tag === "url" ? evidence.source.url : null;
  const src = direct ?? (state._tag === "Success" ? state.url : null);
  const failed = direct === null && state._tag === "Failure";
  const revision = state._tag === "Success" ? (state.fileRevision ?? null) : null;
  const label = evidence.label || evidence.name;
  if (evidence.kind === "video") {
    return (
      <MediaVideoPlayer
        src={src}
        label={label}
        sourceFailed={failed}
        revision={revision}
        preload="metadata"
        {...(direct === null ? {} : { originalUrl: direct })}
        onRetry={async () => {
          await refresh();
        }}
        className="w-full"
        videoClassName="max-h-[52vh] rounded-lg"
      />
    );
  }
  if (evidence.kind === "audio") {
    if (src === null || audioFailed || failed) {
      return (
        <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          {failed || audioFailed ? <T>Sound unavailable</T> : <T>Loading sound…</T>}
          {failed || audioFailed ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setAudioFailed(false);
                void refresh();
              }}
            >
              <RotateCwIcon aria-hidden />
              <T>Retry</T>
            </Button>
          ) : null}
        </div>
      );
    }
    return (
      <AudioPreview
        src={src}
        name={label}
        revision={revision}
        onError={() => setAudioFailed(true)}
      />
    );
  }
  return src !== null ? (
    <a href={src} target="_blank" rel="noopener noreferrer" className="block">
      <img
        src={src}
        alt={label}
        draggable={false}
        className="block max-h-[52vh] w-full rounded-lg bg-muted/40 object-contain"
      />
    </a>
  ) : (
    <span
      role="img"
      aria-label={label || gt`Picture`}
      className="flex aspect-video w-full items-center justify-center rounded-lg bg-muted/40"
    >
      <ImageIcon aria-hidden className="size-5 text-muted-foreground/60" />
    </span>
  );
}

function EvidenceItem({
  evidence,
  thread,
  heading,
}: {
  evidence: DesignEvidence;
  thread: ScopedThreadRef;
  heading?: string | undefined;
}) {
  const navigate = useNavigate();
  const [previewing, setPreviewing] = useState(false);
  const playable = evidence.kind !== "report" && evidence.kind !== "note";
  const loads = evidence.trust === "shared" || (previewing && evidence.trust === "candidate");
  return (
    <figure data-design-evidence={evidence.kind} className="flex min-w-0 flex-col gap-1.5">
      <figcaption className="flex min-w-0 items-center gap-1.5 text-xs">
        <KindIcon kind={evidence.kind} />
        {heading ? <span className="font-medium">{heading}</span> : null}
        <span className="truncate text-muted-foreground">{evidence.label || evidence.name}</span>
        <span className="flex-1" />
        {!loads && playable && evidence.trust === "candidate" ? (
          <Button
            size="xs"
            variant="outline"
            data-design-evidence-preview=""
            onClick={() => setPreviewing(true)}
          >
            <T>Preview</T>
          </Button>
        ) : null}
        {!loads ? (
          <InlineButton
            tone="muted"
            data-design-evidence-source=""
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(thread),
              })
            }
          >
            <T>View source</T>
          </InlineButton>
        ) : null}
      </figcaption>
      {loads && playable ? <SharedMedia evidence={evidence} thread={thread} /> : null}
    </figure>
  );
}

/**
 * The clips, sounds and pictures a decision is judged by: two lead items and one before/after
 * pair in view, the rest behind More evidence. Media keys never answer the card.
 */
export function DesignEvidenceBlock({
  evidence,
  thread,
  narrow,
}: {
  evidence: ReadonlyArray<DesignEvidence>;
  thread: ScopedThreadRef;
  narrow: boolean;
}) {
  const gt = useGT();
  const [showMore, setShowMore] = useState(false);
  if (evidence.length === 0) return null;
  const view = evidenceView(evidence);
  const shown = view.lead.length + (view.pair ? 1 : 0);
  return (
    <section
      data-design-media=""
      aria-label={gt`Evidence`}
      className="flex shrink-0 flex-col gap-3 rounded-xl border border-border bg-card p-3"
    >
      {view.lead.length > 0 ? (
        <div className={cn("grid gap-3", view.lead.length > 1 && !narrow && "grid-cols-2")}>
          {view.lead.map((each) => (
            <EvidenceItem key={each.key} evidence={each} thread={thread} />
          ))}
        </div>
      ) : null}
      {view.pair ? (
        <div data-design-evidence-pair="" className={cn("grid gap-3", !narrow && "grid-cols-2")}>
          <EvidenceItem evidence={view.pair[0]} thread={thread} heading={gt`Before`} />
          <EvidenceItem evidence={view.pair[1]} thread={thread} heading={gt`After`} />
        </div>
      ) : null}
      {view.more.length > 0 ? (
        <div className="flex flex-col gap-2">
          {shown > 0 ? (
            <div className="text-xs">
              <InlineButton
                tone="muted"
                aria-expanded={showMore}
                data-design-more-evidence=""
                onClick={() => setShowMore((open) => !open)}
              >
                {showMore ? (
                  <T>Hide more evidence</T>
                ) : (
                  gt`More evidence (${{ count: view.more.length }})`
                )}
              </InlineButton>
            </div>
          ) : null}
          {showMore || shown === 0
            ? view.more.map((each) => (
                <EvidenceItem key={each.key} evidence={each} thread={thread} />
              ))
            : null}
        </div>
      ) : null}
    </section>
  );
}
