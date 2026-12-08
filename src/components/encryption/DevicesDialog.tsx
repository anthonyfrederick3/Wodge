import { useState } from "react";
import type { OwnDeviceDTO } from "@chat/contracts/dtos/auth";
import { useSession } from "../../hooks/auth/useSession";
import {
  useOwnDevices,
  useSignOutDevice,
  useSignOutOtherDevices,
} from "../../hooks/encryption/useDevices";
import { formatRelative } from "../../lib/relative-time";
import { Badge } from "../primitives/Badge";
import { CheckIcon } from "../primitives/icons";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { InlineError } from "../primitives/InlineError";
import { SecretConfirmErrors } from "./SecretConfirmField";
import { Input } from "../primitives/Input";

/** Sentinel `confirming` value for the bulk "sign out all other devices" action. */
const ALL = "__all_other_devices__";

/**
 * The own-device management / verify surface (E2EE, M5 slice 6) — the honesty
 * counterpart to the send-to-all isolation default: every session on the
 * account is listed with its cross-signing verdict, so an unverified (or
 * unrecognized) session is VISIBLE and actionable rather than silently trusted.
 *
 * Verification is deliberately guidance, not a button: a device proves itself
 * by entering the recovery passphrase ON that device (restore). Locally "verifying"
 * a session we can't vouch for would defeat the point. The actionable remedy
 * here is per-device sign-out — UIA-guarded (device deletion re-authenticates):
 * password sessions confirm with a password, SSO sessions with an IdP pop-up.
 */
