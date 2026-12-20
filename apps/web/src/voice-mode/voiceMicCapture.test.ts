import { describe, expect, it } from "vite-plus/test";
import {
  canStitchUtterances,
  isCardNoteInputElement,
  isEditableTypingElement,
  isSpeechBandTone,
  isWisprShortcutEvent,
  MAX_UTTERANCE_SAMPLES,
  readVoiceMicChunk,
  SPECULATIVE_PREP_SILENCE_MS,
  stitchVoiceUtterances,
  TRANSCRIPT_STALL_MS,
  VoiceActivityDetector,
  voiceMicChunkAtMs,
} from "./voiceMicCapture";

function toneChunk(amplitude: number, samples = 1_600, hz = 1_000): Float32Array {
  const arr = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    arr[i] = Math.sin((i / (16_000 / hz)) * Math.PI * 2) * amplitude;
  }
  return arr;
}

describe("VoiceActivityDetector", () => {
  it("captures pre-roll + speech and emits utterance after silence hang-time", () => {
    const vad = new VoiceActivityDetector();
    const quiet = toneChunk(0.002);
    const speech = toneChunk(0.12);

    // 3 quiet pre-roll chunks (300 ms)
    for (let i = 0; i < 3; i++) {
      const res = vad.pushChunk({
        chunk: quiet,
        sensitivity: "normal",
        silenceLimitMs: 400,
        agentSpeaking: false,
        bargeInEnabled: true,
      });
      expect(res.speechStarted).toBe(false);
      expect(res.utterance).toBeNull();
    }

    // Speech starts
    const start = vad.pushChunk({
      chunk: speech,
      sensitivity: "normal",
      silenceLimitMs: 400,
      agentSpeaking: false,
      bargeInEnabled: true,
    });
    expect(start.speechStarted).toBe(true);
    expect(vad.isSpeaking).toBe(true);

    // 4 more speech chunks (400 ms)
    for (let i = 0; i < 4; i++) {
      vad.pushChunk({
        chunk: speech,
        sensitivity: "normal",
        silenceLimitMs: 400,
        agentSpeaking: false,
        bargeInEnabled: true,
      });
    }

    // 4 quiet chunks = 400 ms silence -> emits utterance
    let emitted = null;
    for (let i = 0; i < 4; i++) {
      const res = vad.pushChunk({
        chunk: quiet,
        sensitivity: "normal",
        silenceLimitMs: 400,
        agentSpeaking: false,
        bargeInEnabled: true,
      });
      if (res.utterance) emitted = res.utterance;
    }
    expect(emitted).not.toBeNull();
    expect(emitted!.durationMs).toBeGreaterThanOrEqual(1_000);
    expect(vad.isSpeaking).toBe(false);
  });

  it("triggers barge-in only on sustained loud speech while agent is speaking", () => {
    const vad = new VoiceActivityDetector();
    const softEcho = toneChunk(0.03);
    const loudVoice = toneChunk(0.2);

    // Soft speaker bleed does not trigger barge-in.
    for (let i = 0; i < 5; i++) {
      const res = vad.pushChunk({
        chunk: softEcho,
        sensitivity: "normal",
        silenceLimitMs: 500,
        agentSpeaking: true,
        bargeInEnabled: true,
      });
      expect(res.bargeInTriggered).toBe(false);
    }

    // First loud frame arms; second loud frame triggers barge-in.
    const f1 = vad.pushChunk({
      chunk: loudVoice,
      sensitivity: "normal",
      silenceLimitMs: 500,
      agentSpeaking: true,
      bargeInEnabled: true,
    });
    expect(f1.bargeInTriggered).toBe(false);

    const f2 = vad.pushChunk({
      chunk: loudVoice,
      sensitivity: "normal",
      silenceLimitMs: 500,
      agentSpeaking: true,
      bargeInEnabled: true,
    });
    expect(f2.bargeInTriggered).toBe(true);
    expect(f2.speechStarted).toBe(true);
    expect(f2.initialChunks?.length).toBeGreaterThanOrEqual(2);
  });

  it("emits initial pre-roll chunks on speech start, streams active chunks, and signals cancel on too-short clicks", () => {
    const vad = new VoiceActivityDetector();
    const quiet = toneChunk(0.002);
    const click = toneChunk(0.12, 800); // 50 ms short noise spike

    // One quiet pre-roll frame + short 50ms spike -> starts speech with pre-roll.
    vad.pushChunk({
      chunk: quiet,
      sensitivity: "normal",
      silenceLimitMs: 100,
      agentSpeaking: false,
      bargeInEnabled: true,
    });
    const started = vad.pushChunk({
      chunk: click,
      sensitivity: "normal",
      silenceLimitMs: 100,
      agentSpeaking: false,
      bargeInEnabled: true,
    });
    expect(started.speechStarted).toBe(true);
    expect(started.initialChunks).toHaveLength(2);

    // Silence ends the clip while total samples remain below MIN_UTTERANCE_SAMPLES (4480).
    const canceled = vad.pushChunk({
      chunk: toneChunk(0.001, 1_600),
      sensitivity: "normal",
      silenceLimitMs: 100,
      agentSpeaking: false,
      bargeInEnabled: true,
    });
    expect(canceled.utterance).toBeNull();
    expect(canceled.speechCanceled).toBe(true);
  });
});

