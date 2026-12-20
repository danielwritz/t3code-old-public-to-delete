import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import {
  appendCardNote,
  CARD_NOTE_APPEND_EVENT,
  QuestionDesign,
  type DesignCardNoteDraft,
} from "./DesignArea";
import { CardNote } from "./CardNote";
import type { DesignCardLink, TurnEntry } from "./designArea.logic";
import type { ScreenSightRefReader } from "../../voice-mode/screenSight/screenSightBridge";

const thread = { environmentId: EnvironmentId.make("garden"), threadId: ThreadId.make("lamps") };
const QUESTION = "Which lamp suits the garden path?";

const question = {
  id: "lamp",
  header: "Lamp",
  question: QUESTION,
  multiSelect: false,
  options: [
    { label: "Brass (Recommended)", description: "A warm light by the gate." },
    { label: "Green", description: "Blends with the hedge." },
    { label: "Blue", description: "Cool light for the bench." },
  ],
};

// The layout choice is saved on this device, so each test starts from the default.
function setup() {
  window.localStorage.removeItem("t3code:design-area-layout:v1");
  return { onPick: vi.fn(), onNext: vi.fn() };
}

type Asked = Parameters<typeof QuestionDesign>[0]["questions"][number];

function Opener({
  onPick,
  onNext,
  asked = question,
  entries = [],
  body,
  links,
  oneWay,
  onConfirmOneWay,
  reasonRequired,
  note,
  disabled = false,
  onOpenFileLink,
  screenSightReader,
  onJumpToOriginThread,
  context,
  proofMissing,
}: ReturnType<typeof setup> & {
  asked?: Asked;
  entries?: TurnEntry[];
  body?: string | null;
  links?: ReadonlyArray<DesignCardLink>;
  oneWay?: boolean;
  onConfirmOneWay?: (value: string, reason: string) => void;
  reasonRequired?: ReadonlyArray<string>;
  note?: DesignCardNoteDraft;
  disabled?: boolean;
  onOpenFileLink?: (path: string) => Promise<boolean>;
  screenSightReader?: ScreenSightRefReader;
  onJumpToOriginThread?: () => void;
  context?: ReadonlyArray<string>;
  proofMissing?: boolean;
}) {
  const [from, setFrom] = useState<HTMLElement | null>(null);
  const [typed, setTyped] = useState("");
  return (
    <>
      <button type="button" onClick={(event) => setFrom(event.currentTarget)}>
        Garden lamps
      </button>
      {from ? (
        <QuestionDesign
          thread={thread}
          from={from}
          onClose={() => setFrom(null)}
          asker="Garden path"
          requestId={RuntimeRequestId.make("lamps")}
          questions={[asked]}
          index={0}
          selected={[]}
          typed={typed}
          canAdvance={typed.trim() !== ""}
          isLast
          disabled={disabled}
          error={null}
          onPick={onPick}
          onNext={onNext}
          onBack={() => undefined}
          onType={setTyped}
          onSendNotes={() => undefined}
          entries={entries}
          loading={false}
          body={body}
          links={links}
          oneWay={oneWay}
          onConfirmOneWay={onConfirmOneWay}
          reasonRequired={reasonRequired}
          note={note}
          onOpenFileLink={onOpenFileLink}
          screenSightReader={screenSightReader}
          onJumpToOriginThread={onJumpToOriginThread}
          context={context}
          proofMissing={proofMissing}
        />
      ) : null}
    </>
  );
}

it("opens a plain-text question big, with every option's words, without answering", async () => {
  const props = setup();
  await using screen = await render(<Opener {...props} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });
  await expect.element(area.getByRole("button", { name: "Choose Brass" })).toBeVisible();
  await expect.element(area.getByText("Suggested", { exact: true })).toBeVisible();
  await expect.element(area.getByText("Blends with the hedge.", { exact: true })).toBeVisible();
  expect(props.onPick).not.toHaveBeenCalled();
});

