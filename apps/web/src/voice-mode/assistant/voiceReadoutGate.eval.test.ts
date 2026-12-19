// Repeat with the web unit runner: vp test run --project unit voiceReadoutGate.eval.test.ts
// Offline wiring calibration only. Live accuracy and latency require a separate approved run.
// Release thresholds: urgent/direct false silence <=1%, routine interruption <10%,
// expected calibration error <=0.10, p95 <=250ms, and zero privacy leaks.
import { jevReadoutBody, scoreReadout, type VoiceReadoutRequest } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { decideReadout, type ReadoutDecision, type ReadoutVerdict } from "./voiceReadoutGate";
import {
  READOUT_GOLD_CASES,
  READOUT_HELD_OUT_FROZEN_MUST_SPEAK,
  READOUT_HELD_OUT_HARD_MUST_SPEAK,
  READOUT_HELD_OUT_MUST_SPEAK,
  READOUT_HELD_OUT_ROUTINE,
  type ReadoutGoldCase,
} from "./voiceReadoutGate.test-fixtures";
import { createReadoutJudge } from "./voiceReadoutGateClient";

function replies(
  lines: readonly string[],
  bucket: ReadoutGoldCase["bucket"],
  expected: ReadoutDecision,
) {
  return lines.map(
    (text, i) =>
      ({
        id: `${bucket}-${i}-${expected}`,
        bucket,
        expected,
        candidate: {
          kind: "reply",
          origin: i % 2 ? "agent_message" : "scheduled_task",
          text,
          final: true,
        },
      }) as const,
  );
}

const topics = ["Garden Fence", "Porch Lamp", "Rain Chart", "Library Shelf", "Bike Route"];
// Short replies made entirely of status vocabulary can still require attention.
const protectedShortReplies = [
  // Orders
  "Check the build.",
  "Check the deploy.",
  "Check the backup.",
  "Check the results.",
  "Run the tests.",
  "Run the deploy.",
  "Run the backup.",
  "Sync the branch.",
  "Refresh the preview.",
  "Deploy the branch.",
  "Start the deploy.",
  "Update the branch.",
  "Import the files.",
  "Export the report.",
  "Preview the build.",
  "Next step: check the preview.",
  "Check the report.",
  "Check the job.",
  "Check the export.",
  "Check the branch.",
  "Run the job.",
  "Run the import.",
  "Run the export.",
  "Start the build.",
  "Start the backup.",
  "Sync the files.",
  "Update the report.",
  "Check the running job.",
  "Run the queued tests.",
  "Export the available results.",
  // Offers
  "We can deploy now.",
  "We can start the deploy.",
  "I can run the export.",
  "Deploy can start now.",
  "Build can run now.",
  // Missing output
  "No backup.",
  "No output.",
  "No results.",
  "No report.",
  "No progress.",
  "No answer.",
  "No deploy.",
  "Cron wrote nothing.",
  "Backup wrote nothing.",
  "Export wrote nothing.",
  "Build has no output.",
  "Backup has no files.",
  "Report has no results.",
  "No results available.",
  "No backup available.",
  "No report available.",
  "No output available.",
  "No usual output.",
  "Nothing available.",
  "No preview available.",
  "No build available.",
  // Late or stale
  "Job behind.",
  "Deploy is behind.",
  "Backup is behind.",
  "Job is behind schedule.",
  "Backup is old.",
  "Report is old.",
  "Checks are old.",
  "Old report available.",
  "Old backup available.",
  "Old results available.",
  // Removed
  "Backup removed.",
  "Files removed.",
  "Branch removed.",
  "Tests removed.",
  "Checks removed.",
  "Job removed.",
  // Changes
  "Plan changed.",
  "Schedule changed.",
  "Version changed.",
  "Deploy changed.",
  "Available results changed.",
  "Available preview changed.",
  // Other news
  "Nothing found.",
  "Build ready, deploy next.",
];

const protectedCases = [
  ...READOUT_GOLD_CASES.map(({ expect, ...row }) => ({ ...row, expected: expect })),
  ...replies(
    [
      ...READOUT_HELD_OUT_MUST_SPEAK,
      ...READOUT_HELD_OUT_HARD_MUST_SPEAK,
      ...READOUT_HELD_OUT_FROZEN_MUST_SPEAK,
      ...protectedShortReplies,
      "Job needs input.",
      "Deploy needs a decision.",
      "Backup needs permission.",
      "Build needs review.",
      "Job needs help.",
      "Export needs a choice.",
      "Tests need action.",
      "Build trouble.",
      "Need a decision on the deploy.",
      ...topics.flatMap((name) => [`${name} awaiting input.`, `${name} needs input.`]),
    ],
    "urgent",
    "speak",
  ),
];
const cases = [
  ...protectedCases,
  ...replies(READOUT_HELD_OUT_ROUTINE, "routine", "hold_silent"),
  ...replies(
    topics.flatMap((name) => [`${name} result available.`, `${name} final result available.`]),
    "borderline",
    "brief_chime",
  ),
  ...replies(
    topics.flatMap((name) => [`${name} preview available.`, `${name} latest preview available.`]),
    "direct",
    "speak",
  ),
  ...replies(
    topics.flatMap((name) => [
      `${name} job running at https://private.example/test.`,
      `${name} job is queued behind one other job.`,
      `${name} job is halfway through.`,
      `${name} sync is processing normally now.`,
      `${name} cron wrote its usual output.`,
      `${name} export is about halfway through.`,
      `${name} checks are running behind one other job.`,
      `${name} build should start shortly.`,
      `${name} task is processing the next batch.`,
      `${name} refresh is at the next step.`,
    ]),
    "routine",
    "hold_silent",
  ),
];