function push(vad: VoiceActivityDetector, chunk: Float32Array, silenceLimitMs: number) {
  return vad.pushChunk({
    chunk,
    sensitivity: "normal",
    silenceLimitMs,
    agentSpeaking: false,
    bargeInEnabled: true,
  });
}

function clip(samples: number, value: number) {
  const pcm16k = new Float32Array(new ArrayBuffer(samples * 4)).fill(value);
  return { pcm16k, sampleRate: 16_000, durationMs: Math.round(samples / 16) };
}

describe("dead air and stitching", () => {
  it("trims the dead air a pause leaves, keeping about 250 ms after the last word", () => {
    const vad = new VoiceActivityDetector();
    const speech = toneChunk(0.12);
    const quiet = toneChunk(0.001);
    for (let i = 0; i < 10; i++) push(vad, speech, 1_500);
    let utterance = null;
    for (let i = 0; i < 15 && !utterance; i++) utterance = push(vad, quiet, 1_500).utterance;
    // 1 s of speech + 300 ms of quiet, not the full 1.5 s of hang-time.
    expect(utterance?.durationMs).toBe(1_300);
    expect(utterance?.pcm16k.length).toBe(13 * 1_600);
    // The call report times the last voiced sound from this, without guessing.
    expect(utterance?.quietMs).toBe(1_500);
  });

  it("never trims a clip below the shortest one Voice Mode sends", () => {
    const vad = new VoiceActivityDetector();
    expect(push(vad, toneChunk(0.12, 320), 500).speechStarted).toBe(true);
    const quiet = toneChunk(0.001, 4_000);
    push(vad, quiet, 500);
    const { utterance } = push(vad, quiet, 500);
    expect(utterance?.pcm16k.length).toBe(320 + 8_000);
  });

  it("keeps everything when a clip is cut at 90 s mid-speech", () => {
    const vad = new VoiceActivityDetector();
    const speech = toneChunk(0.12);
    const quiet = toneChunk(0.001);
    for (let i = 0; i < 894; i++) push(vad, speech, 1_500);
    let utterance = null;
    for (let i = 0; i < 6; i++) utterance = push(vad, quiet, 1_500).utterance ?? utterance;
    expect(utterance?.pcm16k.length).toBe(MAX_UTTERANCE_SAMPLES);
  });

  it("joins two clips with a 180 ms breath and stops at 90 s", () => {
    const joined = stitchVoiceUtterances(clip(1_600, 0.5), clip(800, -0.5));
    expect(joined.pcm16k.length).toBe(1_600 + 2_880 + 800);
    expect(joined.durationMs).toBe(330);
    expect(joined.sampleRate).toBe(16_000);
    expect(joined.pcm16k[1_599]).toBe(0.5);
    expect(joined.pcm16k.slice(1_600, 4_480).every((sample) => sample === 0)).toBe(true);
    expect(joined.pcm16k[4_480]).toBe(-0.5);

    const long = clip(MAX_UTTERANCE_SAMPLES - 2_880 - 100, 0.1);
    expect(canStitchUtterances(long, clip(100, 0.1))).toBe(true);
    expect(canStitchUtterances(long, clip(101, 0.1))).toBe(false);
  });
});