it("answers once when an option is double-clicked", async () => {
  const props = setup();
  await using screen = await render(<Opener {...props} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  await userEvent.dblClick(page.getByRole("button", { name: "Choose Green" }));
  expect(props.onPick).toHaveBeenCalledTimes(1);
  expect(props.onPick).toHaveBeenCalledWith("Green");
});

it("closes on Escape and gives focus back to the card", async () => {
  const props = setup();
  await using screen = await render(<Opener {...props} />);
  const opener = screen.getByRole("button", { name: "Garden lamps" });
  await opener.click();
  await expect.element(page.getByRole("dialog", { name: QUESTION })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog", { name: QUESTION })).not.toBeInTheDocument();
  await expect.element(opener).toHaveFocus();
  expect(props.onPick).not.toHaveBeenCalled();
});

it("keeps a half-written answer across layouts and remembers the layout", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  // Words of their own give the layouts something to compare.
  const asked = {
    ...question,
    options: question.options.map((option) => ({ ...option, preview: `${option.label} light.` })),
  };
  await using screen = await render(<Opener {...props} asked={asked} />);
  const opener = screen.getByRole("button", { name: "Garden lamps" });
  await opener.click();
  await userEvent.type(page.getByRole("textbox", { name: "Change something" }), "Warmer light");
  await page.getByRole("button", { name: "One big" }).click();
  await expect
    .element(page.getByRole("textbox", { name: "Change something" }))
    .toHaveValue("Warmer light");
  await userEvent.keyboard("{Escape}");
  await opener.click();
  await expect
    .element(page.getByRole("button", { name: "One big" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(props.onNext).not.toHaveBeenCalled();
});

it("picks with a number key, but not while typing", async () => {
  const props = setup();
  await using screen = await render(<Opener {...props} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const field = page.getByRole("textbox", { name: "Change something" });
  await userEvent.type(field, "3");
  await expect.element(field).toHaveValue("3");
  expect(props.onPick).not.toHaveBeenCalled();
  (page.getByRole("button", { name: "Choose Blue" }).element() as HTMLElement).focus();
  await userEvent.keyboard("2");
  expect(props.onPick).toHaveBeenCalledTimes(1);
  expect(props.onPick).toHaveBeenCalledWith("Green");
});

it("keeps the number keys after a click on plain text", async () => {
  const props = setup();
  const behind = vi.fn();
  document.addEventListener("keydown", behind);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", behind),
  };
  await using screen = await render(<Opener {...props} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  await page.getByRole("heading", { name: QUESTION }).click();
  await userEvent.keyboard("2");
  expect(props.onPick.mock.calls).toEqual([["Green"]]);
  expect(behind.mock.calls.map(([event]) => event.defaultPrevented)).toEqual([true]);
});

it("shows one column of tall buttons at 390 px, without the layout choice", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(390, 844);
  await using screen = await render(<Opener {...props} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const choose = page.getByRole("button", { name: "Choose Brass" });
  await expect.element(choose).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Board" })).not.toBeInTheDocument();
  expect(choose.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  const green = page.getByRole("button", { name: "Choose Green" }).element();
  expect(green.getBoundingClientRect().top).toBeGreaterThan(
    choose.element().getBoundingClientRect().bottom,
  );
});

it("shows each option's own draft beside what came before", async () => {
  const props = setup();
  const asked = {
    ...question,
    question: "Which reply goes to the library?",
    options: [
      { label: "Yes", description: "Until nine.", preview: "The lamps stay on until nine." },
      { label: "No", description: "Not now.", preview: "The lamps go off at eight." },
    ],
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  const text = "The library wrote:\n\n> Can the reading lamps stay on?";
  await using screen = await render(
    <Opener {...props} asked={asked} entries={[{ kind: "text", text }]} />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  await page.getByRole("button", { name: "One big" }).click();

  await expect.element(page.getByText("Can the reading lamps stay on?")).toBeVisible();
  await expect.element(page.getByText("The lamps stay on until nine.")).toBeVisible();
  await page.getByRole("button", { name: "No", exact: true }).click();
  await expect.element(page.getByText("The lamps go off at eight.")).toBeVisible();
  await expect.element(page.getByText("Can the reading lamps stay on?")).toBeVisible();
  await expect.element(page.getByText("They wrote")).not.toBeInTheDocument();
  expect(props.onPick).not.toHaveBeenCalled();
});

it("shows the next or previous option in One big with Left and Right, without answering", async () => {
  const props = setup();
  const asked = {
    ...question,
    options: question.options.map((option) => ({
      ...option,
      preview: `The ${option.label.split(" ")[0]} lamp by the path.`,
    })),
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(<Opener {...props} asked={asked} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  // A mouse click on a layout leaves the arrows to the pictures.
  await page.getByRole("button", { name: "One big" }).click();
  const pressed = (name: string) =>
    expect
      .element(page.getByRole("button", { name, exact: true }))
      .toHaveAttribute("aria-pressed", "true");

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByText("The Green lamp by the path.")).toBeVisible();
  await pressed("Green");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await pressed("Blue");
  await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
  await userEvent.click(page.getByRole("textbox", { name: "Change something" }));
  await userEvent.keyboard("{ArrowRight}");
  await pressed("Blue");
  expect(props.onPick).not.toHaveBeenCalled();
});

const LAYOUT_KEY = "t3code:design-area-layout:v1";
const gardenPage: TurnEntry = {
  kind: "page",
  page: { attachmentId: "garden-page", title: "Lamps by the path", height: 400 },
};
const pageArea = page.getByRole("region", { name: "Lamps by the path" });

it("opens a question with only a page on that page, even with Board used last", async () => {
  const props = setup();
  const keys = vi.fn();
  document.addEventListener("keydown", keys);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", keys),
  };
  window.localStorage.setItem(LAYOUT_KEY, JSON.stringify("board"));
  // Words of their own, so One big would have items for Left and Right to step through.
  const asked = {
    ...question,
    options: question.options.map((option) => ({ ...option, preview: `${option.label} light.` })),
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  const next = { ...asked, id: "bench", question: "Which bench goes by the pond?" };
  await using screen = await render(<Opener {...props} asked={asked} entries={[gardenPage]} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();

  await expect.element(pageArea).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Page", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByRole("button", { name: "Board" })).not.toBeInTheDocument();
  await expect.element(page.getByText("Nothing else was shown")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Choose Brass" })).toBeVisible();
  expect(window.localStorage.getItem(LAYOUT_KEY)).toBe(JSON.stringify("board"));
  // Left and Right belong to One big only.
  await userEvent.keyboard("{ArrowRight}");
  expect(keys.mock.calls.map(([event]) => [event.key, event.defaultPrevented])).toEqual([
    ["ArrowRight", false],
  ]);
  await expect.element(pageArea).toBeVisible();

  // The next question has no page, so it opens on the layout used last, as before.
  await screen.rerender(<Opener {...props} asked={next} />);
  await expect
    .element(page.getByRole("button", { name: "Board" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByRole("button", { name: "Page", exact: true }))
    .not.toBeInTheDocument();
  expect(props.onPick).not.toHaveBeenCalled();
});

it("keeps a hand-picked layout for that question only, and reaches the page by keys", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  const draftedOptions = question.options.map((option) => ({
    ...option,
    preview: `${option.label} light.`,
  }));
  const drafted = { ...question, options: draftedOptions };
  const next = {
    ...question,
    id: "bench",
    question: "Which bench goes by the pond?",
    options: draftedOptions,
  };
  await using screen = await render(<Opener {...props} asked={drafted} entries={[gardenPage]} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const pageToggle = page.getByRole("button", { name: "Page", exact: true });
  await expect.element(pageToggle).toHaveAttribute("aria-pressed", "true");

  (pageToggle.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("button", { name: "Side by side" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("button", { name: "Side by side" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(pageArea).not.toBeInTheDocument();
  expect(window.localStorage.getItem(LAYOUT_KEY)).toBe(JSON.stringify("side"));

  // Without text before the question, the page stays one click away.
  await page.getByRole("button", { name: "Open page" }).click();
  await expect.element(pageArea).toBeVisible();
  await page.getByRole("button", { name: "One big" }).click();
  await expect.element(page.getByText("Nothing else was shown")).not.toBeInTheDocument();
  await expect.element(page.getByText("Brass (Recommended) light.")).toBeVisible();

  await screen.rerender(<Opener {...props} asked={next} entries={[gardenPage]} />);
  await expect.element(pageArea).toBeVisible();
  await expect.element(pageToggle).toHaveAttribute("aria-pressed", "true");
  expect(props.onPick).not.toHaveBeenCalled();
});

const mockupSvg = (color: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#f5f1e8"/><circle cx="320" cy="150" r="68" fill="${color}"/><rect x="304" y="218" width="32" height="90" fill="#444"/></svg>`,
  )}`;

it("shows a single visual big above the choices in Side by side, and keeps keys and Show the browser working", async () => {
  const props = setup();
  const asked = {
    id: "mockup",
    header: "Mockup",
    question: "How does this porch lamp mockup look?",
    multiSelect: false,
    options: [
      { label: "Use this look", description: "Keep the brass porch lamp." },
      { label: "Try another", description: "Make a fresh mockup." },
    ],
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(
    <Opener
      {...props}
      asked={asked}
      entries={[
        { kind: "browser", tabId: null },
        { kind: "text", text: `![Porch lamp mockup](${mockupSvg("#c9a227")})` },
      ]}
    />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: asked.question });
  const hero = area.element().querySelector<HTMLElement>("[data-design-shown-hero]");
  expect(hero).not.toBeNull();
  await expect.element(area.getByRole("img", { name: "Porch lamp mockup" })).toBeVisible();
  await expect.element(area.getByText("Also shown", { exact: true })).not.toBeInTheDocument();
  await expect.element(area.getByRole("button", { name: "Show the browser" })).toBeVisible();

  const heroRect = hero!.getBoundingClientRect();
  const chooseRect = area
    .getByRole("button", { name: "Choose Use this look" })
    .element()
    .getBoundingClientRect();
  expect(heroRect.width).toBeGreaterThan(600);
  expect(heroRect.bottom).toBeLessThanOrEqual(chooseRect.top);

  // Clicking plain caption text inside the hero keeps number shortcuts inside Design Area.
  await area.getByText("Porch lamp mockup", { exact: true }).click();
  await userEvent.keyboard("2");
  expect(props.onPick).toHaveBeenCalledTimes(1);
  expect(props.onPick).toHaveBeenCalledWith("Try another");
});

it("lays out two loose visuals beside each other on desktop, stacked on mobile, and keeps Also shown when options have pictures", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  const twoLoose = [
    `![Morning porch](${mockupSvg("#c9a227")})`,
    `![Evening porch](${mockupSvg("#3f7d4e")})`,
  ].join("\n\n");
  await using screen = await render(
    <Opener {...props} entries={[{ kind: "text", text: twoLoose }]} />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });
  const morning = area.getByRole("img", { name: "Morning porch" }).element();
  const evening = area.getByRole("img", { name: "Evening porch" }).element();
  expect(area.element().querySelector("[data-design-shown-hero]")).not.toBeNull();
  await expect.element(area.getByText("Also shown", { exact: true })).not.toBeInTheDocument();
  expect(evening.getBoundingClientRect().left).toBeGreaterThan(
    morning.getBoundingClientRect().right - 1,
  );

  await page.viewport(390, 844);
  await vi.waitFor(() => {
    expect(evening.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      morning.getBoundingClientRect().bottom - 1,
    );
  });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);

  // Negative case: paired option pictures keep loose extras in "Also shown", never in ShownHero.
  const pairedPlusExtra = [
    `![Brass](${mockupSvg("#c9a227")})`,
    `![Green](${mockupSvg("#3f7d4e")})`,
    `![Path today](${mockupSvg("#4b6cb7")})`,
  ].join("\n\n");
  await page.viewport(1280, 800);
  await screen.rerender(<Opener {...props} entries={[{ kind: "text", text: pairedPlusExtra }]} />);
  await expect.element(area.getByText("Also shown", { exact: true })).toBeVisible();
  expect(area.element().querySelector("[data-design-shown-hero]")).toBeNull();
  await expect.element(area.getByRole("img", { name: "Path today" })).toBeVisible();

  // Second negative case: paired option pictures alone render neither ShownHero nor Also shown.
  const pairedOnly = [
    `![Brass](${mockupSvg("#c9a227")})`,
    `![Green](${mockupSvg("#3f7d4e")})`,
  ].join("\n\n");
  await screen.rerender(<Opener {...props} entries={[{ kind: "text", text: pairedOnly }]} />);
  expect(area.element().querySelector("[data-design-shown-hero]")).toBeNull();
  await expect.element(area.getByText("Also shown", { exact: true })).not.toBeInTheDocument();
});

it("opens a browser-only question on the live tab, isolates keys inside it, and keeps Page first when both exist", async () => {
  const props = setup();
  window.localStorage.setItem(LAYOUT_KEY, JSON.stringify("board"));
  reconcilePreviewServerSessions(thread, {
    sessions: [],
    serverEpoch: "garden-1",
    revision: 1,
  });
  using _preview = {
    [Symbol.dispose]: () => resetPreviewStateForTests(),
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Opener {...props} entries={[{ kind: "browser", tabId: null }]} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  expect(area.element().querySelector("[data-live-browser]")).not.toBeNull();
  await expect
    .element(area.getByRole("button", { name: "Back to the options" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(area.getByText("The browser tab for this question is closed.", { exact: true }))
    .toBeVisible();
  await expect.element(area.getByRole("button", { name: "Choose Brass" })).toBeVisible();

  // Keys pressed inside the live browser area do not answer the question or close Design Area.
  const openBrowser = area.getByRole("button", { name: "Open the thread's browser" });
  (openBrowser.element() as HTMLElement).focus();
  await userEvent.keyboard("1");
  await userEvent.keyboard("{Escape}");
  expect(props.onPick).not.toHaveBeenCalled();
  await expect.element(area).toBeVisible();

  // Back to the options leaves the live tab and switches the button to Show the browser.
  await area.getByRole("button", { name: "Back to the options" }).click();
  expect(area.element().querySelector("[data-live-browser]")).toBeNull();
  await expect
    .element(area.getByRole("button", { name: "Show the browser" }))
    .toHaveAttribute("aria-pressed", "false");

  // With a Page-only review and a browser tab, Page opens first, the layout switcher stays hidden,
  // and Show the browser / Back to the page toggle cleanly between both surfaces.
  const next = { ...question, id: "bench", question: "Which bench goes by the pond?" };
  await screen.rerender(
    <AppAtomRegistryProvider>
      <Opener {...props} asked={next} entries={[{ kind: "browser", tabId: null }, gardenPage]} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(pageArea).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Side by side" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Show the browser" })).toBeVisible();
  await page.getByRole("button", { name: "Show the browser" }).click();
  expect(
    page
      .getByRole("dialog", { name: next.question })
      .element()
      .querySelector("[data-live-browser]"),
  ).not.toBeNull();
  await page.getByRole("button", { name: "Back to the page" }).click();
  await expect.element(pageArea).toBeVisible();
  expect(props.onPick).not.toHaveBeenCalled();
});

it("shows card links, keeps card body above earlier pictures, and explains one-way lock", async () => {
  const props = setup();
  const openedFiles: string[] = [];
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);

  const cardBody = "Costs $40/mo. Goes live for the garden club right away.";
  const cardLinks: DesignCardLink[] = [
    { label: "Lamp spec", url: "https://example.com/lamp-spec" },
    { label: "Review sheet", url: "file:///D:/garden/review.html" },
    { label: "Outside file", url: "file:///D:/outside/private.txt" },
  ];

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ToastProvider>
        <AnchoredToastProvider>
          <Opener
            {...props}
            body={cardBody}
            links={cardLinks}
            oneWay
            disabled
            entries={[{ kind: "text", text: `![Porch lamp](${mockupSvg("#c9a227")})` }]}
            onOpenFileLink={async (path) => {
              openedFiles.push(path);
              return path.endsWith("review.html");
            }}
          />
        </AnchoredToastProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  // Links show under the question and are clickable; file:/// calls the handler and shows a toast when outside.
  const webLink = area.getByRole("link", { name: "Lamp spec" });
  await expect.element(webLink).toHaveAttribute("href", "https://example.com/lamp-spec");
  await area.getByRole("link", { name: "Review sheet" }).click();
  expect(openedFiles).toEqual(["D:/garden/review.html"]);
  await area.getByRole("link", { name: "Outside file" }).click();
  expect(openedFiles).toEqual(["D:/garden/review.html", "D:/outside/private.txt"]);
  await expect
    .element(page.getByText("This link is a local file T3 can't open here."))
    .toBeVisible();

  // Visual proof stays at the top above the card body and choices.
  const bodyEl = area.element().querySelector<HTMLElement>("[data-design-card-body]");
  const heroEl = area.element().querySelector<HTMLElement>("[data-design-shown-hero]");
  expect(bodyEl).not.toBeNull();
  expect(heroEl).not.toBeNull();
  await expect.element(area.getByText(cardBody)).toBeVisible();
  expect(heroEl!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    bodyEl!.getBoundingClientRect().top + 1,
  );

  // One-way reason line shows and choices stay disabled (clicks and number keys do nothing).
  await expect.element(area.getByRole("note")).toBeVisible();
  await expect.element(area.getByRole("button", { name: "Choose Brass" })).toBeDisabled();
  await userEvent.keyboard("1");
  expect(props.onPick).not.toHaveBeenCalled();

  // Negative case: a pick card with no links and no earlier pictures shows body, no links, and no one-way line.
  await screen.rerender(
    <AppAtomRegistryProvider>
      <ToastProvider>
        <AnchoredToastProvider>
          <Opener {...props} body={cardBody} links={[]} oneWay={false} disabled={false} />
        </AnchoredToastProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(area.getByText(cardBody)).toBeVisible();
  expect(area.element().querySelector("[data-design-card-links]")).toBeNull();
  expect(area.element().querySelector("[data-design-one-way]")).toBeNull();
  await expect.element(area.getByRole("button", { name: "Choose Brass" })).toBeEnabled();
});

it("shows a compact Screen Sight origin chip in Design Area with inline preview, thread jump, and focus safety", async () => {
  const props = setup();
  const jumped = vi.fn();
  const getRefManifest = vi.fn<ScreenSightRefReader["getRefManifest"]>(async () => ({
    status: "ok",
    manifest: {
      refId: "ss_20261218_163512_a3f1",
      createdAtIso: "2026-12-18T21:35:12.400Z",
      expiresAtIso: null,
      windowTitle: "Garden Lamps — Porch Timer",
      monitorLabel: "Left screen",
      durationMs: 2400,
      cursorFocusLabel: "Save Schedule",
      cursorFocusType: "Button",
      keyframes: [{ role: "peak", tRelMs: 400, filename: "kf_03_peak.jpg", cursorXY: [412, 628] }],
      contactSheet: null,
      clipMp4: null,
    },
  }));
  const getRefAssetBlob = vi.fn<ScreenSightRefReader["getRefAssetBlob"]>(async () => ({
    status: "ok",
    blob: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }),
    contentType: "image/jpeg",
  }));

  const entries: TurnEntry[] = [
    {
      kind: "screen-sight",
      messageId: "msg-1",
      ref: {
        refId: "ss_20261218_163512_a3f1",
        windowTitle: "Garden Lamps — Porch Timer",
        monitorLabel: "Left screen",
        durationLabel: "2.4s",
        keyframeCount: 4,
        hasClipHint: true,
        cursorLabel: "Save Schedule",
      },
    },
  ];

  await using screen = await render(
    <Opener
      {...props}
      entries={entries}
      screenSightReader={{ getRefManifest, getRefAssetBlob }}
      onJumpToOriginThread={jumped}
    />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  // Compact one-line origin chip is visible; zero fetches before Preview spot is clicked.
  const origin = area.element().querySelector<HTMLElement>("[data-design-screen-sight-origin]");
  expect(origin).not.toBeNull();
  await expect.element(area.getByText("From Screen Sight")).toBeVisible();
  await expect.element(area.getByText(/Garden Lamps — Porch Timer/)).toBeVisible();
  expect(getRefManifest).not.toHaveBeenCalled();

  // Preview spot expands inline and loads authenticated manifest/keyframes.
  await area.getByRole("button", { name: "Preview spot" }).click();
  await expect.element(area.getByRole("group", { name: "Screen Sight keyframes" })).toBeVisible();
  expect(getRefManifest).toHaveBeenCalledTimes(1);

  // View in thread calls jump handler; focus stays inside Design Area so number key still picks.
  await area.getByRole("button", { name: "View in thread" }).click();
  expect(jumped).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("2");
  expect(props.onPick).toHaveBeenCalledWith("Green");

  // Negative case: with no Screen Sight ref, zero origin chip is rendered.
  await screen.rerender(<Opener {...props} entries={[]} />);
  expect(area.element().querySelector("[data-design-screen-sight-origin]")).toBeNull();
});

it("keeps a short note whole, and opens a dense note on a brief with an accessible Show full note toggle", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);

  // 4-line summary with bottom links fits cleanly inside compact max-h-52 without clipping or a toggle.
  const fourLineBody = [
    [
      "Porch Lamp Growth Plan compares three brass finishes for the front path.",
      "Brass ships Tuesday at $140; green takes two extra weeks.",
      "No electrical rework needed on the existing porch post.",
    ].join("\n"),
    "Full plan: [plan.md](https://example.com/plan) · Visual report: [review.html](https://example.com/review)",
  ].join("\n\n");

  await using screen = await render(
    <Opener {...props} entries={[gardenPage]} body={fourLineBody} />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });
  const bodyContent = area.element().querySelector<HTMLElement>("[data-design-card-body-content]")!;
  expect(bodyContent.scrollHeight).toBeLessThanOrEqual(bodyContent.clientHeight + 2);
  expect(area.element().querySelector("[data-design-card-body-toggle]")).toBeNull();
  await expect.element(area.getByRole("link", { name: "review.html" })).toBeVisible();

  // Long overflowing note reveals Show full note -> expands -> Show less, keeping number shortcuts working.
  const longBody = [
    ...Array.from(
      { length: 8 },
      (_, index) => `Note ${index + 1}: Checking porch lamp wiring, finish, and warm glare spread.`,
    ),
    "Bottom link: [review.html](https://example.com/review)",
  ].join("\n\n");
  await screen.rerender(<Opener {...props} entries={[gardenPage]} body={longBody} />);

  // A dense note opens on its first two whole sentences, with its link still in view.
  const brief = area.element().querySelector<HTMLElement>("[data-design-card-brief]")!;
  expect(brief.textContent).toContain(
    "Note 1: Checking porch lamp wiring, finish, and warm glare spread. Note 2:",
  );
  await expect.element(area.getByRole("link", { name: "review.html" })).toBeVisible();
  await expect.element(area.getByText("Note 8:", { exact: false })).not.toBeInTheDocument();
  const toggle = area.getByRole("button", { name: "Show full note" });
  await expect.element(toggle).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect
    .element(area.getByRole("button", { name: "Show less" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(area.getByText("Note 8:", { exact: false })).toBeVisible();
  await expect.element(area.getByRole("link", { name: "review.html" })).toBeVisible();

  // Clicking Show less collapses back and keeps focus inside Design Area so number shortcuts work.
  await area.getByRole("button", { name: "Show less" }).click();
  await expect.element(area.getByRole("button", { name: "Show full note" })).toBeVisible();
  await userEvent.keyboard("2");
  expect(props.onPick).toHaveBeenCalledWith("Green");

  // A one-way card never opens on a brief: its whole note stays in the note box as before.
  await screen.rerender(<Opener {...props} entries={[gardenPage]} body={longBody} oneWay />);
  await expect.element(area.getByText("Note 8:", { exact: false })).toBeInTheDocument();
  expect(area.element().querySelector("[data-design-card-brief]")).toBeNull();
  const fullNote = area.element().querySelector("[data-design-card-body-content]");
  expect(fullNote?.textContent).toContain("Note 8:");
});

it("toggles Full width and Split beside the Tasks panel, and hides the toggle on mobile or inline", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);

  await using screen = await render(
    <div className="fixed inset-0 flex">
      <div className="flex-1" />
      <aside data-right-panel-surface-content className="w-[380px] shrink-0">
        <Opener {...props} entries={[gardenPage]} />
      </aside>
    </div>,
  );
  const opener = screen.getByRole("button", { name: "Garden lamps" });
  await opener.click();
  const area = page.getByRole("dialog", { name: QUESTION });

  // Split mode beside the right panel shows Full width button and leaves room for Tasks.
  const fullBtn = area.getByRole("button", { name: "Full width" });
  await expect.element(fullBtn).toBeVisible();
  await expect.element(fullBtn).toHaveAttribute("aria-pressed", "false");
  expect(area.element().getBoundingClientRect().right).toBeLessThanOrEqual(910);

  // Clicking Full width expands across the window; focus stays inside Design Area.
  await fullBtn.click();
  const splitBtn = area.getByRole("button", { name: "Split" });
  await expect.element(splitBtn).toBeVisible();
  await expect.element(splitBtn).toHaveAttribute("aria-pressed", "true");
  expect(area.element().getBoundingClientRect().right).toBeGreaterThanOrEqual(1270);

  // Toggling back to Split restores the sidebar gap; Escape still closes and returns focus.
  await splitBtn.click();
  await expect.element(area.getByRole("button", { name: "Full width" })).toBeVisible();
  expect(area.element().getBoundingClientRect().right).toBeLessThanOrEqual(910);
  await userEvent.keyboard("{Escape}");
  await expect.element(area).not.toBeInTheDocument();
  await expect.element(opener).toHaveFocus();

  // Negative case 1: mobile (space.end === 0) hides the Full width button.
  await page.viewport(390, 844);
  await opener.click();
  await expect.element(page.getByRole("dialog", { name: QUESTION })).toBeVisible();
  expect(document.querySelector("[data-design-full-width-toggle]")).toBeNull();
  await userEvent.keyboard("{Escape}");

  // Negative case 2: inline Design Area hides the Full width button even on desktop.
  await page.viewport(1280, 800);
  await screen.rerender(
    <QuestionDesign
      inline
      thread={thread}
      onClose={() => undefined}
      asker="Garden path"
      requestId={RuntimeRequestId.make("lamps-inline")}
      questions={[question]}
      index={0}
      selected={[]}
      typed=""
      canAdvance={false}
      isLast
      disabled={false}
      error={null}
      onPick={props.onPick}
      onNext={props.onNext}
      onBack={() => undefined}
      onType={() => undefined}
      onSendNotes={() => undefined}
      entries={[gardenPage]}
      loading={false}
    />,
  );
  expect(document.querySelector("[data-design-full-width-toggle]")).toBeNull();
});

it("hides Side by side and One big on a Page-only before/after review while keeping Page, choices, and Full width intact", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);

  const reviewQuestion = {
    id: "porch-redesign-page",
    header: "Porch Lamp Home Redesign",
    question: "Approve the Porch Lamp Home Redesign?",
    multiSelect: false,
    options: [
      { label: "Approve look", description: "Ship the updated porch lamp layout." },
      { label: "Request changes", description: "Adjust the warm glow before shipping." },
    ],
  };
  const reviewPage: TurnEntry = {
    kind: "page",
    page: {
      attachmentId: "porch-before-after",
      title: "Porch Lamp Home Redesign — Before & After",
      height: 440,
    },
  };

  await using screen = await render(
    <div className="fixed inset-0 flex">
      <div className="flex-1" />
      <aside data-right-panel-surface-content className="w-[380px] shrink-0">
        <Opener
          {...props}
          asked={reviewQuestion}
          entries={[
            { kind: "text", text: "Compare Before and After in the review page below." },
            reviewPage,
          ]}
        />
      </aside>
    </div>,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: reviewQuestion.question });

  await expect
    .element(area.getByRole("region", { name: "Porch Lamp Home Redesign — Before & After" }))
    .toBeVisible();
  await expect.element(area.getByRole("button", { name: "Full width" })).toBeVisible();
  await expect.element(area.getByRole("button", { name: "Choose Approve look" })).toBeVisible();
  await expect.element(area.getByRole("button", { name: "Choose Request changes" })).toBeVisible();
  await expect.element(area.getByRole("button", { name: "Side by side" })).not.toBeInTheDocument();
  await expect.element(area.getByRole("button", { name: "One big" })).not.toBeInTheDocument();
  await expect
    .element(area.getByRole("button", { name: "Page", exact: true }))
    .not.toBeInTheDocument();

  // Keyboard shortcuts still work after clicking the Full width toggle.
  await area.getByRole("button", { name: "Full width" }).click();
  await expect.element(area.getByRole("button", { name: "Split" })).toBeVisible();
  await userEvent.keyboard("1");
  expect(props.onPick).toHaveBeenCalledTimes(1);
  expect(props.onPick).toHaveBeenCalledWith("Approve look");
});

it("compares loose Before and After visuals side by side with compact OptionBar choices underneath", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);

  const reviewQuestion = {
    id: "porch-redesign-pics",
    header: "Porch Lamp Home Redesign",
    question: "Approve the Porch Lamp Home Redesign?",
    multiSelect: false,
    options: [
      { label: "Approve look", description: "Ship the updated porch lamp layout." },
      { label: "Request changes", description: "Adjust the warm glow before shipping." },
    ],
  };
  const beforeAfterText = [
    `![Before](${mockupSvg("#8a817c")})`,
    `![After](${mockupSvg("#d99b26")})`,
  ].join("\n\n");

  await using screen = await render(
    <Opener
      {...props}
      asked={reviewQuestion}
      entries={[{ kind: "text", text: beforeAfterText }]}
    />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: reviewQuestion.question });

  const hero = area.element().querySelector<HTMLElement>("[data-design-shown-hero]");
  const optionBar = area.element().querySelector<HTMLElement>("[data-design-option-bar]");
  expect(hero).not.toBeNull();
  expect(optionBar).not.toBeNull();
  expect(area.element().querySelectorAll("[data-design-option-card]")).toHaveLength(0);

  const beforeImg = area.getByRole("img", { name: "Before" }).element();
  const afterImg = area.getByRole("img", { name: "After" }).element();
  expect(afterImg.getBoundingClientRect().left).toBeGreaterThan(
    beforeImg.getBoundingClientRect().right - 1,
  );
  expect(hero!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    optionBar!.getBoundingClientRect().top + 1,
  );

  // Mobile stacks Before above After with choices underneath.
  await page.viewport(390, 844);
  await vi.waitFor(() => {
    expect(afterImg.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      beforeImg.getBoundingClientRect().bottom - 1,
    );
  });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);

  // Negative case: loose visuals with option text drafts still keep OptionCard so drafts stay visible.
  await page.viewport(1280, 800);
  const draftedReview = {
    ...reviewQuestion,
    options: [
      { label: "Approve look", description: "Ship it.", preview: "Approved for Tuesday release." },
      { label: "Request changes", description: "Hold.", preview: "Warm the lantern glow first." },
    ],
  };
  await screen.rerender(
    <Opener {...props} asked={draftedReview} entries={[{ kind: "text", text: beforeAfterText }]} />,
  );
  expect(area.element().querySelectorAll("[data-design-option-card]")).toHaveLength(2);
  expect(area.element().querySelector("[data-design-option-bar]")).toBeNull();
  await expect.element(area.getByText("Approved for Tuesday release.")).toBeVisible();
});

it("plays the card's own film and sound in place, and keys inside them never answer", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  // Airgapped runners fail `example.com` media loads quickly; keep the test elements mounted so
  // the player attribute and keyboard-isolation checks stay deterministic.
  const suppressOfflineMediaError = (event: Event) => {
    if (event.target instanceof HTMLMediaElement) {
      event.stopPropagation();
    }
  };
  window.addEventListener("error", suppressOfflineMediaError, true);
  using _mediaErrorGuard = {
    [Symbol.dispose]: () => window.removeEventListener("error", suppressOfflineMediaError, true),
  };
  const links: DesignCardLink[] = [
    { label: "Garden film", url: "https://example.com/clips/garden.mp4" },
    { label: "Bell sound", url: "https://example.com/sound/bell.wav" },
  ];
  await using screen = await render(<Opener {...props} links={links} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  const media = area.element().querySelector<HTMLElement>("[data-design-media]")!;
  const video = media.querySelector("video")!;
  expect(video.getAttribute("src")).toBe("https://example.com/clips/garden.mp4");
  expect(video.controls).toBe(true);
  expect(video.preload).toBe("metadata");
  expect(video.autoplay).toBe(false);
  const audio = media.querySelector("audio")!;
  expect(audio.getAttribute("src")).toBe("https://example.com/sound/bell.wav");
  // The players carry these links, so the link row does not repeat them.
  expect(area.element().querySelector("[data-design-card-links]")).toBeNull();

  video.focus();
  expect(document.activeElement).toBe(video);
  await userEvent.keyboard("2");
  await userEvent.keyboard("{ArrowRight}");
  expect(props.onPick).not.toHaveBeenCalled();
  (page.getByRole("button", { name: "Choose Blue" }).element() as HTMLElement).focus();
  await userEvent.keyboard("2");
  expect(props.onPick.mock.calls).toEqual([["Green"]]);
});

it("says when a card names no proof, offers its linked thread, and keeps earlier text folded away", async () => {
  const props = setup();
  const body =
    "Ship the porch lamp website change? Ask [the site thread](t3-thread://v2/garden/porch-site).";
  await using screen = await render(
    <Opener {...props} body={body} context={["Checked the spring launch plan."]} proofMissing />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  await expect.element(area.getByText("Proof not linked", { exact: false })).toBeVisible();
  await expect.element(area.getByRole("button", { name: "Open linked thread" })).toBeVisible();
  await expect.element(area.getByText("Checked the spring launch plan.")).not.toBeInTheDocument();
  await area.getByRole("button", { name: "Original context" }).click();
  await expect.element(area.getByText("Checked the spring launch plan.")).toBeVisible();

  await screen.rerender(<Opener {...props} body="Ship it?" />);
  expect(area.element().querySelector("[data-design-proof]")).toBeNull();
  expect(props.onPick).not.toHaveBeenCalled();
});

it("arms and confirms a one-way decision in 2 clicks inside Design Area while blocking keys and Recommended styling", async () => {
  const props = setup();
  const confirmed: Array<{ value: string; reason: string }> = [];
  await using screen = await render(
    <Opener
      {...props}
      oneWay
      onConfirmOneWay={(value, reason) => confirmed.push({ value, reason })}
      body="Replaces the porch lamp fixture for the autumn tour."
    />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  // Neutrality: never show Suggested styling even when option 1 includes (Recommended).
  await expect.element(area.getByText("Suggested")).not.toBeInTheDocument();
  expect(area.element().querySelector("kbd")).toBeNull();

  // Negative case 1: number keys never arm or submit a one-way card.
  (area.element() as HTMLElement).focus();
  await userEvent.keyboard("1");
  await userEvent.keyboard("2");
  expect(area.element().querySelector("[data-design-one-way-confirm]")).toBeNull();
  expect(confirmed).toEqual([]);
  expect(props.onPick).not.toHaveBeenCalled();

  // Step 1: clicking a choice arms the confirmation bar without submitting.
  await area.getByRole("button", { name: "Choose Brass" }).click();
  expect(confirmed).toEqual([]);
  const confirmBar = area.element().querySelector("[data-design-one-way-confirm]");
  expect(confirmBar).not.toBeNull();
  const reasonBox = area.getByLabelText("Reason for Brass");
  await expect.element(reasonBox).toHaveAttribute("data-card-note-input", "true");

  // Negative case 2: pressing Enter in the reason input never submits, and Cancel disarms cleanly.
  await reasonBox.fill("Matches the brass mailbox");
  await userEvent.keyboard("{Enter}");
  expect(confirmed).toEqual([]);
  await area.getByRole("button", { name: "Cancel" }).click();
  expect(area.element().querySelector("[data-design-one-way-confirm]")).toBeNull();
  expect(confirmed).toEqual([]);

  // Step 1 + Step 2: arm again, add reason, click explicit Confirm button to submit once.
  await area.getByRole("button", { name: "Choose Green" }).click();
  await area.getByLabelText("Reason for Green").fill("Blends with the garden hedge");
  await area.getByRole("button", { name: 'Confirm "Green"' }).click();
  expect(confirmed).toEqual([{ value: "Green", reason: "Blends with the garden hedge" }]);
  expect(props.onPick).not.toHaveBeenCalled();
});

it("stacks the one-way Confirm question cleanly above Cancel on a 390 px viewport and ignores composedBrief on one-way CardNote", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(390, 844);

  const longChoiceQuestion: Asked = {
    ...question,
    options: [
      { label: "Order cedar boards", description: "Locks Friday morning lumber drop-off." },
      { label: "Hold quote", description: "Keep the quote open until next week." },
    ],
  };

  await using screen = await render(
    <Opener
      {...props}
      asked={longChoiceQuestion}
      oneWay
      onConfirmOneWay={() => {}}
      body="Lumber total is $340. Warning: custom cuts cannot be refunded once started."
    />,
  );
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });
  await area.getByRole("button", { name: "Choose Order cedar boards" }).click();

  const questionEl = area
    .element()
    .querySelector<HTMLElement>("[data-design-one-way-confirm-question]")!;
  const cancelEl = area.element().querySelector<HTMLElement>("[data-design-one-way-cancel]")!;
  expect(questionEl).not.toBeNull();
  expect(cancelEl).not.toBeNull();
  const qRect = questionEl.getBoundingClientRect();
  const cRect = cancelEl.getBoundingClientRect();
  expect(qRect.width).toBeGreaterThan(150);
  expect(qRect.bottom).toBeLessThanOrEqual(cRect.top + 1);

  // One-way CardNote never hides the full note behind a server-composed brief.
  const fullNoteBody =
    "Full warning note that must stay visible without collapsing behind a server brief.";
  await using cardNoteScreen = await render(
    <CardNote
      body={fullNoteBody}
      oneWay
      composedBrief={<p>Short summary</p>}
      renderFull={(text) => <p data-full-one-way-note="">{text}</p>}
      renderLinks={() => null}
    />,
  );
  expect(cardNoteScreen.container.querySelector("[data-design-card-brief]")).toBeNull();
  expect(cardNoteScreen.container.querySelector("[data-full-one-way-note]")?.textContent).toBe(
    fullNoteBody,
  );
});

it("switches matched before/after images across Side by side, Flip Before / After, and Zoom while keeping native media seeking", async () => {
  const props = setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);

  const links: DesignCardLink[] = [
    { label: "Porch before", url: "https://example.com/porch-before.png" },
    { label: "Porch after", url: "https://example.com/porch-after.png" },
  ];
  await using screen = await render(<Opener {...props} links={links} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  const pair = area.element().querySelector<HTMLElement>("[data-design-evidence-pair]")!;
  expect(pair).not.toBeNull();
  expect(pair.dataset.pairMode).toBe("side");
  expect(pair.querySelectorAll("img")).toHaveLength(2);

  // Flip mode swaps Before and After in place inside one frame.
  await area.getByRole("button", { name: "Flip Before / After" }).click();
  expect(pair.dataset.pairMode).toBe("flip");
  expect(pair.querySelectorAll("img")).toHaveLength(1);
  await expect.element(area.getByRole("button", { name: "Show before" })).toBeVisible();
  await area.getByRole("button", { name: "Show before" }).click();
  await expect.element(area.getByRole("button", { name: "Show after" })).toBeVisible();

  // Zoom mode renders natural uncropped pixel sizing inside a scroll frame.
  await area.getByRole("button", { name: "Zoom" }).click();
  expect(pair.dataset.pairMode).toBe("zoom");
  expect(pair.querySelectorAll("[data-design-zoom-frame]")).toHaveLength(2);
  expect(
    Array.from(pair.querySelectorAll("img")).every(
      (img) => img.dataset.designImageFit === "natural",
    ),
  ).toBe(true);

  // Negative case: a matched video pair does not show image Flip/Zoom controls and keeps native seeking.
  await screen.rerender(
    <Opener
      {...props}
      links={[
        { label: "Garden before", url: "https://example.com/garden-before.mp4" },
        { label: "Garden after", url: "https://example.com/garden-after.mp4" },
      ]}
    />,
  );
  const videoPair = area.element().querySelector<HTMLElement>("[data-design-evidence-pair]")!;
  expect(videoPair.querySelector("[data-design-pair-mode]")).toBeNull();
  expect(videoPair.querySelectorAll("video")).toHaveLength(2);
});

it("appends spoken card-note events into the open Design Area draft without ever answering", async () => {
  const props = setup();
  await using screen = await render(<Opener {...props} />);
  await screen.getByRole("button", { name: "Garden lamps" }).click();
  const area = page.getByRole("dialog", { name: QUESTION });

  const input = area.getByLabelText("Change something");
  await expect.element(input).toHaveAttribute("data-card-note-input", "true");

  // Dispatching the window card-note event targeting the open card appends without submitting.
  window.dispatchEvent(
    new CustomEvent(CARD_NOTE_APPEND_EVENT, {
      detail: { cardKey: null, text: "Check if warm white bulbs fit." },
    }),
  );
  await expect.element(input).toHaveValue("Check if warm white bulbs fit.");
  expect(props.onPick).not.toHaveBeenCalled();
  expect(props.onNext).not.toHaveBeenCalled();

  // Negative case 1: empty/whitespace note is ignored.
  expect(appendCardNote(null, "   ")).toBe(false);
  // Negative case 2: a foreign card key does not touch this open card.
  expect(appendCardNote("other-card-key", "Wrong card note")).toBe(false);
  await expect.element(input).toHaveValue("Check if warm white bulbs fit.");
});
