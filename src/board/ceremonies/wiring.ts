import type { MatrixClient } from "matrix-js-sdk";
import {
  createCeremonyRunner,
  RETRO_DEFINITION,
  type CeremonyDefinition,
  type CeremonyRunner,
  type CeremonyStore,
} from "@board-kit/ceremonies";
import type { BoardDocumentOps } from "@board-kit/contracts";
import type { MatrixDataLayer } from "@chat/contracts/data-layer";
import { createJamDocumentOps } from "@chat/engine-jam";
import { sha256Hex } from "../../lib/sha256";
import { createChatJamConnect } from "../jam-engine";
import { createMatrixCeremonyStore } from "./MatrixCeremonyStore";
import { createRetroFlows, type RetroFlows } from "./retro";

/**
 * How the retro ceremony is BUILT — the store, the runner and the document ops
 * wired to one live session.
 *
 * The seam by which ceremony code reaches a Matrix client at all, and the
 * probe that answers whether a layer offers one, live next door in
 * `ceremony-client.ts`: they are asked from surfaces that load at startup,
 * and this module is a chunk those surfaces must not pay for.
 */

/** Everything `CeremonyPanel` (and the phase-narrowing hook) consumes. */
export interface CeremonyBindings {
  readonly store: CeremonyStore;
  readonly runner: CeremonyRunner;
  readonly ops: BoardDocumentOps;
  readonly definition: CeremonyDefinition;
}

export interface CeremonyBindingsOptions {
  readonly client: MatrixClient;
  /** For the live-document connect the ceremony ops write through. */
  readonly layer: Pick<MatrixDataLayer, "boardSyncTicket" | "boardSyncUrl">;
  /**
   * The deployment's service-account MXIDs, kept out of the projected ceremony
   * roster (`participants`) so the hub counts people, not the relay/gateway.
   * Optional and defaulting to empty: a layer without an accessor, or a
   * deployment with no service configured, projects the raw membership.
   */
  readonly serviceAccountIds?: ReadonlySet<string>;
}

/**
 * The retro ceremony, wired to the live session: session state over Matrix
 * room state, drafts in the author's own room account data, and reveals
 * applied through the SAME live-document path the mounted canvas uses —
 * `createChatJamConnect`, extracted from the engine so the two cannot drift.
 *
 * Both ports take the shell's composite board id (`${roomId}|${suffix}`): the
 * ops hand it to the ticket mint, and the store resolves the room itself and
 * tags its records with the board, so a multi-board room cannot serve one
 * board's retro to another (see `MatrixCeremonyStore`).
 */
export const createCeremonyBindings = ({
  client,
  layer,
  serviceAccountIds,
}: CeremonyBindingsOptions): CeremonyBindings => {
  const store = createMatrixCeremonyStore({
    client,
    ...(serviceAccountIds === undefined ? {} : { serviceAccountIds }),
  });
  const ops = createJamDocumentOps({
    connect: createChatJamConnect({ layer }),
    hash: sha256Hex,
  });
  const runner = createCeremonyRunner({ store, ops, hash: sha256Hex });
  return { store, runner, ops, definition: RETRO_DEFINITION };
};

/**
 * Everything the Activities hub consumes: the panel's bindings plus the
 * session lifecycle flows (room-activities design §2). One pair because they
 * must share substrates — the flows' close reads the scene through the SAME
 * `ops` the panel's vote and discuss views read, so the summary and the
 * screen cannot be computed from two different documents.
 */
export interface ActivitiesCeremonies {
  readonly bindings: CeremonyBindings;
  readonly flows: RetroFlows;
}

export interface ActivitiesCeremoniesOptions {
  readonly client: MatrixClient;
  /**
   * The connect slice the ops need, plus the board-record slice the flows
   * provision through — the same parse-and-emit path every board write takes.
   */
  readonly layer: Pick<
    MatrixDataLayer,
    "boardSyncTicket" | "boardSyncUrl" | "listBoardEvents" | "putBoardEvent"
  >;
  /**
   * The deployment's service-account MXIDs, forwarded to the store so a service
   * never counts as a ceremony participant. The Activities panel resolves this
   * from the runtime config (`serviceAccountIds(useRuntimeConfig())`); omitting
   * it leaves the roster as raw membership.
   */
  readonly serviceAccountIds?: ReadonlySet<string>;
}

export const createActivitiesCeremonies = ({
  client,
  layer,
  serviceAccountIds,
}: ActivitiesCeremoniesOptions): ActivitiesCeremonies => {
  const bindings = createCeremonyBindings({
    client,
    layer,
    ...(serviceAccountIds === undefined ? {} : { serviceAccountIds }),
  });
  return { bindings, flows: createRetroFlows({ client, boards: layer, ops: bindings.ops }) };
};