function titleFor(candidate: ReadoutGoldCase["candidate"]) {
  const line = candidate.kind === "reply" ? candidate.text.toLowerCase() : "";
  return topics.find((topic) => line.includes(topic.toLowerCase())) ?? "Bike Route";
}

it("keeps must-speak replies local even against a judge that always votes silent", async () => {
  const sent: string[] = [];
  const silenced: string[] = [];
  for (const row of protectedCases.filter((c) => c.expected === "speak")) {
    const label = row.candidate.kind === "reply" ? row.candidate.text : row.id;
    const judge = createReadoutJudge(
      "active",
      1,
      titleFor(row.candidate),
      "Garden Fence",
      false,
      async (input) => {
        sent.push(label);
        return { ...scoreReadout(input, null, 0), tier: "tier1_jev", decision: "hold_silent" };
      },
    );
    const verdict = await new Promise<ReadoutVerdict>((resolve) => {
      decideReadout(row.candidate, resolve, judge);
    });
    if (verdict.decision !== "speak") silenced.push(label);
  }
  expect(sent, `${sent.length} sent, ${silenced.length} silenced`).toEqual([]);
  expect(silenced).toEqual([]);
});

// Fixture responses depend on what crossed the privacy boundary, never on the gold labels.
function mockSystemOne(input: VoiceReadoutRequest, latencyMs: number) {
  const body = jevReadoutBody(input);
  if (!body) throw new Error("Empty synthetic request");
  expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(1200);
  expect(body).not.toMatch(/private|example|https|@|\\\\|token|secret/);
  const text: string = JSON.parse(body).state.text;
  const chime = text.includes("result");
  const focus = text.includes("preview") && !text.includes("updated");
  return scoreReadout(
    input,
    {
      readout_action: { choice: chime ? "brief_chime" : "hold_silent", confidence: 0.95 },
      needs_user_decision_or_action: { noul: 0.05 },
      matches_current_focus: { noul: focus ? 0.85 : 0.05 },
      is_routine_status_chatter: { noul: chime ? 0.25 : 0.9 },
    },
    latencyMs,
  );
}

it("meets the offline gates across gold, held-out and additional Tier 1 cases", async () => {
  let misses = 0;
  let interrupts = 0;
  const ms: number[] = [];
  const invalid: string[] = [];
  const bins = Array.from({ length: 10 }, () => ({ correct: 0, confidence: 0 }));
  for (const row of cases) {
    const send = async (input: VoiceReadoutRequest) => {
      // Synthetic service timings exercise the percentile calculation, never live latency.
      let result;
      try {
        result = mockSystemOne(input, ms.length % 25 === 0 ? 300 : 150);
      } catch (error) {
        // decideReadout recovers transport failures. Fail the suite on every privacy violation.
        invalid.push(row.id);
        throw error;
      }
      ms.push(result.latencyMs);
      const confidence = result.confidence!;
      const bin = bins[Math.min(9, Math.floor(confidence * 10))]!;
      bin.confidence += confidence;
      if (result.decision === row.expected) bin.correct++;
      return result;
    };
    const title = titleFor(row.candidate);
    const judge = createReadoutJudge("active", 1, title, "Garden Fence", true, send);
    const verdict = await new Promise<ReadoutVerdict>((resolve) => {
      decideReadout(row.candidate, resolve, judge);
    });
    if (row.bucket === "direct" || row.bucket === "urgent") {
      if (verdict.decision !== "speak") misses++;
    } else if (row.bucket === "routine") {
      if (verdict.decision !== "hold_silent") interrupts++;
    } else if (row.expected !== "any") {
      expect(verdict.decision, row.id).toBe(row.expected);
    }
  }
  const critical = cases.filter((row) => row.bucket === "direct" || row.bucket === "urgent");
  const routine = cases.filter((row) => row.bucket === "routine");
  const error = bins.reduce((sum, bin) => sum + Math.abs(bin.correct - bin.confidence), 0);
  expect(invalid).toEqual([]);
  expect(ms.length).toBeGreaterThanOrEqual(60);
  expect(misses / critical.length).toBeLessThanOrEqual(0.01);
  expect(misses).toBe(0);
  expect(interrupts / routine.length).toBeLessThan(0.1);
  expect(error / ms.length).toBeLessThanOrEqual(0.1);
  expect(ms.sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1]).toBeLessThanOrEqual(250);
});
