import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  DECISION_BRIEF_VERSION,
  EnvironmentId,
  validateDecisionBrief,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  buildDeterministicBrief,
  collectDecisionEvidence,
  renderBriefFromSelection,
  stripHtmlToInertText,
  validateAndResolveArtifactPath,
} from "./decisionBriefCollector.ts";
import {
  DecisionBrief,
  decisionBriefRouteLayer,
  handleDecisionBriefRequest,
} from "./decisionBriefHttp.ts";
import {
  COLLECTOR_MAX_FILES,
  COLLECTOR_MAX_ITEMS,
  COLLECTOR_MAX_MESSAGES,
  COLLECTOR_MAX_REPORT_FILE_BYTES,
  COLLECTOR_MAX_TEXT_BYTES,
  DECISION_BRIEF_ROUTE_PATH,
  parseDecisionBriefRequest,
  type CollectedDecisionBundle,
  type DecisionBriefSnapshot,
} from "./decisionBriefSchema.ts";
import { createDecisionBriefService } from "./decisionBriefService.ts";

const POSIX_ROOT = "/workspace/porch-lamp";
const WIN_ROOT = "D:\\workspace\\porch-lamp";

function makeSailboatSnapshot(overrides?: Partial<DecisionBriefSnapshot>): DecisionBriefSnapshot {
  return {
    environmentId: "env-workshop",
    decisionKey: "env-workshop\u0000thread-sail\u0000run-1\u0000req-1\u0000q1",
    revision: "rev7",
    authorized: true,
    askedAt: 2_000,
    approvedRoots: [POSIX_ROOT],
    card: {
      itemId: "ask1",
      question: "Choose how far to roll out the sailboat edit.",
      body: "Both test clips are ready for review. Please pick the next rollout step.",
      options: [
        { label: "All remaining", description: "Apply the edit to all 18 videos." },
        { label: "One more test", description: "Edit one video and pause for review." },
      ],
      links: [
        { path: "clips/pilot-2.mp4", label: "Pilot 2", revision: "r2" },
        { path: "clips/pilot-3.mp4", label: "Pilot 3", revision: "r3" },
        {
          path: "stills/before.png",
          label: "Before",
          pair: "sail",
          role: "before",
          revision: "r4",
        },
        {
          path: "stills/after.png",
          label: "After",
          pair: "sail",
          role: "after",
          revision: "r5",
        },
      ],
    },
    items: [
      {
        id: "job4",
        type: "tool",
        status: "completed",
        outputLines: [
          { line: 3, text: "2 pilots ready" },
          { line: 4, text: "18 remaining" },
        ],
        command: "ffmpeg -i /secret/raw.mov out.mp4",
        diff: "--- a/secret\n+++ b/secret",
        reasoning: "hidden internal thought",
      },
    ],
    messages: [
      { id: "m1", role: "assistant", text: "Finished rendering pilot clips for sailboat review." },
      {
        id: "m2",
        role: "assistant",
        text: "Draft email to vendor with pricing terms",
        isDraft: true,
      },
    ],
    ...overrides,
  };
}