describe("mic chunk messages", () => {
  it("reads a bare chunk and a timed chunk", () => {
    const pcm = new Float32Array(1_600);
    expect(readVoiceMicChunk(pcm)).toEqual({ pcm, startTime: null });
    expect(readVoiceMicChunk({ pcm, startTime: 2.5 })).toEqual({ pcm, startTime: 2.5 });
  });

  it("drops the start time when it is not a finite number", () => {
    const pcm = new Float32Array(1_600);
    expect(readVoiceMicChunk({ pcm, startTime: Number.NaN })).toEqual({ pcm, startTime: null });
    expect(readVoiceMicChunk({ pcm })).toEqual({ pcm, startTime: null });
  });

  it("ignores messages without samples", () => {
    expect(readVoiceMicChunk(undefined)).toBeNull();
    expect(readVoiceMicChunk({ startTime: 1 })).toBeNull();
    expect(readVoiceMicChunk({ pcm: [0, 0], startTime: 1 })).toBeNull();
  });

  it("places a chunk on the wall clock only when the audio clock is finite", () => {
    expect(voiceMicChunkAtMs(2, 2.5, 10_000)).toBe(9_500);
    expect(voiceMicChunkAtMs(null, 2.5, 10_000)).toBeNull();
    expect(voiceMicChunkAtMs(2, Number.NaN, 10_000)).toBeNull();
    expect(voiceMicChunkAtMs(2, undefined as unknown as number, 10_000)).toBeNull();
  });
});

