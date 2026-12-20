import type { EnvironmentVoiceConverseRequest } from "@t3tools/contracts";

import { useScreenThreadStore } from "../../screenThread/screenThreadState";
import { recordScreenSightTelemetry } from "../assistant/assistantDebugStore";
import {
  SCREEN_SIGHT_V2_HELPER_PREVIEW_TIMEOUT_MS,
  screenSightLiveStateAllows,
  type ScreenSightBridge,
  type ScreenSightV2LiveState,
  type ScreenSightV2RefManifest,
} from "./screenSightBridge";
import type { ScreenSightUtteranceRef } from "./screenSightTurn";

type Images = NonNullable<EnvironmentVoiceConverseRequest["images"]>;
type Reader = Pick<ScreenSightBridge, "isV2" | "getRefAssetBlob">;

async function resize(
  blob: Blob,
  label: string,
  signal: AbortSignal,
): Promise<Images[number] | null> {
  const bitmap = await createImageBitmap(blob);
  try {
    if (signal.aborted) return null;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 768 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.7),
    );
    if (
      !jpeg ||
      jpeg.type !== "image/jpeg" ||
      !jpeg.size ||
      jpeg.size > 120_000 ||
      signal.aborted
    ) {
      return null;
    }
    const bytes = new Uint8Array(await jpeg.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return { mimeType: "image/jpeg", label, dataBase64: btoa(binary) };
  } finally {
    bitmap.close();
  }
}

/** The frames to read: one crisp still for a static screen, else the burst's trigger and peak. */
export function screenSightVisionFrames(
  burst: ScreenSightV2RefManifest,
): ReadonlyArray<{ readonly filename: string; readonly role: string }> {
  const still = burst.stillAssetFilename;
  if (burst.captureMode === "ambient_still" && still) return [{ filename: still, role: "still" }];
  const frames = ["trigger", "peak"].flatMap((role) =>
    burst.keyframes.filter((frame) => frame.role === role).slice(0, 1),
  );
  if (frames.length) return frames;
  return still ? [{ filename: still, role: "still" }] : [];
}

/**
 * Spend only the remainder of the existing preview budget. No retries or cached frames.
 * The commit-ref answer that produced `burst` already proved the daemon's session was live for
 * this call and generation; from then on the client's own live gate (`enabled`) decides, with no
 * `/v2/debug` round trips on the hot path.
 */
export async function screenSightImages(input: {
  bridge: Reader;
  burst: ScreenSightV2RefManifest;
  turn: ScreenSightUtteranceRef;
  liveState?: ScreenSightV2LiveState | null;
  enabled: () => boolean;
  signal: AbortSignal;
  started: number;
}): Promise<Images> {
  const { bridge, burst, turn, enabled, signal, started } = input;
  const liveState = input.liveState !== undefined ? input.liveState : burst.liveState;
  const uiaTarget =
    burst.cursorFocusLabel || burst.cursorFocusType
      ? {
          controlType: burst.cursorFocusType ?? "",
          name: burst.cursorFocusLabel ?? "",
        }
      : undefined;
  const captureMode =
    liveState?.state === "paused_private"
      ? "privacy_paused"
      : (burst.captureMode ?? (burst.keyframes.length > 1 ? "motion_burst" : "ambient_still"));
  recordScreenSightTelemetry({
    captureMode,
    ...(burst.refersToScreen !== undefined ? { refersToScreen: burst.refersToScreen } : {}),
    ...(burst.needsMotionBurst !== undefined ? { needsMotionBurst: burst.needsMotionBurst } : {}),
    ...(burst.jevMs !== undefined ? { jevMs: burst.jevMs } : {}),
    ...(uiaTarget ? { uiaTarget } : {}),
    activeSurface: useScreenThreadStore.getState().activeSurface,
  });
  const deadline = started + SCREEN_SIGHT_V2_HELPER_PREVIEW_TIMEOUT_MS;
  const controller = new AbortController();
  const current = () =>
    !signal.aborted &&
    !controller.signal.aborted &&
    performance.now() < deadline &&
    enabled() &&
    bridge.isV2() &&
    screenSightLiveStateAllows(liveState, turn);
  const read = async (): Promise<Images> => {
    const frames = screenSightVisionFrames(burst);
    if (!frames.length || !current()) return [];
    const images = await Promise.all(
      frames.map(async ({ filename, role }) => {
        const asset = await bridge.getRefAssetBlob(burst.refId, filename, controller.signal);
        if (asset.status !== "ok" || asset.contentType !== "image/jpeg" || !current()) {
          controller.abort();
          return null;
        }
        return resize(asset.blob, role, controller.signal);
      }),
    );
    // The caller may have focused a private field, switched calls or opted out during decode.
    return current() ? images.filter((image) => image !== null) : [];
  };
  const abort = () => controller.abort();
  const timer = setTimeout(abort, Math.max(0, deadline - performance.now()));
  signal.addEventListener("abort", abort, { once: true });
  try {
    const stopped = new Promise<Images>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve([]), { once: true });
    });
    return await Promise.race([read(), stopped]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    controller.abort();
  }
}