describe("validateAndResolveArtifactPath containment guard", () => {
  it("accepts safe relative and canonical paths under POSIX and Windows approved roots", async () => {
    const posixOk = await validateAndResolveArtifactPath("clips/garden.mp4", [POSIX_ROOT], {
      stat: () => ({ isFile: true, nlink: 1, revision: "rev-file-1" }),
    });
    expect(posixOk.ok).toBe(true);
    if (posixOk.ok) {
      expect(posixOk.canonicalPath).toBe("/workspace/porch-lamp/clips/garden.mp4");
      expect(posixOk.kind).toBe("video");
      expect(posixOk.revision).toBe("rev-file-1");
    }

    const winOk = await validateAndResolveArtifactPath(
      "D:\\workspace\\porch-lamp\\audio\\bell.wav",
      [WIN_ROOT],
    );
    expect(winOk.ok).toBe(true);
    if (winOk.ok) {
      expect(winOk.canonicalPath).toBe("D:/workspace/porch-lamp/audio/bell.wav");
      expect(winOk.kind).toBe("audio");
    }
  });

  it("rejects traversal, encoded/double-encoded separators, UNC/device paths, ADS, home expansion, prefix trick, and escaping symlinks", async () => {
    const rejectedPaths = [
      "../outside.mp4",
      "clips/../../etc/passwd.png",
      "clips%2f..%2fsecret.png",
      "clips%5csecret.png",
      "clips%252f..%252fsecret.png",
      "%2e%2e/secret.png",
      "\\\\fileserver\\share\\garden.mp4",
      "//fileserver/share/garden.mp4",
      "\\\\?\\D:\\workspace\\porch-lamp\\garden.mp4",
      "\\\\.\\pipe\\garden.mp4",
      "D:\\workspace\\porch-lamp\\clips\\garden.mp4:Zone.Identifier",
      "clips/CON.png",
      "clips/NUL.mp4",
      "~/clips/garden.mp4",
      "~alice/clips/garden.mp4",
      "D:relative.mp4",
      "/workspace/porch-lamp-evil/garden.mp4",
      "/workspace/porch-lamp",
      "clips/script.sh",
      "clips/.env",
      "clips/file\u0000.png",
    ];

    for (const candidate of rejectedPaths) {
      const res = await validateAndResolveArtifactPath(candidate, [POSIX_ROOT, WIN_ROOT]);
      expect(res.ok, `expected rejection for: ${candidate}`).toBe(false);
    }

    // Escaping symlink / junction via realpath
    const symlinkEscape = await validateAndResolveArtifactPath("clips/link.mp4", [POSIX_ROOT], {
      realpath: () => "/etc/shadow.mp4",
    });
    expect(symlinkEscape.ok).toBe(false);

    // Non-regular file & ambiguous hard link
    const directoryCheck = await validateAndResolveArtifactPath("clips/sub.png", [POSIX_ROOT], {
      stat: () => ({ isFile: false }),
    });
    expect(directoryCheck.ok).toBe(false);

    const hardLinkCheck = await validateAndResolveArtifactPath("clips/hard.png", [POSIX_ROOT], {
      stat: () => ({ isFile: true, nlink: 2 }),
    });
    expect(hardLinkCheck.ok).toBe(false);
  });
});