describe("noiseFloor freeze & bleed fixes (#289)", () => {
  it("gates noiseFloor calibration on !agentSpeaking and resets learnedNoiseFloor in reset()", () => {
    const vad = new VoiceActivityDetector();
    const startFloor = vad.learnedNoiseFloor;
    const speakerBleed = toneChunk(0.02); // level ~0.056 < speechStart (0.075)

    // Speaker playback while agent is talking must not inflate noiseFloor.
    for (let i = 0; i < 20; i++) {
      vad.pushChunk({
        chunk: speakerBleed,
        sensitivity: "normal",
        silenceLimitMs: 900,
        agentSpeaking: true,
        bargeInEnabled: true,
      });
    }
    expect(vad.learnedNoiseFloor).toBe(startFloor);

    // Real room noise while agent is quiet does calibrate noiseFloor upward.
    for (let i = 0; i < 12; i++) {
      vad.pushChunk({
        chunk: speakerBleed,
        sensitivity: "normal",
        silenceLimitMs: 900,
        agentSpeaking: false,
        bargeInEnabled: true,
      });
    }
    expect(vad.learnedNoiseFloor).toBeGreaterThan(0.045);

    // reset() clears learned room noise back to the initial baseline.
    vad.reset();
    expect(vad.learnedNoiseFloor).toBe(startFloor);
  });

  it("adapts noiseFloor upward under sustained high noise and downward above speechStart without freezing", () => {
    const vad = new VoiceActivityDetector();
    // Steady ambient noise (~0.095, above normal speechStart 0.075).
    const loudAmbient = toneChunk(0.034);
    for (let i = 0; i < 80; i++) {
      vad.pushChunk({
        chunk: loudAmbient,
        sensitivity: "normal",
        silenceLimitMs: 400,
        agentSpeaking: false,
        bargeInEnabled: true,
      });
    }
    const raisedFloor = vad.learnedNoiseFloor;
    expect(raisedFloor).toBeGreaterThan(0.055);
    expect(vad.isSpeaking).toBe(false);

    // Ambient drops to ~0.079 (still above speechStart 0.075, below adaptiveStart) -> must drift downward.
    const mediumAmbient = toneChunk(0.028);
    // Raise noiseFloor further first via loud idle ambient (< adaptiveStart).
    for (let i = 0; i < 35; i++) {
      push(vad, toneChunk(0.048), 400);
    }
    const peakFloor = vad.learnedNoiseFloor;
    expect(peakFloor).toBeGreaterThan(0.09);
    for (let i = 0; i < 30; i++) {
      push(vad, mediumAmbient, 400);
    }
    expect(vad.learnedNoiseFloor).toBeLessThan(peakFloor - 0.008);
  });

  it("rejects out-of-band hum and hiss during barge-in while allowing speech-band voice", () => {
    expect(isSpeechBandTone(-1)).toBe(false);
    expect(isSpeechBandTone(0)).toBe(false);
    expect(isSpeechBandTone(1)).toBe(false);
    expect(isSpeechBandTone(0.5)).toBe(true);

    const vad = new VoiceActivityDetector();
    const loudHum = toneChunk(0.25, 1_600, 60);
    const loudHiss = toneChunk(0.25, 1_600, 4_000);
    for (const nonSpeech of [loudHum, loudHiss]) {
      for (let i = 0; i < 4; i++) {
        const res = vad.pushChunk({
          chunk: nonSpeech,
          sensitivity: "normal",
          silenceLimitMs: 500,
          agentSpeaking: true,
          bargeInEnabled: true,
        });
        expect(res.bargeInTriggered).toBe(false);
        expect(res.speechStarted).toBe(false);
      }
    }

    // Speech-band audio (1,000 Hz) triggers barge-in on the 2nd sustained frame.
    const voice = toneChunk(0.25, 1_600, 1_000);
    expect(
      vad.pushChunk({
        chunk: voice,
        sensitivity: "normal",
        silenceLimitMs: 500,
        agentSpeaking: true,
        bargeInEnabled: true,
      }).bargeInTriggered,
    ).toBe(false);
    expect(
      vad.pushChunk({
        chunk: voice,
        sensitivity: "normal",
        silenceLimitMs: 500,
        agentSpeaking: true,
        bargeInEnabled: true,
      }).bargeInTriggered,
    ).toBe(true);
  });

  it("caps speech-detected on 1.8 s of sound with 0 new live-STT words without falsely stalling silent pauses", () => {
    const vad = new VoiceActivityDetector();
    const bleed = toneChunk(0.05); // level ~0.141

    // Trigger speech-detected on non-speech bleed with 0 STT words.
    const started = vad.pushChunk({
      chunk: bleed,
      sensitivity: "normal",
      silenceLimitMs: 2_800,
      agentSpeaking: false,
      bargeInEnabled: true,
      liveTranscript: { words: 0, revision: 0 },
    });
    expect(started.speechStarted).toBe(true);

    const stallFrames = Math.round(TRANSCRIPT_STALL_MS / 100);
    let stalledStep = started;
    for (let i = 0; i < stallFrames + 2 && vad.isSpeaking; i++) {
      stalledStep = vad.pushChunk({
        chunk: bleed,
        sensitivity: "normal",
        silenceLimitMs: 2_800,
        agentSpeaking: false,
        bargeInEnabled: true,
        liveTranscript: { words: 0, revision: 0 },
      });
    }
    expect(stalledStep.stalled).toBe(true);
    expect(stalledStep.speechCanceled).toBe(true);
    expect(stalledStep.utterance).toBeNull();
    expect(vad.isSpeaking).toBe(false);
    // Learned noiseFloor rose so the same bleed stops re-opening speech.
    expect(
      vad.pushChunk({
        chunk: bleed,
        sensitivity: "normal",
        silenceLimitMs: 2_800,
        agentSpeaking: false,
        bargeInEnabled: true,
        liveTranscript: { words: 0, revision: 0 },
      }).speechStarted,
    ).toBe(false);

    // Negative case: a 2.2 s silent pause inside a 2.8 s trailing thought never falsely stalls,
    // and silenceMs crosses SPECULATIVE_PREP_SILENCE_MS at 500 ms.
    vad.reset();
    const voice = toneChunk(0.12);
    const quiet = toneChunk(0.001);
    vad.pushChunk({
      chunk: voice,
      sensitivity: "normal",
      silenceLimitMs: 2_800,
      agentSpeaking: false,
      bargeInEnabled: true,
      liveTranscript: { words: 3, revision: 1 },
    });
    let sawSpeculativeQuiet = false;
    for (let i = 0; i < 22; i++) {
      const step = vad.pushChunk({
        chunk: quiet,
        sensitivity: "normal",
        silenceLimitMs: 2_800,
        agentSpeaking: false,
        bargeInEnabled: true,
        liveTranscript: { words: 3, revision: 1 },
      });
      if (step.silenceMs >= SPECULATIVE_PREP_SILENCE_MS) sawSpeculativeQuiet = true;
      expect(step.stalled).toBe(false);
      expect(vad.isSpeaking).toBe(true);
    }
    expect(sawSpeculativeQuiet).toBe(true);
    // Resuming speech after the 2.2 s pause does not immediately stall before STT hears new words.
    const resumed = vad.pushChunk({
      chunk: voice,
      sensitivity: "normal",
      silenceLimitMs: 2_800,
      agentSpeaking: false,
      bargeInEnabled: true,
      liveTranscript: { words: 3, revision: 1 },
    });
    expect(resumed.stalled).toBe(false);
    expect(vad.isSpeaking).toBe(true);
  });
});

