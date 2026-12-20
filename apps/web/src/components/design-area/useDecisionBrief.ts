import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  validateDecisionBrief,
  type DecisionBriefV1,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { usePreparedConnection } from "~/state/session";

export const DECISION_BRIEF_ENDPOINT_PATH = "/api/decision-brief" as const;

const PREPARING_DELAY_MS = 150;
const REQUEST_TIMEOUT_MS = 3_500;

export type DecisionBriefState =
  | { readonly status: "raw" }
  | { readonly status: "preparing" }
  | { readonly status: "ready"; readonly brief: DecisionBriefV1 }
  | { readonly status: "unavailable" };

const RAW_STATE: DecisionBriefState = { status: "raw" };
const PREPARING_STATE: DecisionBriefState = { status: "preparing" };
const UNAVAILABLE_STATE: DecisionBriefState = { status: "unavailable" };

const EMPTY_SERVER_CONFIG_ATOM = Atom.make(undefined).pipe(
  Atom.withLabel("web-decision-brief-server-config:empty"),
);

/**
 * Reads `capabilities.decisionBrief >= 1` loosely so older contracts and servers
 * without Phase 2 support silently stay on the Phase 1 raw surface while accepting
 * future integer capability versions.
 */
export function hasDecisionBriefCapability(capabilities: unknown): boolean {
  if (typeof capabilities !== "object" || capabilities === null) return false;
  const version = (capabilities as Readonly<Record<string, unknown>>).decisionBrief;
  return typeof version === "number" && Number.isInteger(version) && version >= 1;
}

async function resolveAuthRequestInit(
  prepared: PreparedConnection,
  url: string,
): Promise<{
  readonly headers: Record<string, string>;
  readonly credentials: RequestCredentials;
} | null> {
  const auth = prepared.httpAuthorization;
  if (auth === null) {
    return {
      headers: { "content-type": "application/json" },
      credentials: "include",
    };
  }
  if (auth._tag === "Bearer") {
    return {
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${auth.token}`,
      },
      credentials: "omit",
    };
  }
  // DPoP: sign the exact POST URL using the runtime's ManagedRelayDpopSigner.
  const proofAtom = connectionAtomRuntime.atom(
    Effect.gen(function* () {
      const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
      if (Option.isNone(signer)) return null;
      return yield* signer.value
        .createProof({ method: "POST", url, accessToken: auth.accessToken })
        .pipe(Effect.orElseSucceed(() => null));
    }),
  );
  const proof = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, proofAtom, { suspendOnWaiting: true }).pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.map((opt) => (Option.isSome(opt) ? opt.value : null)),
      Effect.orElseSucceed(() => null),
    ),
  );
  if (proof === null) return null;
  return {
    headers: {
      "content-type": "application/json",
      authorization: `DPoP ${auth.accessToken}`,
      dpop: proof,
    },
    credentials: "omit",
  };
}

function parseServerDecisionBriefResponse(
  raw: unknown,
  expectedDecisionKey: string,
  expectedRevision: string,
): DecisionBriefState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return UNAVAILABLE_STATE;
  }
  const record = raw as Readonly<Record<string, unknown>>;
  if (record.status === "raw") return RAW_STATE;
  if (record.status === "preparing") return PREPARING_STATE;
  if (record.status === "unavailable") return UNAVAILABLE_STATE;
  if (record.status === "ready") {
    const validated = validateDecisionBrief(record.brief);
    if (
      validated.ok &&
      validated.brief.decisionKey === expectedDecisionKey &&
      validated.brief.revision === expectedRevision
    ) {
      return { status: "ready", brief: validated.brief };
    }
    return UNAVAILABLE_STATE;
  }
  return UNAVAILABLE_STATE;
}

interface KeyedDecisionBriefState {
  readonly requestKey: string;
  readonly state: DecisionBriefState;
}

/**
 * Fetches one validated DecisionBrief v1 from `POST /api/decision-brief` when the
 * serving environment advertises `capabilities.decisionBrief === 1`.
 * Returns `{ status: "raw" }` without any network request otherwise. No polling.
 */
export function useDecisionBrief(
  decisionKey: string | null,
  revision: string | null,
  environmentId: EnvironmentId | null,
): DecisionBriefState {
  const serverConfig = useAtomValue(
    environmentId === null
      ? EMPTY_SERVER_CONFIG_ATOM
      : serverEnvironment.configValueAtom(environmentId),
  );
  const preparedConnectionOption = usePreparedConnection(environmentId);
  const preparedConnection = Option.getOrNull(preparedConnectionOption);

  const capabilityEnabled =
    hasDecisionBriefCapability(serverConfig?.environment.capabilities) ||
    hasDecisionBriefCapability(preparedConnection?.descriptor?.capabilities);

  const requestKey =
    capabilityEnabled &&
    decisionKey !== null &&
    revision !== null &&
    environmentId !== null &&
    preparedConnection !== null
      ? `${environmentId}\u0000${decisionKey}\u0000${revision}`
      : null;

  const [fetched, setFetched] = useState<KeyedDecisionBriefState | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives AbortController, 150ms preparing timer, and request timeout for the active decision revision
  useEffect(() => {
    if (
      requestKey === null ||
      decisionKey === null ||
      revision === null ||
      environmentId === null ||
      preparedConnection === null
    ) {
      return;
    }

    const controller = new AbortController();
    let settled = false;

    const preparingTimer = window.setTimeout(() => {
      if (!settled && !controller.signal.aborted) {
        setFetched({ requestKey, state: PREPARING_STATE });
      }
    }, PREPARING_DELAY_MS);

    const timeoutTimer = window.setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    const finish = (nextState: DecisionBriefState) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(preparingTimer);
      window.clearTimeout(timeoutTimer);
      setFetched({ requestKey, state: nextState });
    };

    const run = async () => {
      try {
        const url = environmentEndpointUrl(
          preparedConnection.httpBaseUrl,
          DECISION_BRIEF_ENDPOINT_PATH,
        );
        const authInit = await resolveAuthRequestInit(preparedConnection, url);
        if (controller.signal.aborted) return;
        if (authInit === null) {
          finish(UNAVAILABLE_STATE);
          return;
        }

        const response = await fetch(url, {
          method: "POST",
          headers: authInit.headers,
          credentials: authInit.credentials,
          body: JSON.stringify({
            environmentId,
            decisionKey,
            revision,
          }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        if (!response.ok) {
          finish(UNAVAILABLE_STATE);
          return;
        }
        const json: unknown = await response.json();
        if (controller.signal.aborted) return;

        finish(parseServerDecisionBriefResponse(json, decisionKey, revision));
      } catch {
        if (!settled) {
          settled = true;
          window.clearTimeout(preparingTimer);
          window.clearTimeout(timeoutTimer);
          setFetched({ requestKey, state: UNAVAILABLE_STATE });
        }
      }
    };

    void run();

    return () => {
      settled = true;
      window.clearTimeout(preparingTimer);
      window.clearTimeout(timeoutTimer);
      controller.abort();
    };
  }, [requestKey, decisionKey, revision, environmentId, preparedConnection]);

  if (requestKey === null) return RAW_STATE;
  if (fetched === null || fetched.requestKey !== requestKey) return RAW_STATE;
  return fetched.state;
}