export function DevicesSection({
  enabled,
  collapsible = false,
}: {
  enabled: boolean;
  /** Compact mode (the Settings page): show only the CURRENT session, with a "show more"
   * to reveal the rest, so a long device list doesn't dominate the page. */
  collapsible?: boolean;
}) {
  const session = useSession();
  const devices = useOwnDevices({ enabled });
  const signOutDevice = useSignOutDevice();
  const signOutOthers = useSignOutOtherDevices();
  // The row whose sign-out password confirm is expanded (a device id, or ALL for the
  // bulk action), or null.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  // Settings starts compact — current session only, with a "show more" for the rest, so a
  // long device list doesn't dominate the page. The standalone dialog shows all up front.
  const [showOthers, setShowOthers] = useState(!collapsible);

  const authType = session.data?.authType;
  const isSso = authType === "sso";
  // Sign-out is UIA-guarded: password accounts confirm with a password, SSO
  // accounts re-authenticate in a pop-up (both wired through the data layer).
  const canSignOutOthers = authType === "password" || isSso;
  const busy = signOutDevice.isPending || signOutOthers.isPending;
  // The mutation the current confirm drives (bulk vs single) — for busy/error display.
  const active = confirming === ALL ? signOutOthers : signOutDevice;

  const beginConfirm = (target: string): void => {
    setConfirming(target);
    setPassword("");
    signOutDevice.reset();
    signOutOthers.reset();
  };
  const cancelConfirm = (): void => {
    if (busy) return;
    setConfirming(null);
    setPassword("");
    signOutDevice.reset();
    signOutOthers.reset();
  };
  const submit = (): void => {
    // SSO accounts have no password — the popup handler satisfies the challenge.
    if (confirming === null || busy || (!isSso && password === "")) return;
    const secret = isSso ? "" : password;
    const onSuccess = (): void => {
      setConfirming(null);
      setPassword("");
    };
    if (confirming === ALL) {
      signOutOthers.mutate({ password: secret }, { onSuccess });
    } else {
      signOutDevice.mutate({ deviceId: confirming, password: secret }, { onSuccess });
    }
  };

  const errorKind = active.isError
    ? active.error.code === "InvalidInput"
      ? "password"
      : "transient"
    : null;
  const list = devices.data ?? [];
  const currentDevices = list.filter((d) => d.isCurrent);
  const otherDevices = list.filter((d) => !d.isCurrent);
  const otherCount = otherDevices.length;
  const hasUnverified = otherDevices.some((d) => d.verified === false);

  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">Your devices</h3>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-fg-muted">
          Everywhere your account is signed in. A <strong className="text-fg">verified</strong>{" "}
          device holds your encryption identity — it proved it by setting up encryption or entering
          your recovery passphrase.
        </p>
        {devices.isPending && enabled && <p className="text-sm text-fg-muted">Loading devices…</p>}
        {devices.isError && (
          <InlineError>
            Couldn’t load your devices. Check your connection and try again.
          </InlineError>
        )}
        {list.length > 0 && (
          <ul aria-label="Your devices" className="flex flex-col gap-2">
            {[...currentDevices, ...(showOthers ? otherDevices : [])].map((d) => (
              <li key={d.deviceId} className="rounded-md border border-border px-3 py-2">
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 text-sm font-medium">
                      <span className="truncate">{d.displayName ?? d.deviceId}</span>
                      {d.isCurrent && <Badge>This device</Badge>}
                    </p>
                    <p className="truncate text-xs text-fg-muted">
                      {d.displayName !== null && <>{d.deviceId} · </>}
                      {d.lastSeenTs !== null
                        ? `Last seen ${formatRelative(d.lastSeenTs)}`
                        : "Last seen unknown"}
                      {d.lastSeenIp !== null && ` from ${d.lastSeenIp}`}
                    </p>
                  </div>
                  <VerdictChip verified={d.verified} />
                  {!d.isCurrent && canSignOutOthers && confirming !== d.deviceId && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        beginConfirm(d.deviceId);
                      }}
                    >
                      Sign out
                    </Button>
                  )}
                </div>
                {confirming === d.deviceId && (
                  <div className="mt-2 flex flex-col gap-2">
                    <span className="text-xs text-fg-muted">
                      Signing out ends that session and retires its encryption keys.{" "}
                      {isSso
                        ? "You’ll confirm with your identity provider in a pop-up window."
                        : "Confirm your password to continue."}
                    </span>
                    <div className="flex gap-2">
                      {!isSso && (
                        <Input
                          type="password"
                          aria-label={`Password to sign out ${d.displayName ?? d.deviceId}`}
                          value={password}
                          invalid={errorKind !== null}
                          disabled={busy}
                          onChange={(e) => {
                            setPassword(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") submit();
                          }}
                        />
                      )}
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={submit}
                        disabled={busy || (!isSso && password === "")}
                      >
                        {busy ? "Signing out…" : "Sign out"}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={cancelConfirm} disabled={busy}>
                        Cancel
                      </Button>
                    </div>
                    <SecretConfirmErrors
                      invalidMessage={
                        errorKind === "password"
                          ? isSso
                            ? "Re-authentication didn’t complete. Try again."
                            : "That password was incorrect."
                          : null
                      }
                      transient={errorKind === "transient"}
                      transientMessage="Couldn’t sign out that device. Check your connection and try again."
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {collapsible && otherCount > 0 && (
          <button
            type="button"
            className="self-start text-sm text-fg-muted hover:text-fg"
            aria-expanded={showOthers}
            onClick={() => {
              setShowOthers((v) => !v);
            }}
          >
            {showOthers
              ? "Show less"
              : `Show ${String(otherCount)} other device${otherCount === 1 ? "" : "s"}`}
          </button>
        )}
        {showOthers && otherCount >= 2 && canSignOutOthers && confirming !== ALL && (
          <button
            type="button"
            className="self-start text-sm font-medium text-danger hover:underline disabled:opacity-50"
            disabled={busy}
            onClick={() => {
              beginConfirm(ALL);
            }}
          >
            Sign out all other devices ({otherCount})
          </button>
        )}
        {confirming === ALL && (
          <div className="flex flex-col gap-2 rounded-md border border-border px-3 py-2">
            <span className="text-xs text-fg-muted">
              This ends all {otherCount} other sessions and retires their encryption keys, leaving
              only this device.{" "}
              {isSso
                ? "You’ll confirm with your identity provider in a pop-up window."
                : "Confirm your password to continue."}
            </span>
            <div className="flex gap-2">
              {!isSso && (
                <Input
                  type="password"
                  aria-label="Password to sign out all other devices"
                  value={password}
                  invalid={errorKind !== null}
                  disabled={busy}
                  onChange={(e) => {
                    setPassword(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submit();
                  }}
                />
              )}
              <Button
                variant="danger"
                size="sm"
                onClick={submit}
                disabled={busy || (!isSso && password === "")}
              >
                {busy ? "Signing out…" : `Sign out ${String(otherCount)} devices`}
              </Button>
              <Button variant="ghost" size="sm" onClick={cancelConfirm} disabled={busy}>
                Cancel
              </Button>
            </div>
            <SecretConfirmErrors
              invalidMessage={
                errorKind === "password"
                  ? isSso
                    ? "Re-authentication didn’t complete. Try again."
                    : "That password was incorrect."
                  : null
              }
              transient={errorKind === "transient"}
              transientMessage="Couldn’t sign out the devices. Check your connection and try again."
            />
          </div>
        )}
        {showOthers && hasUnverified && (
          <p className="text-xs text-fg-muted">
            To verify a device, open the app on that device and enter your recovery passphrase (or
            recovery key) when prompted.
            {canSignOutOthers && " If you don’t recognize a device, sign it out."}
          </p>
        )}
      </div>
    </section>
  );
}

/** Standalone dialog wrapper around {@link DevicesSection} (kept for direct use/tests). */
export function DevicesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} title="Your devices">
      <DevicesSection enabled={open} />
    </Dialog>
  );
}

/**
 * The per-device cross-signing verdict chip. `null` (unknown to crypto — no
 * E2EE keys, or crypto unavailable) renders as "No encryption", not as a scare
 * state: such a session can't read encrypted messages at all.
 */
function VerdictChip({ verified }: { verified: OwnDeviceDTO["verified"] }) {
  if (verified === true) {
    return (
      <span
        title="Cross-signed by your account’s encryption identity"
        className="shrink-0 rounded-sm bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-fg-muted"
      >
        <CheckIcon aria-hidden className="mr-0.5 inline align-[-0.1em]" />
        Verified
      </span>
    );
  }
  if (verified === false) {
    return (
      <span
        title="This session hasn’t proven it holds your recovery passphrase"
        className="shrink-0 rounded-sm bg-danger-bg px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-danger"
      >
        Not verified
      </span>
    );
  }
  return (
    <span
      title="This session doesn’t use end-to-end encryption"
      className="shrink-0 rounded-sm bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-fg-muted"
    >
      No encryption
    </span>
  );
}