describe("Wispr Flow & card-note typing coexistence guards", () => {
  const fakeEl = (props: {
    readonly tagName: string;
    readonly cardNote?: boolean;
    readonly contentEditable?: boolean;
    readonly readOnly?: boolean;
    readonly disabled?: boolean;
  }) => ({
    tagName: props.tagName,
    isContentEditable: props.contentEditable === true,
    readOnly: props.readOnly === true,
    disabled: props.disabled === true,
    closest: (selector: string) => {
      if (selector.includes("data-card-note-input") && props.cardNote) return {};
      if (selector.includes("contenteditable") && props.contentEditable) return {};
      return null;
    },
  });

  it("detects [data-card-note-input], editable textareas, and contenteditable hosts with negative cases", () => {
    const cardNote = fakeEl({ tagName: "TEXTAREA", cardNote: true });
    const textarea = fakeEl({ tagName: "TEXTAREA" });
    const editableDiv = fakeEl({ tagName: "DIV", contentEditable: true });
    const readOnlyTextarea = fakeEl({ tagName: "TEXTAREA", readOnly: true });
    const disabledTextarea = fakeEl({ tagName: "TEXTAREA", disabled: true });
    const button = fakeEl({ tagName: "BUTTON" });

    expect(isCardNoteInputElement(cardNote)).toBe(true);
    expect(isCardNoteInputElement(textarea)).toBe(false);
    expect(isCardNoteInputElement(button)).toBe(false);
    expect(isCardNoteInputElement(null)).toBe(false);

    expect(isEditableTypingElement(cardNote)).toBe(true);
    expect(isEditableTypingElement(textarea)).toBe(true);
    expect(isEditableTypingElement(editableDiv)).toBe(true);
    expect(isEditableTypingElement(readOnlyTextarea)).toBe(false);
    expect(isEditableTypingElement(disabledTextarea)).toBe(false);
    expect(isEditableTypingElement(button)).toBe(false);
  });

  it("detects Ctrl+Win Wispr Flow shortcut while ignoring regular modifier combos", () => {
    expect(isWisprShortcutEvent({ ctrlKey: true, metaKey: false, key: "Meta" })).toBe(true);
    expect(isWisprShortcutEvent({ ctrlKey: false, metaKey: true, key: "Control" })).toBe(true);
    expect(isWisprShortcutEvent({ ctrlKey: true, metaKey: true, key: "OS" })).toBe(true);

    // Negative cases: regular copy, bare Win key, and plain typing never trigger Wispr pause.
    expect(isWisprShortcutEvent({ ctrlKey: true, metaKey: false, key: "c" })).toBe(false);
    expect(isWisprShortcutEvent({ ctrlKey: false, metaKey: true, key: "Meta" })).toBe(false);
    expect(isWisprShortcutEvent({ ctrlKey: false, metaKey: false, key: "a" })).toBe(false);
  });
});
