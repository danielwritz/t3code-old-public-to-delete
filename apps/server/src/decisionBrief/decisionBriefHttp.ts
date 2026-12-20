import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  DECISION_BRIEF_MAX_REQUEST_BYTES,
  DECISION_BRIEF_ROUTE_PATH,
  parseDecisionBriefRequest,
  type DecisionBriefResponse,
} from "./decisionBriefSchema.ts";
import {
  createDecisionBriefService,
  type DecisionBriefService,
  type DecisionBriefServiceOptions,
} from "./decisionBriefService.ts";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export interface DecisionBriefHttpResult {
  readonly status: number;
  readonly body: DecisionBriefResponse | { readonly error: string };
}

export interface HandleDecisionBriefRequestOptions {
  /** When set, rejects requests naming a different environmentId with 403. */
  readonly expectedEnvironmentId?: string;
}

/**
 * Pure request handler for `POST /api/decision-brief`.
 * Accepts ONLY `{ environmentId, decisionKey, revision }` and returns
 * `{ status: "raw" | "preparing" | "ready" | "unavailable", brief? }`.
 */
export async function handleDecisionBriefRequest(
  service: Pick<DecisionBriefService, "getOrPrepare">,
  rawBody: unknown,
  options?: HandleDecisionBriefRequestOptions,
): Promise<DecisionBriefHttpResult> {
  const parsed = parseDecisionBriefRequest(rawBody);
  if (!parsed.ok) {
    return { status: 400, body: { error: parsed.reason } };
  }
  if (
    options?.expectedEnvironmentId !== undefined &&
    parsed.request.environmentId !== options.expectedEnvironmentId
  ) {
    return { status: 403, body: { error: "environment mismatch" } };
  }

  try {
    const response = await service.getOrPrepare(parsed.request);
    return { status: 200, body: response };
  } catch {
    return { status: 200, body: { status: "unavailable" } };
  }
}

export class DecisionBrief extends Context.Service<DecisionBrief, DecisionBriefService>()(
  "t3/decisionBrief/decisionBriefHttp/DecisionBrief",
) {}

export const makeDecisionBriefLayer = (options: DecisionBriefServiceOptions) =>
  Layer.succeed(DecisionBrief, createDecisionBriefService(options));

/** Safe zero-cost default service that stays in raw Phase 1 mode until a collector is supplied. */
export const defaultDecisionBriefLayer = Layer.succeed(
  DecisionBrief,
  createDecisionBriefService({ collect: () => null }),
);

const readBoundedJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const declaredLength = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > DECISION_BRIEF_MAX_REQUEST_BYTES) {
    return yield* Effect.fail("payload_too_large" as const);
  }
  return yield* request.json.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(DECISION_BRIEF_MAX_REQUEST_BYTES),
    ),
    Effect.mapError(() => "invalid_json" as const),
  );
});

/**
 * Effect `HttpRouter` layer exposing `POST /api/decision-brief`.
 * Requires authenticated session with `AuthOrchestrationReadScope` and binds
 * `environmentId` to the serving `ServerEnvironment`.
 */
export const decisionBriefRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const service = yield* DecisionBrief;

    return HttpRouter.add(
      "POST",
      DECISION_BRIEF_ROUTE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const authResult = yield* auth.authenticateHttpRequest(request).pipe(Effect.result);
        if (authResult._tag === "Failure") {
          const status = EnvironmentAuth.isServerAuthCredentialError(authResult.failure)
            ? 401
            : 500;
          return HttpServerResponse.jsonUnsafe(
            { error: status === 401 ? "unauthorized" : "auth_error" },
            { status, headers: NO_STORE_HEADERS },
          );
        }
        if (!authResult.success.scopes.includes(AuthOrchestrationReadScope)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "forbidden" },
            { status: 403, headers: NO_STORE_HEADERS },
          );
        }

        const bodyResult = yield* readBoundedJsonBody.pipe(Effect.result);
        if (bodyResult._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            { error: bodyResult.failure },
            {
              status: bodyResult.failure === "payload_too_large" ? 413 : 400,
              headers: NO_STORE_HEADERS,
            },
          );
        }

        const expectedEnvironmentId = yield* serverEnvironment.getEnvironmentId;
        const result = yield* Effect.promise(() =>
          handleDecisionBriefRequest(service, bodyResult.success, { expectedEnvironmentId }),
        );
        return HttpServerResponse.jsonUnsafe(result.body, {
          status: result.status,
          headers: NO_STORE_HEADERS,
        });
      }),
    );
  }),
);
