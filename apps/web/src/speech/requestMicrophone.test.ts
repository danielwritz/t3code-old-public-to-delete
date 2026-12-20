import { expect, it, vi } from "vite-plus/test";
import { MICROPHONE_PROCESSING, requestMicrophone } from "./requestMicrophone";

function setup(input: {
  readonly getUserMedia: ReturnType<typeof vi.fn>;
  readonly platform?: string;
  readonly restartAudioService?: () => Promise<boolean>;
}) {
  const navigator = vi.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: { getUserMedia: input.getUserMedia },
  } as unknown as Navigator);
  vi.stubGlobal("window", {
    desktopBridge: {
      getClientPlatform: () => input.platform ?? "linux",
      ...(input.restartAudioService ? { restartAudioService: input.restartAudioService } : {}),
    },
  });
  return {
    [Symbol.dispose]() {
      navigator.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it.each(["NotFoundError"])("reopens the Linux desktop microphone once after %s", async (name) => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Disconnected", name))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, restartAudioService });
  expect(await requestMicrophone("")).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([
    [{ audio: MICROPHONE_PROCESSING }],
    [{ audio: MICROPHONE_PROCESSING }],
  ]);
  expect(restartAudioService).toHaveBeenCalledOnce();
});

it("requests explicit echo cancellation, noise suppression, and auto gain with deviceId and fallback", async () => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Missing mic", "OverconstrainedError"))
    .mockResolvedValue(stream);
  using _env = setup({ getUserMedia, platform: "win32" });

  expect(await requestMicrophone("desk-mic-1")).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([
    [
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          deviceId: { exact: "desk-mic-1" },
        },
      },
    ],
    [
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      },
    ],
  ]);
});