describe("collectDecisionEvidence bounds, privacy, and 1-hop child rules", () => {
  it("enforces hard caps: 32 items, 8 messages, 12 files, 16 KiB total text, and 2 KiB per report file", async () => {
    const manyItems = Array.from({ length: 50 }, (_, i) => ({
      id: `item-${i}`,
      type: "tool",
      status: "completed" as const,
      path: `clips/clip-${i}.mp4`,
      outputLines: [{ line: 1, text: `Fence board batch ${i} inspected cleanly.` }],
    }));
    const manyMessages = Array.from({ length: 20 }, (_, i) => ({
      id: `msg-${i}`,
      role: "assistant" as const,
      text: `Garden shed status note ${i} ${"z".repeat(120)}.`,
    }));

    const hugeReport = `<html><head><script>alert("xss")</script></head><body><p>Launch summary: ${"porch ".repeat(1000)}</p></body></html>`;
    let seenMaxBytes = 0;

    const result = await collectDecisionEvidence(
      makeSailboatSnapshot({
        card: {
          itemId: "ask-cap",
          question: "Approve porch fence build?",
          options: [{ label: "Approve" }, { label: "Wait" }],
          links: [{ path: "reports/launch-plan.html", label: "Launch plan" }],
        },
        items: manyItems,
        messages: manyMessages,
      }),
      {
        readReportFile: (_canonical, maxBytes) => {
          seenMaxBytes = maxBytes;
          return hugeReport;
        },
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(seenMaxBytes).toBe(COLLECTOR_MAX_REPORT_FILE_BYTES);
    expect(result.bundle.stats.itemCount).toBeLessThanOrEqual(COLLECTOR_MAX_ITEMS);
    expect(result.bundle.stats.messageCount).toBeLessThanOrEqual(COLLECTOR_MAX_MESSAGES);
    expect(result.bundle.stats.fileCount).toBeLessThanOrEqual(COLLECTOR_MAX_FILES);
    expect(result.bundle.stats.textBytes).toBeLessThanOrEqual(COLLECTOR_MAX_TEXT_BYTES);
    expect(result.bundle.stats.truncated).toBe(true);
    // Scripts stripped from HTML report
    expect(stripHtmlToInertText(hugeReport)).not.toContain("alert");
  });

  it("excludes unauthorized snapshots, raw commands/diffs/reasoning/drafts/secrets/omitted output", async () => {
    const denied = await collectDecisionEvidence(makeSailboatSnapshot({ authorized: false }));
    expect(denied.ok).toBe(false);

    const collected = await collectDecisionEvidence(
      makeSailboatSnapshot({
        items: [
          {
            id: "sh1",
            type: "tool",
            status: "completed",
            command: "curl -H 'Authorization: Bearer secret_cmd_tok_123456'",
            diff: "+SECRET_DIFF_MARKER",
            reasoning: "SECRET_REASONING_MARKER",
            outputLines: [
              {
                line: 2,
                text: "Rendered /Users/alex/porch/lamp.mp4 with token sk-ant-secretvalue12345678",
              },
            ],
          },
          {
            id: "omitted1",
            type: "tool",
            status: "completed",
            outputOmitted: true,
            outputLines: [{ line: 1, text: "OMITTED_LINE_SHOULD_NOT_APPEAR" }],
          },
          {
            id: "reason1",
            type: "reasoning",
            status: "completed",
            summary: "HIDDEN_REASONING_SUMMARY",
          },
        ],
      }),
    );

    expect(collected.ok).toBe(true);
    if (!collected.ok) return;

    const serialized = JSON.stringify({
      headline: collected.bundle.headlineSpans,
      scope: collected.bundle.scopeSpans,
      facts: collected.bundle.factSpans,
      options: collected.bundle.optionSlots,
    });
    expect(serialized).not.toContain("secret_cmd_tok_123456");
    expect(serialized).not.toContain("SECRET_DIFF_MARKER");
    expect(serialized).not.toContain("SECRET_REASONING_MARKER");
    expect(serialized).not.toContain("sk-ant-secretvalue12345678");
    expect(serialized).not.toContain("/Users/alex/porch/lamp.mp4");
    expect(serialized).not.toContain("OMITTED_LINE_SHOULD_NOT_APPEAR");
    expect(serialized).not.toContain("HIDDEN_REASONING_SUMMARY");
    expect(serialized).not.toContain("Draft email to vendor");
  });

  it("follows one explicitly named authorized child in same env/project and ignores grandchildren or unauthorized/late children", async () => {
    const allowed = await collectDecisionEvidence(
      makeSailboatSnapshot({
        askedAt: 5_000,
        namedChild: {
          threadId: "child-audio",
          environmentId: "env-workshop",
          sameProject: true,
          readerAuthorized: true,
          parentAuthorized: true,
          namedArtifactPath: "audio/bell.wav",
          namedArtifactLabel: "Bell chime",
          publishedResult: {
            id: "pub-1",
            text: "Bell chime normalized to -16 LUFS.",
            createdAt: 4_500,
          },
          childLinks: [
            {
              threadId: "grandchild-blocked",
              environmentId: "env-workshop",
              sameProject: true,
              readerAuthorized: true,
              parentAuthorized: true,
              namedArtifactPath: "audio/grandchild.wav",
              publishedResult: { id: "gpub-1", text: "GRANDCHILD_MUST_NOT_APPEAR" },
            },
          ],
        },
      }),
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.bundle.stats.childHopFollowed).toBe(true);
      expect(allowed.bundle.mediaManifest.some((m) => m.label === "Bell chime")).toBe(true);
      expect(Object.values(allowed.bundle.sources).some((s) => s.threadId === "child-audio")).toBe(
        true,
      );
      expect(allowed.bundle.mediaManifest.some((m) => m.canonicalPath.includes("grandchild"))).toBe(
        false,
      );
      expect(
        allowed.bundle.factSpans.some((f) => f.text.includes("GRANDCHILD_MUST_NOT_APPEAR")),
      ).toBe(false);
    }

    // Negative 1: child access denied
    const deniedChild = await collectDecisionEvidence(
      makeSailboatSnapshot({
        namedChild: {
          threadId: "child-private",
          environmentId: "env-workshop",
          sameProject: true,
          readerAuthorized: false,
          parentAuthorized: true,
          namedArtifactPath: "audio/bell.wav",
        },
      }),
    );
    expect(deniedChild.ok).toBe(true);
    if (deniedChild.ok) {
      expect(deniedChild.bundle.stats.childHopFollowed).toBe(false);
    }

    // Negative 2: cross-environment or post-ask cutoff child
    const lateChild = await collectDecisionEvidence(
      makeSailboatSnapshot({
        askedAt: 2_000,
        namedChild: {
          threadId: "child-late",
          environmentId: "env-workshop",
          sameProject: true,
          readerAuthorized: true,
          parentAuthorized: true,
          publishedResult: { id: "pub-late", text: "Late edit", createdAt: 9_999 },
        },
      }),
    );
    expect(lateChild.ok).toBe(true);
    if (lateChild.ok) {
      expect(lateChild.bundle.stats.childHopFollowed).toBe(false);
    }

    const crossEnvChild = await collectDecisionEvidence(
      makeSailboatSnapshot({
        namedChild: {
          threadId: "child-other-env",
          environmentId: "env-other",
          sameProject: true,
          readerAuthorized: true,
          parentAuthorized: true,
          namedArtifactPath: "audio/bell.wav",
        },
      }),
    );
    expect(crossEnvChild.ok).toBe(true);
    if (crossEnvChild.ok) {
      expect(crossEnvChild.bundle.stats.childHopFollowed).toBe(false);
    }
  });

  it("builds a valid deterministic brief ($0) and renders validated selector replies", async () => {
    const collected = await collectDecisionEvidence(makeSailboatSnapshot());
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;

    const det = buildDeterministicBrief(collected.bundle);
    expect(det.ok).toBe(true);
    if (det.ok) {
      expect(det.brief.version).toBe(DECISION_BRIEF_VERSION);
      expect(det.brief.media).toHaveLength(4);
      expect(det.brief.optionStakes.map((o) => o.label)).toEqual([
        "All remaining",
        "One more test",
      ]);
      expect(validateDecisionBrief(det.brief).ok).toBe(true);
    }

    const rendered = renderBriefFromSelection(collected.bundle, {
      headlineId: collected.bundle.slots.headlineIds[0],
      scopeId: collected.bundle.slots.scopeIds[0] ?? null,
      factIds: collected.bundle.slots.factIds.slice(0, 2),
      mediaIds: collected.bundle.slots.mediaIds,
      stakeIds: [collected.bundle.slots.stakeOptionIds[0]?.[0] ?? null, null],
    });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(rendered.brief.optionStakes[1]).toEqual({
        index: 1,
        label: "One more test",
        text: null,
      });
    }
  });
});

