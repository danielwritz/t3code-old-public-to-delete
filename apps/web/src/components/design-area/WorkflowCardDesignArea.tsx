import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Atom } from "effect/reactivity";
import type { ComponentProps } from "react";
import { useThreadStatus } from "~/state/entities";
import { environmentThreadDetails } from "~/state/threads";
import { QuestionDesign } from "./DesignArea";
import { sameTurnEntries, sharesStep, turnBeforeAt, type TurnEntry } from "./designArea.logic";
import { bindCardTurn } from "./designEvidence.logic";

interface CardTurn {
  readonly entries: ReadonlyArray<TurnEntry>;
  readonly sharedStep: boolean;
}

const NO_TURN: CardTurn = { entries: [], sharedStep: false };

// Read only while the area is open: it subscribes to the asking thread without visiting it.
const cardTurnAtom = Atom.family((key: string) => {
  const [threadKey = "", askedAtText = "", othersText = ""] = key.split("\u0000");
  const ref = parseScopedThreadKey(threadKey);
  const askedAt = Number(askedAtText);
  const others = othersText === "" ? [] : othersText.split(",").map(Number);
  return Atom.make((get): CardTurn => {
    if (ref === null) return NO_TURN;
    const rows = get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref));
    return {
      entries: turnBeforeAt(rows, askedAt, (id) =>
        get(environmentThreadDetails.assistantMessageTextAtom(ref, id)),
      ),
      sharedStep: others.length > 0 && sharesStep(rows, askedAt, others),
    };
  }).pipe(
    Atom.withEquality(
      (left: CardTurn, right: CardTurn) =>
        left.sharedStep === right.sharedStep && sameTurnEntries(left.entries, right.entries),
    ),
    Atom.setIdleTTL(0),
    Atom.withLabel(`workflow-card-design-turn:${key}`),
  );
});

type CardDesignProps = Omit<
  ComponentProps<typeof QuestionDesign>,
  "entries" | "loading" | "context" | "proofMissing"
> & {
  /** When the card was asked: the owning thread's turn up to then is what it showed. */
  readonly askedAt: string;
  /** When the owner's other open cards were asked; a shared step proves nothing for this one. */
  readonly siblingAskedAt?: ReadonlyArray<string> | undefined;
};

/** A workflow decision card in the Design Area, with what its owning thread showed before it. */
export function WorkflowCardDesignArea({
  askedAt,
  siblingAskedAt = [],
  ...props
}: CardDesignProps) {
  const others = siblingAskedAt
    .map((time) => Date.parse(time))
    .filter(Number.isFinite)
    .toSorted((a, b) => a - b);
  const turn = useAtomValue(
    cardTurnAtom(
      `${scopedThreadKey(props.thread)}\u0000${Date.parse(askedAt)}\u0000${others.join(",")}`,
    ),
  );
  const status = useThreadStatus(props.thread);
  const bound = bindCardTurn(turn.entries, {
    body: props.body ?? null,
    links: props.links ?? [],
    sharedStep: turn.sharedStep,
  });
  return (
    <QuestionDesign
      {...props}
      entries={bound.entries}
      context={bound.context}
      proofMissing={bound.proofMissing}
      loading={turn.entries.length === 0 && (status === "empty" || status === "synchronizing")}
    />
  );
}
