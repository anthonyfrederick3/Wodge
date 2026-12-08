import type { EncryptionStateDTO } from "@chat/contracts/dtos/auth";

/**
 * Whether the session's E2EE is fully set up and usable — the bar for creating an
 * encrypted room. Requires the crypto stack up AND cross-signing + key backup ready
 * AND not awaiting recovery, so a room's keys can be cross-signed + backed up from
 * the start. Shared by the create-room UI gate ({@link NewRoomForm}) and the
 * data-layer enforcement (WebDataLayer/InMemory `createRoom`) so they can't drift.
 * Creating an encrypted room is irreversible per Matrix, hence the strict bar.
 */
export function isEncryptionReadyForRoom(state: EncryptionStateDTO): boolean {
  return (
    state.available && state.crossSigningReady && state.keyBackupEnabled && !state.needsRecovery
  );
}