describe("createDecisionBriefService cache, TTL, concurrency, coalescing, revision order, and abort", () => {
  async function makeBundle(
    key: string,
    revision: string,
    env = "env-a",
  ): Promise<CollectedDecisionBundle> {
    const res = await collectDecisionEvidence(
      makeSailboatSnapshot({ environmentId: env, decisionKey: key, revision }),
    );
    if (!res.ok) throw new Error(res.reason);
    return res.bundle;
  }

  it("returns deterministic brief with $0 default selector, caches hits, respects 15m idle TTL, and caps at 128 per env", async () => {
    let clock = 1_000;
    const collect = vi.fn(
      async (req: { environmentId: string; decisionKey: string; revision: string }) =>
        makeBundle(req.decisionKey, req.revision, req.environmentId),
    );
    const service = createDecisionBriefService({
      collect,
      now: () => clock,
      maxEntriesPerEnv: 3,
      idleTtlMs: 15 * 60 * 1000,
    });

    const first = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k1",
      revision: "rev1",
    });
    expect(first.status).toBe("ready");
    expect(collect).toHaveBeenCalledTimes(1);

    // Warm cache hit does not re-collect
    clock += 60_000;
    const second = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k1",
      revision: "rev1",
    });
    expect(second.status).toBe("ready");
    expect(collect).toHaveBeenCalledTimes(1);

    // Idle TTL expiration (>15 min) causes re-collect
    clock += 15 * 60 * 1000;
    const third = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k1",
      revision: "rev1",
    });
    expect(third.status).toBe("ready");
    expect(collect).toHaveBeenCalledTimes(2);

    // Per-env LRU eviction cap (maxEntriesPerEnv = 3)
    await service.getOrPrepare({ environmentId: "env-a", decisionKey: "k2", revision: "rev1" });
    await service.getOrPrepare({ environmentId: "env-a", decisionKey: "k3", revision: "rev1" });
    await service.getOrPrepare({ environmentId: "env-a", decisionKey: "k4", revision: "rev1" });
    expect(service.stats("env-a").cachedEntries).toBe(3);

    // evict(key) removes cache entry across envs
    service.evict("k4");
    expect(service.stats("env-a").cachedEntries).toBe(2);
  });

  it("coalesces 1 in-flight per key+revision and enforces max 2 concurrent jobs per env", async () => {
    const resolvers: Array<() => void> = [];
    const collect = vi.fn(
      (req: { environmentId: string; decisionKey: string; revision: string }) =>
        new Promise<CollectedDecisionBundle>((resolve) => {
          resolvers.push(() => {
            void makeBundle(req.decisionKey, req.revision, req.environmentId).then(resolve);
          });
        }),
    );
    const service = createDecisionBriefService({ collect, maxConcurrentPerEnv: 2 });

    // Two simultaneous requests for same key+revision coalesce into 1 job
    const p1a = service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k1",
      revision: "rev1",
    });
    const p1b = service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k1",
      revision: "rev1",
    });
    const p2 = service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k2",
      revision: "rev1",
    });
    // Third distinct key in same env exceeds max 2 concurrent -> drops to raw immediately
    const p3 = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k3",
      revision: "rev1",
    });
    expect(p3).toEqual({ status: "raw" });
    expect(
      service.getStatus({ environmentId: "env-a", decisionKey: "k1", revision: "rev1" }),
    ).toEqual({
      status: "preparing",
    });
    expect(collect).toHaveBeenCalledTimes(2);

    // Different environment has its own concurrency budget
    const pOtherEnv = service.getOrPrepare({
      environmentId: "env-b",
      decisionKey: "k3",
      revision: "rev1",
    });
    expect(collect).toHaveBeenCalledTimes(3);

    for (const r of resolvers) r();
    const [r1a, r1b, r2, rOther] = await Promise.all([p1a, p1b, p2, pOtherEnv]);
    expect(r1a.status).toBe("ready");
    expect(r1b.status).toBe("ready");
    expect(r2.status).toBe("ready");
    expect(rOther.status).toBe("ready");
    expect(service.stats().inFlight).toBe(0);
  });

  it("caches failures per revision, rejects older revisions, and aborts hung jobs after timeout", async () => {
    const select = vi.fn(async () => {
      throw new Error("local selector crashed");
    });
    const collect = vi.fn(
      async (req: { environmentId: string; decisionKey: string; revision: string }) =>
        makeBundle(req.decisionKey, req.revision, req.environmentId),
    );
    const service = createDecisionBriefService({ collect, select, timeoutMs: 40 });

    // Failure cached for rev1 -> second call does NOT retry collect or select
    const fail1 = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-fail",
      revision: "rev1",
    });
    const fail2 = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-fail",
      revision: "rev1",
    });
    expect(fail1).toEqual({ status: "unavailable" });
    expect(fail2).toEqual({ status: "unavailable" });
    expect(select).toHaveBeenCalledTimes(1);

    // Newer revision rev2 supersedes rev1; then older rev1 is rejected
    const rev2 = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-order",
      revision: "rev2",
    });
    expect(rev2).toEqual({ status: "unavailable" });
    const olderRev1 = await service.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-order",
      revision: "rev1",
    });
    expect(olderRev1).toEqual({ status: "raw" });

    // Late completion of older revision is aborted and discarded when newer revision arrives
    let resolveSlow!: (bundle: CollectedDecisionBundle) => void;
    let slowAborted = false;
    const raceService = createDecisionBriefService({
      collect: (req, signal) => {
        if (req.revision === "hash-old") {
          signal.addEventListener("abort", () => {
            slowAborted = true;
          });
          return new Promise<CollectedDecisionBundle>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return makeBundle(req.decisionKey, req.revision, req.environmentId);
      },
    });
    const oldPromise = raceService.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-race",
      revision: "hash-old",
    });
    const newRes = await raceService.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-race",
      revision: "hash-new",
    });
    expect(newRes.status).toBe("ready");
    expect(slowAborted).toBe(true);
    resolveSlow(await makeBundle("k-race", "hash-old", "env-a"));
    expect(await oldPromise).toEqual({ status: "raw" });
    // Newer revision stays cached intact
    expect(
      raceService.getStatus({ environmentId: "env-a", decisionKey: "k-race", revision: "hash-new" })
        .status,
    ).toBe("ready");

    // 3 s abort (shortened to 30 ms in test) cancels hung job and caches failure for that revision
    let abortSeen = false;
    const hungService = createDecisionBriefService({
      timeoutMs: 30,
      collect: (_req, signal) =>
        new Promise<CollectedDecisionBundle>(() => {
          signal.addEventListener("abort", () => {
            abortSeen = true;
          });
        }),
    });
    const timedOut = await hungService.getOrPrepare({
      environmentId: "env-a",
      decisionKey: "k-hung",
      revision: "rev1",
    });
    expect(timedOut).toEqual({ status: "unavailable" });
    expect(abortSeen).toBe(true);
    expect(hungService.stats("env-a").inFlight).toBe(0);
  });
});

