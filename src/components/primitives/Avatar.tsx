import type { PresenceStatus } from "@chat/contracts/dtos/admin";
import { PresenceDot } from "./PresenceDot";

const SIZE = {
  xs: "size-[18px] text-[9px]",
  sm: "size-7 text-xs",
  md: "size-10 text-sm",
} as const;

export type AvatarSize = keyof typeof SIZE;

/**
 * Round avatar — the image when available, otherwise the name's initial. Pass
 * `presence` to overlay a status dot in the bottom-right corner (DM rows, member
 * rows). `size` is `md` (40px, list rows) by default, `sm` (28px, dense member
 * lists), or `xs` (18px, the typing-indicator avatar stack). The single avatar
 * used everywhere — rooms, DMs, members, the account chip, and message rows.
 */
export function Avatar({
  name,
  avatarUrl,
  presence,
  size = "md",
}: {
  name: string;
  avatarUrl?: string;
  presence?: PresenceStatus;
  size?: AvatarSize;
}) {
  const img = avatarUrl ? (
    <img
      src={avatarUrl}
      alt=""
      className={`${SIZE[size]} shrink-0 rounded-full bg-surface-muted object-cover`}
    />
  ) : (
    <div
      aria-hidden="true"
      className={`flex ${SIZE[size]} shrink-0 items-center justify-center rounded-full bg-surface-muted font-medium text-fg-muted`}
    >
      {initialOf(name)}
    </div>
  );
  if (presence === undefined) return img;
  return (
    <span className="relative shrink-0">
      {img}
      <PresenceDot
        presence={presence}
        // Dossier .pdot: a 2.5px masked-cutout ring in --color-bg so the dot
        // reads on any avatar/background (ring, not border — no layout cost).
        className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 ring-[2.5px] ring-bg"
      />
    </span>
  );
}

/** First character of a name, ignoring a leading Matrix sigil (`!`/`#`/`@`). */
function initialOf(name: string): string {
  const clean = name.replace(/^[!#@]/, "").trim();
  return clean.charAt(0).toUpperCase() || "?";
}
