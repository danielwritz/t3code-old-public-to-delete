import type { UiNavigateEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface UiNavigationBrokerService {
  readonly publish: (event: UiNavigateEvent) => Effect.Effect<boolean>;
  readonly events: Stream.Stream<UiNavigateEvent>;
  readonly subscribe: Effect.Effect<PubSub.Subscription<UiNavigateEvent>, never, Scope.Scope>;
}

export function createUiNavigationBroker(): UiNavigationBrokerService {
  const pubsub = Effect.runSync(PubSub.unbounded<UiNavigateEvent>());
  return {
    publish: (event) => PubSub.publish(pubsub, event),
    events: Stream.fromPubSub(pubsub),
    subscribe: PubSub.subscribe(pubsub),
  };
}

/**
 * Process-local server->client UI navigation event bus shared by `ws.ts` and `t3_ui_open`.
 * Tests override it with an isolated `createUiNavigationBroker()`.
 */
export const UiNavigationBroker = Context.Reference<UiNavigationBrokerService>(
  "t3/mcp/toolkits/ui/UiNavigationBroker",
  { defaultValue: () => createUiNavigationBroker() },
);
