import { useRef } from "react";
import { ActionMenu, ActionMenuItem } from "./primitives/ActionMenu";
import { SpinnerIcon } from "./primitives/Button";
import { InlineError } from "./primitives/InlineError";
import { MediaAvatar } from "./primitives/MediaAvatar";

/**
 * The rail's bottom account surface: avatar + identity, with utilities folded
 * into one `⋯` menu (Change profile image / Manage console / Devices / Sign out)
 * instead of competing buttons. The avatar stays directly clickable to change the image —
 * both it and the menu item trigger the same hidden picker — so the common action
 * is one click while the rest stay discoverable but quiet. Sign out is a danger
 * item; Manage console only appears when the user administers something.
 */
export function AccountMenu({
  displayName,
  userId,
  avatarMxc,
  uploading,
  uploadError,
  canManageAnything,
  signingOut,
  signOutDisabled = false,
  offerEncryptionSetup = false,
  offerEncryptionRestore = false,
  onPickAvatar,
  onManage,
  onOpenSettings,
  onSetUpEncryption,
  onRestoreEncryption,
  onSignOut,
}: {
  displayName: string;
  userId: string;
  avatarMxc?: string;
  uploading: boolean;
  uploadError?: string;
  canManageAnything: boolean;
  signingOut: boolean;
  /**
   * Block sign-out (e.g. while E2EE bootstrap runs / the recovery passphrase awaits
   * acknowledgment) so the user can't tear the session down mid-setup.
   */
  signOutDisabled?: boolean;
  /**
   * Show a "Set up encryption" item — the persistent manual retry path after E2EE
   * bootstrap failed and was dismissed. Requires `onSetUpEncryption`.
   */
  offerEncryptionSetup?: boolean;
  /**
   * Show a "Restore encryption" item — this device needs the recovery passphrase and the
   * auto-prompt was dismissed. Requires `onRestoreEncryption`.
   */
  offerEncryptionRestore?: boolean;
  onPickAvatar: (file: File) => void;
  onManage: () => void;
  /** Open the consolidated Settings surface (profile, devices, encryption). */
  onOpenSettings: () => void;
  onSetUpEncryption?: () => void;
  onRestoreEncryption?: () => void;
  onSignOut: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  // Ignore picker requests while an upload is in flight so the avatar button, the
  // menu item, and the input can't kick off overlapping profile-avatar uploads.
  const pickImage = (): void => {
    if (uploading) return;
    fileRef.current?.click();
  };

  return (
    <div className="shrink-0 border-t border-border px-3 py-2.5">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="Change your profile image"
          disabled={uploading}
          onClick={pickImage}
          className="cursor-pointer rounded-full ring-offset-2 ring-offset-surface transition hover:ring-2 hover:ring-border"
        >
          <MediaAvatar name={displayName} mxc={avatarMxc} />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium">{displayName}</h2>
          <p className="truncate text-xs text-fg-muted">
            {uploading ? (
              <span className="inline-flex items-center gap-1.5">
                <SpinnerIcon className="size-3" />
                Uploading image…
              </span>
            ) : (
              userId
            )}
          </p>
        </div>
        <ActionMenu label="Account menu">
          <ActionMenuItem onSelect={pickImage} disabled={uploading}>
            {uploading ? (
              <span className="inline-flex items-center gap-1.5">
                <SpinnerIcon />
                Uploading image…
              </span>
            ) : (
              "Change profile image"
            )}
          </ActionMenuItem>
          <ActionMenuItem onSelect={onOpenSettings}>Settings</ActionMenuItem>
          {canManageAnything && <ActionMenuItem onSelect={onManage}>Manage console</ActionMenuItem>}
          {offerEncryptionSetup && onSetUpEncryption !== undefined && (
            <ActionMenuItem onSelect={onSetUpEncryption}>Set up encryption</ActionMenuItem>
          )}
          {offerEncryptionRestore && onRestoreEncryption !== undefined && (
            <ActionMenuItem onSelect={onRestoreEncryption}>Restore encryption</ActionMenuItem>
          )}
          <ActionMenuItem danger disabled={signingOut || signOutDisabled} onSelect={onSignOut}>
            {signingOut ? (
              <span className="inline-flex items-center gap-1.5">
                <SpinnerIcon />
                Signing out…
              </span>
            ) : (
              "Sign out"
            )}
          </ActionMenuItem>
        </ActionMenu>
      </div>
      {/* One picker shared by the avatar and the "Change profile image" item. */}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        aria-label="Profile image"
        className="sr-only"
        disabled={uploading}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onPickAvatar(file);
          e.target.value = "";
        }}
      />
      {uploadError !== undefined && <InlineError>{uploadError}</InlineError>}
    </div>
  );
}
