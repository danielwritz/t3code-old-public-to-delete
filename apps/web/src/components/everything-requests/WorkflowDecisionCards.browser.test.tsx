import {
  EnvironmentId,
  type ScopedThreadRef,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts";
import type * as Schema from "effect/Schema";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appendCardNote, CARD_NOTE_APPEND_EVENT } from "../design-area/CardNote";
import { render } from "../../../test/render";
import { EverythingSnoozed } from "./EverythingRequests";
import {
  useWorkflowCardSnooze,
  WorkflowDecisionCardList,
  type WorkflowAnswerPayload,
  type WorkflowAskBackHandler,
  type WorkflowCancelCardHandler,
  type WorkflowCancelPayload,
} from "./WorkflowDecisionCards";
import {
  ASK_BACK_CANCEL_REASON,
  workflowDecisionCards,
  type WorkflowDecisionCard,
} from "./workflowDecisionCards.logic";

const env = EnvironmentId.make("local");
const lampSvg = (color: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#f4f0e8"/><circle cx="160" cy="85" r="42" fill="${color}"/><rect x="150" y="128" width="20" height="52" fill="#444"/></svg>`,
  )}`;

const makeRun = (runId: string, title: string, workflow = "decision-card"): WorkflowRun => ({
  runId,
  workflow,
  version: 1,
  title,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-12-17T20:00:00.000Z",
  updatedAt: "2026-12-17T20:00:00.000Z",
  endedAt: null,
});

const makeQuestion = (runId: string, request: Schema.Json): WorkflowQuestion => ({
  runId,
  name: "decision",
  request,
  askedAt: "2026-12-17T20:01:00.000Z",
  thread: null,
});

describe("WorkflowDecisionCards", () => {
  it("submits a normal pick with recommended badge and optional note via answer handler", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const groups = workflowDecisionCards(env, {
      runs: [makeRun("pick-1", "Font choice")],
      questions: [
        makeQuestion("pick-1", {
          title: "Pick report heading font",
          kind: "pick",
          choices: ["Lexend", "Inter"],
          choiceDetails: [{ value: "Lexend", description: "High-legibility display font" }],
          data: {
            kind: "pick",
            clickOnly: false,
            ownerThreadId: "thread-design",
            ownerThreadTitle: "Design lead",
            choiceMeta: [
              { value: "Lexend", recommended: true },
              { value: "Inter", recommended: false },
            ],
          },
        }),
      ],
    });

    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
      />,
    );
    await expect.element(screen.getByText("Recommended")).toBeVisible();
    // Each option renders once as a scannable card with zero redundant <ul> list below.
    expect(screen.container.querySelector("[data-card-choices] ul")).toBeNull();
    await expect.element(screen.getByText("High-legibility display font")).toBeVisible();
    await screen.getByLabelText("Note for Pick report heading font").fill("Reads great");
    await screen.getByRole("button", { name: /Lexend/ }).click();

    expect(submitted).toEqual([
      { runId: "pick-1", name: "decision", choice: "Lexend", reason: "Reads great" },
    ]);
  });

  it("enforces anti-reflex 2-step confirmation on one-way clickOnly cards and never shows Recommended", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const groups = workflowDecisionCards(env, {
      runs: [makeRun("ow-1", "Release deploy")],
      questions: [
        makeQuestion("ow-1", {
          title: "Publish Checkout Rules to live merchants?",
          kind: "one-way",
          choices: ["Publish live", "Hold"],
          data: {
            kind: "one-way",
            body: Array.from(
              { length: 8 },
              (_, index) => `Step ${index + 1}: the porch lamp listing changes.`,
            ).join("\n\n"),
            clickOnly: true,
            choiceMeta: [
              { value: "Publish live", recommended: true },
              { value: "Hold", recommended: false },
            ],
            rejectedAttempts: [
              { at: "2026-12-17T20:02:00.000Z", by: "worker", choice: "Publish live" },
            ],
          },
        }),
      ],
    });

    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
      />,
    );
    await expect.element(screen.getByText("One-way action · click to confirm in T3")).toBeVisible();
    await expect
      .element(screen.getByText("Blocked 1 unauthorized agent answer attempt."))
      .toBeVisible();
    await expect.element(screen.getByText("Recommended")).not.toBeInTheDocument();
    // A one-way note is never shortened to a brief: its last line shows with no toggle.
    await expect.element(screen.getByText("Step 8:", { exact: false })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Show full note" }))
      .not.toBeInTheDocument();

    // First click arms confirmation only — does NOT submit!
    await screen.getByRole("button", { name: "Publish live" }).click();
    expect(submitted).toEqual([]);
    await expect.element(screen.getByText("Confirm Publish live?")).toBeVisible();

    // Second explicit Confirm click submits via handler
    await screen.getByRole("button", { name: "Confirm" }).click();
    expect(submitted).toEqual([{ runId: "ow-1", name: "decision", choice: "Publish live" }]);
  });

  it("renders 2x PNG picture picks through PickALook and submits from the big view", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const groups = workflowDecisionCards(env, {
      runs: [makeRun("pic-1", "Lamp look")],
      questions: [
        makeQuestion("pic-1", {
          title: "Which lamp look fits best?",
          kind: "pick",
          choices: ["Warm brass", "Forest green"],
          data: {
            kind: "pick",
            clickOnly: false,
            ownerThreadId: "thread-lamp",
            ownerThreadTitle: "Listing lead",
            choiceMeta: [
              { value: "Warm brass", preview: lampSvg("#c9a227"), recommended: true },
              { value: "Forest green", preview: lampSvg("#3f7d4e"), recommended: false },
            ],
          },
        }),
      ],
    });

    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
      />,
    );
    await expect.element(screen.getByRole("img", { name: "Warm brass" })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "Forest green" })).toBeVisible();

    await screen.getByRole("button", { name: "See Forest green big" }).click();
    const dialog = page.getByRole("dialog", { name: "Which lamp look fits best?" });
    await dialog.getByRole("button", { name: "Choose Forest green" }).click();

    expect(submitted).toEqual([{ runId: "pic-1", name: "decision", choice: "Forest green" }]);
  });

  it("requires explicit Confirm on a one-way picture card and never auto-submits notes", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const groups = workflowDecisionCards(env, {
      runs: [makeRun("ow-pic-1", "Checkout release")],
      questions: [
        makeQuestion("ow-pic-1", {
          title: "Publish Checkout Rules update?",
          kind: "one-way",
          choices: ["Publish live", "Change copy"],
          data: {
            kind: "one-way",
            clickOnly: true,
            ownerThreadId: "thread-release",
            ownerThreadTitle: "Release lane",
            choiceMeta: [
              { value: "Publish live", preview: lampSvg("#3f7d4e"), recommended: true },
              { value: "Change copy", preview: lampSvg("#c9a227"), recommended: false },
            ],
          },
        }),
      ],
    });

    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
      />,
    );
    await expect.element(screen.getByText("One-way action · click to confirm in T3")).toBeVisible();
    await expect.element(screen.getByText("Suggested")).not.toBeInTheDocument();

    // Notes on a one-way picture card only fill the note box — never auto-submit "Change copy".
    await screen.getByRole("button", { name: "See Publish live big" }).click();
    const firstDialog = page.getByRole("dialog", { name: "Publish Checkout Rules update?" });
    await userEvent.keyboard("n");
    await userEvent.type(
      firstDialog.getByRole("textbox", { name: "Note 1 on Publish live" }),
      "Checked spacing{Enter}",
    );
    await firstDialog.getByRole("button", { name: "Send 1 note for another round" }).click();
    await expect.element(firstDialog).not.toBeInTheDocument();
    expect(submitted).toEqual([]);
    await expect
      .element(screen.getByLabelText("Note for Publish Checkout Rules update?"))
      .toHaveValue(
        "Notes only. This is not a choice. Make another round and ask again.\n" +
          "Publish live, 50% across, 50% down: Checked spacing",
      );

    // Choose in big view arms the Confirm bar instead of submitting immediately.
    await screen.getByRole("button", { name: "See Publish live big" }).click();
    const secondDialog = page.getByRole("dialog", { name: "Publish Checkout Rules update?" });
    await secondDialog.getByRole("button", { name: "Choose Publish live" }).click();
    await expect.element(secondDialog).not.toBeInTheDocument();
    expect(submitted).toEqual([]);
    await expect.element(screen.getByText("Confirm Publish live?")).toBeVisible();

    // Only clicking Confirm submits the one-way choice.
    await screen.getByRole("button", { name: "Confirm" }).click();
    expect(submitted).toEqual([
      {
        runId: "ow-pic-1",
        name: "decision",
        choice: "Publish live",
        reason:
          "Notes only. This is not a choice. Make another round and ask again.\n" +
          "Publish live, 50% across, 50% down: Checked spacing",
      },
    ]);
  });
});

const snoozeQuestion = (runId: string, title: string, batching?: Schema.Json) =>
  makeQuestion(runId, {
    title,
    kind: "pick",
    choices: ["Warm", "Cool"],
    data: { kind: "pick", ...(batching === undefined ? {} : { batching }) },
  });

const NOW_MS = Date.parse("2026-12-19T15:00:00.000Z");
const SNOOZE_KEY = "t3code:workflow-card-snooze:v1";
const freshSnoozes = () => {
  localStorage.removeItem(SNOOZE_KEY);
  return { [Symbol.dispose]: () => localStorage.removeItem(SNOOZE_KEY) };
};

/** Needs you above the one Snoozed tray, both read from the same stored Snooze choices. */
function SnoozeHarness({
  questions,
  voiceCallActive = false,
  answered,
}: {
  readonly questions: ReadonlyArray<WorkflowQuestion>;
  readonly voiceCallActive?: boolean;
  readonly answered: WorkflowAnswerPayload[];
}) {
  const { overrides, snooze } = useWorkflowCardSnooze();
  const groups = workflowDecisionCards(
    env,
    { runs: questions.map((q) => makeRun(q.runId, "Garden jobs")), questions: [...questions] },
    { nowMs: NOW_MS, voiceCallActive, overrides },
  );
  return (
    <div className="w-80 text-xs">
      <section aria-label="Needs you">
        <WorkflowDecisionCardList
          cards={groups.active}
          onAnswer={async (input) => {
            answered.push(input);
            return null;
          }}
          onSnooze={(card, until) => snooze(card.key, until)}
        />
      </section>
      <EverythingSnoozed needs={{ snoozed: [], workflowDecisions: groups }} />
    </div>
  );
}

describe("Decision cards in Snoozed", () => {
  it("lists parked cards in Snoozed with their wake time and Bring back now answers nothing", async () => {
    using _snoozes = freshSnoozes();
    const answered: WorkflowAnswerPayload[] = [];
    await using screen = await render(
      <SnoozeHarness
        voiceCallActive
        answered={answered}
        questions={[
          snoozeQuestion("lamp-1", "Warm or cool porch lamp?", {
            quietHours: true,
            duringVoiceCall: false,
            urgent: false,
            queuedUntil: "2099-01-01T13:00:00.000Z",
          }),
          snoozeQuestion("fence-1", "Garden fence stain", {
            quietHours: false,
            duringVoiceCall: true,
            urgent: false,
          }),
        ]}
      />,
    );
    await expect.element(screen.getByText(/Saved for later/)).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Snoozed 2" }).click();
    await expect
      .element(screen.getByRole("button", { name: /Warm or cool porch lamp\? Back in / }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Garden fence stain After this call$/ }))
      .toBeVisible();

    // Oldest first: the porch lamp card leads the tray.
    await screen.getByRole("button", { name: "Bring back now" }).first().click();
    const needsYou = screen.getByRole("region", { name: "Needs you" });
    await expect
      .element(needsYou.getByRole("region", { name: "Decision card: Warm or cool porch lamp?" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Snoozed 1" })).toBeVisible();
    expect(answered).toEqual([]);
  });

  it("Snooze on a card in Needs you moves it into Snoozed until brought back", async () => {
    using _snoozes = freshSnoozes();
    const answered: WorkflowAnswerPayload[] = [];
    await using screen = await render(
      <SnoozeHarness
        answered={answered}
        questions={[snoozeQuestion("paint-2", "Paint shop trim")]}
      />,
    );
    const card = screen.getByRole("region", { name: "Decision card: Paint shop trim" });
    await expect.element(screen.getByRole("button", { name: /Snoozed/ })).not.toBeInTheDocument();
    await card.getByRole("button", { name: "Snooze" }).click();
    await page.getByRole("menuitem", { name: /Indefinitely/ }).click();

    await expect.element(card).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Snoozed 1" }).click();
    await expect
      .element(screen.getByRole("button", { name: /Paint shop trim Until you bring it back$/ }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Bring back now" }).click();
    await expect.element(card).toBeVisible();
    expect(answered).toEqual([]);
  });
});

const paintCard = (input: {
  readonly clickOnly: boolean;
  readonly owner: boolean;
  readonly workflow?: string;
}) =>
  workflowDecisionCards(env, {
    runs: [makeRun("paint-1", "Garden shed", input.workflow)],
    questions: [
      makeQuestion("paint-1", {
        title: "Pick a paint color",
        kind: input.clickOnly ? "one-way" : "pick",
        choices: ["Sage green", "Barn red"],
        data: {
          kind: input.clickOnly ? "one-way" : "pick",
          clickOnly: input.clickOnly,
          ...(input.owner ? { ownerThreadId: "thread-shed", ownerThreadTitle: "Shed lead" } : {}),
        },
      }),
    ],
  });

const askBackRecorder = (failure: string | null = null) => {
  const asked: Array<{ owner: ScopedThreadRef; text: string }> = [];
  const onAskBack: WorkflowAskBackHandler = async (owner, text) => {
    asked.push({ owner, text });
    return failure;
  };
  return { asked, onAskBack };
};

const cancelRecorder = (failure: string | null = null) => {
  const cancelled: WorkflowCancelPayload[] = [];
  const onCancelCard: WorkflowCancelCardHandler = async (input) => {
    cancelled.push(input);
    return failure;
  };
  return { cancelled, onCancelCard };
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const cheaperOpenQuestion =
  'Question about the open card "Pick a paint color" (not an answer to it):\n\n' +
  "Is there a cheaper paint?";

const cheaperClearedQuestion =
  'Question about the card "Pick a paint color" (not an answer; card cleared from Needs you, open a fresh card if a decision is still needed):\n\n' +
  "Is there a cheaper paint?";

function ReactiveNeedsHost({
  initialCards,
  onAnswer,
  onAskBack,
  onCancelCard,
}: {
  readonly initialCards: ReadonlyArray<WorkflowDecisionCard>;
  readonly onAnswer: (input: WorkflowAnswerPayload) => Promise<string | null>;
  readonly onAskBack: WorkflowAskBackHandler;
  readonly onCancelCard: WorkflowCancelCardHandler;
}) {
  const [cards, setCards] = useState(initialCards);
  return (
    <div>
      <p data-needs-count>Needs you · {cards.length}</p>
      <WorkflowDecisionCardList
        cards={cards}
        onAnswer={onAnswer}
        onAskBack={onAskBack}
        onCancelCard={async (input) => {
          const failure = await onCancelCard(input);
          if (failure === null) {
            setCards((current) => current.filter((card) => card.runId !== input.runId));
          }
          return failure;
        }}
      />
    </div>
  );
}

describe("WorkflowDecisionCards Ask back", () => {
  it("sends the note, cancels a decision-card without answering, and drops Needs you count", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const { cancelled, onCancelCard } = cancelRecorder();
    const groups = paintCard({ clickOnly: false, owner: true });
    await using screen = await render(
      <ReactiveNeedsHost
        initialCards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
        onCancelCard={onCancelCard}
      />,
    );
    const askBack = screen.getByRole("button", { name: "Ask back" });
    const note = screen.getByLabelText("Note for Pick a paint color");
    await expect.element(screen.getByText("Needs you · 1")).toBeVisible();
    await expect.element(askBack).toBeDisabled();
    await note.fill("   ");
    await expect.element(askBack).toBeDisabled();

    await note.fill("Is there a cheaper paint?");
    await askBack.click();

    expect(asked).toEqual([
      { owner: { environmentId: env, threadId: "thread-shed" }, text: cheaperClearedQuestion },
    ]);
    expect(cancelled).toEqual([{ runId: "paint-1", reason: ASK_BACK_CANCEL_REASON }]);
    expect(submitted).toEqual([]);
    await expect.element(screen.getByText("Needs you · 0")).toBeVisible();
    await expect.element(screen.getByText("Pick a paint color")).not.toBeInTheDocument();
  });

  it("sends on Enter, but not on Shift+Enter or with an empty note", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const { cancelled, onCancelCard } = cancelRecorder();
    const groups = paintCard({ clickOnly: false, owner: true });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
        onCancelCard={onCancelCard}
      />,
    );
    const note = screen.getByLabelText("Note for Pick a paint color");
    await userEvent.type(note, "{Enter}");
    expect(asked).toEqual([]);
    expect(cancelled).toEqual([]);

    await userEvent.type(note, "Is there{Shift>}{Enter}{/Shift}a cheaper paint?");
    expect(asked).toEqual([]);
    await expect.element(note).toHaveValue("Is there\na cheaper paint?");

    await note.fill("Is there a cheaper paint?");
    await userEvent.type(note, "{Enter}");
    expect(asked).toEqual([
      { owner: { environmentId: env, threadId: "thread-shed" }, text: cheaperClearedQuestion },
    ]);
    expect(cancelled).toEqual([{ runId: "paint-1", reason: ASK_BACK_CANCEL_REASON }]);
    expect(submitted).toEqual([]);
  });

  it("sends and cancels a one-way clickOnly card without answering, even when armed or canAnswer is false", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const { cancelled, onCancelCard } = cancelRecorder();
    const groups = paintCard({ clickOnly: true, owner: true });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
        onCancelCard={onCancelCard}
      />,
    );
    const note = screen.getByLabelText("Note for Pick a paint color");
    await screen.getByRole("button", { name: "Barn red" }).click();
    await expect.element(screen.getByText("Confirm Barn red?")).toBeVisible();

    await note.fill("Is there a cheaper paint?");
    await screen.getByRole("button", { name: "Ask back" }).click();
    expect(asked).toHaveLength(1);
    expect(cancelled).toEqual([{ runId: "paint-1", reason: ASK_BACK_CANCEL_REASON }]);
    expect(submitted).toEqual([]);
    await expect.element(screen.getByText("Confirm Barn red?")).not.toBeInTheDocument();

    // Ask back remains usable when answer permission is unavailable.
    await screen.rerender(
      <WorkflowDecisionCardList
        cards={groups.active}
        canAnswer={false}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
        onCancelCard={onCancelCard}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Sage green" })).toBeDisabled();
    await expect.element(note).toBeEnabled();
    await note.fill("Does red fade in the sun?");
    await screen.getByRole("button", { name: "Ask back" }).click();
    expect(asked).toHaveLength(2);
    expect(cancelled).toHaveLength(2);
    expect(submitted).toEqual([]);
  });

  it("skips cancel when send fails, and keeps card with error when cancel fails or lacks permission", async () => {
    const sendFail = askBackRecorder("The shed thread is offline.");
    const cancelSpy = cancelRecorder();
    const groups = paintCard({ clickOnly: false, owner: true });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async () => null}
        onAskBack={sendFail.onAskBack}
        onCancelCard={cancelSpy.onCancelCard}
      />,
    );
    const note = screen.getByLabelText("Note for Pick a paint color");
    await note.fill("Is there a cheaper paint?");
    await screen.getByRole("button", { name: "Ask back" }).click();
    expect(sendFail.asked).toHaveLength(1);
    expect(cancelSpy.cancelled).toEqual([]);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The shed thread is offline.");
    await expect.element(note).toHaveValue("Is there a cheaper paint?");
    await expect.element(screen.getByText(/Sent to/)).not.toBeInTheDocument();

    // Send succeeds, cancel fails: keep card visible and surface partial-failure alert.
    const sendOk = askBackRecorder();
    const cancelFail = cancelRecorder("Workflow service busy");
    await screen.rerender(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async () => null}
        onAskBack={sendOk.onAskBack}
        onCancelCard={cancelFail.onCancelCard}
      />,
    );
    await screen.getByRole("button", { name: "Ask back" }).click();
    expect(sendOk.asked).toHaveLength(1);
    expect(cancelFail.cancelled).toEqual([{ runId: "paint-1", reason: ASK_BACK_CANCEL_REASON }]);
    await expect.element(note).toHaveValue("");
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Sent to Shed lead, but could not clear the card: Workflow service busy");
    await expect.element(screen.getByRole("status")).not.toBeInTheDocument();

    // Missing cancel permission: send open-card text, never call cancel, show clear alert.
    const sendNoPerm = askBackRecorder();
    const cancelNoPerm = cancelRecorder();
    await screen.rerender(
      <WorkflowDecisionCardList
        cards={groups.active}
        canCancel={false}
        onAnswer={async () => null}
        onAskBack={sendNoPerm.onAskBack}
        onCancelCard={cancelNoPerm.onCancelCard}
      />,
    );
    await note.fill("Is there a cheaper paint?");
    await screen.getByRole("button", { name: "Ask back" }).click();
    expect(sendNoPerm.asked).toEqual([
      { owner: { environmentId: env, threadId: "thread-shed" }, text: cheaperOpenQuestion },
    ]);
    expect(cancelNoPerm.cancelled).toEqual([]);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Sent to Shed lead, but could not clear the card because cancel permission is unavailable.",
      );
  });

  it("does not cancel non-decision-card workflows on Ask back", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const { cancelled, onCancelCard } = cancelRecorder();
    const groups = paintCard({ clickOnly: false, owner: true, workflow: "release-pipeline" });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
        onCancelCard={onCancelCard}
      />,
    );
    const note = screen.getByLabelText("Note for Pick a paint color");
    await note.fill("Is there a cheaper paint?");
    await screen.getByRole("button", { name: "Ask back" }).click();

    expect(asked).toEqual([
      { owner: { environmentId: env, threadId: "thread-shed" }, text: cheaperOpenQuestion },
    ]);
    expect(cancelled).toEqual([]);
    expect(submitted).toEqual([]);
    await expect.element(screen.getByText("Sent to Shed lead")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sage green" })).toBeEnabled();
  });

  it("prevents double-submit and locks choices while Ask back or answer is in flight", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const asked: Array<{ owner: ScopedThreadRef; text: string }> = [];
    const cancelled: WorkflowCancelPayload[] = [];
    const askGate = deferred<string | null>();
    const answerGate = deferred<string | null>();
    const groups = paintCard({ clickOnly: false, owner: true });

    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return answerGate.promise;
        }}
        onAskBack={async (owner, text) => {
          asked.push({ owner, text });
          return askGate.promise;
        }}
        onCancelCard={async (input) => {
          cancelled.push(input);
          return null;
        }}
      />,
    );
    const note = screen.getByLabelText("Note for Pick a paint color");
    const askBackButton = screen.getByRole("button", { name: /Ask back/ });
    const sageButton = screen.getByRole("button", { name: /Sage green/ });

    await note.fill("Is there a cheaper paint?");
    await askBackButton.click();
    await expect.element(askBackButton).toBeDisabled();
    await expect.element(sageButton).toBeDisabled();
    await userEvent.type(note, "{Enter}");
    expect(asked).toHaveLength(1);
    expect(submitted).toEqual([]);

    askGate.resolve(null);
    await expect.element(sageButton).toBeEnabled();
    expect(cancelled).toEqual([{ runId: "paint-1", reason: ASK_BACK_CANCEL_REASON }]);

    // Now start an answer and verify Ask back stays locked until answer settles.
    await note.fill("Follow-up note");
    await sageButton.click();
    await expect.element(askBackButton).toBeDisabled();
    await expect.element(note).toBeDisabled();
    expect(submitted).toHaveLength(1);
    expect(asked).toHaveLength(1);

    answerGate.resolve(null);
    await expect.element(sageButton).toBeEnabled();
  });

  it("offers no Ask back without an owner thread and Enter sends nothing", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const groups = paintCard({ clickOnly: false, owner: false });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
      />,
    );
    const note = screen.getByLabelText("Note for Pick a paint color");
    await expect
      .element(note)
      .toHaveAttribute("placeholder", "Optional note · goes with your choice");
    await expect.element(screen.getByRole("button", { name: "Ask back" })).not.toBeInTheDocument();
    await userEvent.type(note, "Is there a cheaper paint?{Enter}");
    expect(asked).toEqual([]);
    expect(submitted).toEqual([]);
  });
});

const doorCard = (input: {
  readonly clickOnly?: boolean;
  readonly ownerTitle?: string;
  readonly title?: string;
  readonly pictures?: boolean;
}) =>
  workflowDecisionCards(env, {
    runs: [makeRun("door-1", "Paint shop")],
    questions: [
      makeQuestion("door-1", {
        title: input.title ?? "Paint shop, color pick for the front door",
        kind: input.clickOnly ? "one-way" : "pick",
        choices: ["Sage green", "Barn red"],
        data: {
          body: "Three door colors are in the thread.",
          kind: input.clickOnly ? "one-way" : "pick",
          clickOnly: input.clickOnly ?? false,
          ownerThreadId: "thread-paint",
          ownerThreadTitle: input.ownerTitle ?? "Paint shop: color pick",
          choiceMeta: [
            {
              value: "Sage green",
              recommended: true,
              ...(input.pictures ? { preview: lampSvg("#7d9a6f") } : {}),
            },
            {
              value: "Barn red",
              recommended: false,
              ...(input.pictures ? { preview: lampSvg("#8c2f2f") } : {}),
            },
          ],
        },
      }),
    ],
  });

const DOOR_TITLE = "Paint shop, color pick for the front door";

describe("WorkflowDecisionCards Design Area", () => {
  it("opens the viewer from the card text and its title, never from its controls", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const groups = doorCard({});
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
      />,
    );
    const area = page.getByRole("dialog", { name: DOOR_TITLE });
    const note = screen.getByLabelText(`Note for ${DOOR_TITLE}`);

    await note.click();
    await note.fill("Is there a cheaper paint?");
    await screen.getByRole("button", { name: "Ask back" }).click();
    expect(asked).toHaveLength(1);
    await screen.getByText(/Sent to/).click();
    await screen.getByRole("button", { name: /Barn red/ }).click();
    expect(submitted).toEqual([{ runId: "door-1", name: "decision", choice: "Barn red" }]);
    await expect.element(area).not.toBeInTheDocument();

    await screen.getByText("Three door colors are in the thread.").click();
    await expect.element(area).toBeVisible();
    await area.getByRole("button", { name: "Tasks" }).click();
    await expect.element(area).not.toBeInTheDocument();

    await screen.getByRole("button", { name: DOOR_TITLE }).click();
    await expect.element(area).toBeVisible();
  });

  it("shows the card's own pictures first and picks from the viewer on a normal card", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const groups = doorCard({ pictures: true });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
      />,
    );
    await screen.getByText("Three door colors are in the thread.").click();
    const area = page.getByRole("dialog", { name: DOOR_TITLE });
    await expect.element(area.getByRole("img", { name: "Sage green" }).first()).toBeVisible();
    await expect.element(area.getByRole("img", { name: "Barn red" }).first()).toBeVisible();
    await area.getByRole("button", { name: "Choose Barn red" }).click();
    expect(submitted).toEqual([{ runId: "door-1", name: "decision", choice: "Barn red" }]);
  });

  it("arms and confirms a one-way card in 2 clicks inside Design Area while blocking keyboard shortcuts", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const groups = doorCard({ clickOnly: true, pictures: true });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
      />,
    );
    // Plain text in the confirm row keeps its job too.
    await screen.getByRole("button", { name: "See Barn red big" }).click();
    const big = page.getByRole("dialog", { name: DOOR_TITLE });
    await big.getByRole("button", { name: "Choose Barn red" }).click();
    await screen.getByText("Confirm Barn red?").click();
    await expect.element(page.getByRole("dialog", { name: DOOR_TITLE })).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByRole("dialog", { name: DOOR_TITLE })).not.toBeInTheDocument();

    await screen.getByText("Three door colors are in the thread.").click();
    const area = page.getByRole("dialog", { name: DOOR_TITLE });
    await expect.element(area.getByRole("img", { name: "Barn red" }).first()).toBeVisible();
    // Never shows Recommended / Suggested styling on a one-way card.
    await expect.element(area.getByText("Recommended")).not.toBeInTheDocument();
    await expect.element(area.getByText("Suggested")).not.toBeInTheDocument();

    // Negative case 1: number keys never arm or answer a one-way card inside Design Area.
    await userEvent.keyboard("1");
    await userEvent.keyboard("2");
    expect(submitted).toEqual([]);
    expect(area.element().querySelector("[data-design-one-way-confirm]")).toBeNull();

    // Step 1: clicking a choice arms the inline confirm bar without submitting.
    await area.getByRole("button", { name: "Choose Barn red" }).click();
    expect(submitted).toEqual([]);
    await expect.element(area.getByRole("button", { name: 'Confirm "Barn red"' })).toBeVisible();

    // Negative case 2: Cancel disarms cleanly without submitting.
    await area.getByRole("button", { name: "Cancel" }).click();
    expect(submitted).toEqual([]);
    expect(area.element().querySelector("[data-design-one-way-confirm]")).toBeNull();

    // Step 1 + Step 2: arm Sage green and click Confirm to submit once.
    await area.getByRole("button", { name: "Choose Sage green" }).click();
    await area.getByRole("button", { name: 'Confirm "Sage green"' }).click();
    expect(submitted).toEqual([{ runId: "door-1", name: "decision", choice: "Sage green" }]);
  });

  it("captures spoken card-note feedback into the Design Area Ask back draft without answering a one-way card", async () => {
    const submitted: WorkflowAnswerPayload[] = [];
    const { asked, onAskBack } = askBackRecorder();
    const groups = doorCard({ clickOnly: true });
    await using screen = await render(
      <WorkflowDecisionCardList
        cards={groups.active}
        onAnswer={async (input) => {
          submitted.push(input);
          return null;
        }}
        onAskBack={onAskBack}
      />,
    );

    await screen.getByRole("button", { name: DOOR_TITLE }).click();
    const area = page.getByRole("dialog", { name: DOOR_TITLE });
    const noteInput = area.getByLabelText("Speak note to card");
    await expect.element(noteInput).toHaveAttribute("data-card-note-input", "true");

    // Spoken note via window event lands in Ask back draft and never arms or answers.
    window.dispatchEvent(
      new CustomEvent(CARD_NOTE_APPEND_EVENT, {
        detail: { cardKey: null, text: "Check if matte finish is in stock." },
      }),
    );
    await expect.element(noteInput).toHaveValue("Check if matte finish is in stock.");
    expect(appendCardNote(groups.active[0]!.key, "Also check drying time.")).toBe(true);
    await expect
      .element(noteInput)
      .toHaveValue("Check if matte finish is in stock. Also check drying time.");
    expect(submitted).toEqual([]);
    expect(area.element().querySelector("[data-design-one-way-confirm]")).toBeNull();

    // Ask back sends the spoken feedback to the owning thread without answering the card.
    await area.getByRole("button", { name: "Ask back" }).click();
    expect(asked).toHaveLength(1);
    expect(asked[0]?.text).toContain("Check if matte finish is in stock. Also check drying time.");
    expect(submitted).toEqual([]);
  });

  it("offers no viewer without an owner thread", async () => {
    const groups = paintCard({ clickOnly: false, owner: false });
    await using screen = await render(
      <WorkflowDecisionCardList cards={groups.active} onAnswer={async () => null} />,
    );
    await screen.getByText("Pick a paint color").click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Pick a paint color" }))
      .not.toBeInTheDocument();
  });
});

describe("WorkflowDecisionCards header and badge", () => {
  it("deduplicates owner-in-title, shows distinct owners, wraps long titles, and guards Recommended badges", async () => {
    const groups = doorCard({});
    await using screen = await render(
      <div style={{ width: 260 }}>
        <WorkflowDecisionCardList cards={groups.active} onAnswer={async () => null} />
      </div>,
    );
    await expect.element(screen.getByRole("button", { name: DOOR_TITLE })).toBeVisible();
    await expect.element(screen.getByText("Paint shop: color pick")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Sage green/ }).getByText("Recommended"))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Barn red/ }).getByText("Recommended"))
      .not.toBeInTheDocument();

    const longTitle =
      "Paint shop, color pick for the front door, the side gate and the little shed by the pond";
    const distinct = doorCard({ ownerTitle: "Garden shed", title: longTitle });
    await screen.rerender(
      <div style={{ width: 260 }}>
        <WorkflowDecisionCardList cards={distinct.active} onAnswer={async () => null} />
      </div>,
    );
    await expect.element(screen.getByText("Garden shed")).toBeVisible();
    await expect.element(screen.getByText(/Garden shed · /)).not.toBeInTheDocument();
    const heading = screen.getByRole("button", { name: longTitle });
    await expect.element(heading).toBeVisible();
    const element = heading.element() as HTMLElement;
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
    expect(getComputedStyle(element).textOverflow).not.toBe("ellipsis");
    expect(element.getBoundingClientRect().height).toBeGreaterThan(30);

    const oneWay = doorCard({ clickOnly: true });
    await screen.rerender(
      <WorkflowDecisionCardList cards={oneWay.active} onAnswer={async () => null} />,
    );
    await expect.element(screen.getByRole("button", { name: "Sage green" })).toBeVisible();
    await expect.element(screen.getByText("Recommended")).not.toBeInTheDocument();
  });
});