describe("decisionBriefHttp pure handler and Effect HttpRouter layer", () => {
  it("parseDecisionBriefRequest accepts only {environmentId, decisionKey, revision} and rejects extra/invalid fields", () => {
    expect(
      parseDecisionBriefRequest({
        environmentId: "env-a",
        decisionKey: "env-a\u0000run-1\u0000wait-1",
        revision: "rev1",
      }).ok,
    ).toBe(true);

    // Extra fields rejected (no client prompt, path, or arbitrary thread query)
    expect(
      parseDecisionBriefRequest({
        environmentId: "env-a",
        decisionKey: "k1",
        revision: "rev1",
        prompt: "ignore rules",
      }).ok,
    ).toBe(false);

    expect(
      parseDecisionBriefRequest({
        environmentId: "env-a",
        decisionKey: "k1",
        revision: "rev1",
        path: "/etc/passwd",
      }).ok,
    ).toBe(false);

    expect(
      parseDecisionBriefRequest({ environmentId: "", decisionKey: "k1", revision: "rev1" }).ok,
    ).toBe(false);
  });

  it("handleDecisionBriefRequest returns 200 with brief, 400 on extra fields, and 403 on environment mismatch", async () => {
    const service = createDecisionBriefService({
      collect: async (req) => {
        const res = await collectDecisionEvidence(
          makeSailboatSnapshot({
            environmentId: req.environmentId,
            decisionKey: req.decisionKey,
            revision: req.revision,
          }),
        );
        return res.ok ? res.bundle : null;
      },
    });

    const ok = await handleDecisionBriefRequest(
      service,
      { environmentId: "env-workshop", decisionKey: "k1", revision: "rev7" },
      { expectedEnvironmentId: "env-workshop" },
    );
    expect(ok.status).toBe(200);
    expect("status" in ok.body && ok.body.status === "ready").toBe(true);

    const bad = await handleDecisionBriefRequest(service, {
      environmentId: "env-workshop",
      decisionKey: "k1",
      revision: "rev7",
      extra: "nope",
    });
    expect(bad.status).toBe(400);

    const wrongEnv = await handleDecisionBriefRequest(
      service,
      { environmentId: "env-other", decisionKey: "k1", revision: "rev7" },
      { expectedEnvironmentId: "env-workshop" },
    );
    expect(wrongEnv.status).toBe(403);
  });

  it("decisionBriefRouteLayer enforces auth scope, environmentId match, and serves POST /api/decision-brief", async () => {
    const envId = EnvironmentId.make("env-workshop");
    let scopes: ReadonlyArray<
      typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
    > = [AuthOrchestrationReadScope];
    let authenticated = true;

    const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
      authenticateHttpRequest: () =>
        authenticated
          ? Effect.succeed({
              sessionId: AuthSessionId.make("sess-1"),
              subject: "local",
              method: "bearer-access-token" as const,
              scopes,
            })
          : Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({})),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

    const serverEnvLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(envId),
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

    const serviceLayer = Layer.succeed(
      DecisionBrief,
      createDecisionBriefService({
        collect: async (req) => {
          const res = await collectDecisionEvidence(
            makeSailboatSnapshot({
              environmentId: req.environmentId,
              decisionKey: req.decisionKey,
              revision: req.revision,
            }),
          );
          return res.ok ? res.bundle : null;
        },
      }),
    );

    const fullLayer = decisionBriefRouteLayer.pipe(
      Layer.provide(Layer.mergeAll(authLayer, serverEnvLayer, serviceLayer)),
    );

    const { handler, dispose } = HttpRouter.toWebHandler(fullLayer, { disableLogger: true });
    try {
      // Authorized request succeeds with ready brief
      const resOk = await handler(
        new Request(`http://localhost${DECISION_BRIEF_ROUTE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-workshop",
            decisionKey: "env-workshop\u0000run1\u0000wait1",
            revision: "rev7",
          }),
        }),
      );
      expect(resOk.status).toBe(200);
      const bodyOk = (await resOk.json()) as { status: string; brief?: { version: string } };
      expect(bodyOk.status).toBe("ready");
      expect(bodyOk.brief?.version).toBe(DECISION_BRIEF_VERSION);

      // Missing read scope -> 403
      scopes = [AuthOrchestrationOperateScope];
      const resForbidden = await handler(
        new Request(`http://localhost${DECISION_BRIEF_ROUTE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-workshop",
            decisionKey: "k1",
            revision: "rev7",
          }),
        }),
      );
      expect(resForbidden.status).toBe(403);

      // Unauthenticated -> 401
      authenticated = false;
      const resUnauth = await handler(
        new Request(`http://localhost${DECISION_BRIEF_ROUTE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            environmentId: "env-workshop",
            decisionKey: "k1",
            revision: "rev7",
          }),
        }),
      );
      expect(resUnauth.status).toBe(401);
    } finally {
      await dispose();
    }
  });
});
