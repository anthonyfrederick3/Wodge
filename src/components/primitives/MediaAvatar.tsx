import type { PresenceStatus } from "@chat/contracts/dtos/admin";
import { useMediaBlobUrl } from "../../hooks/media/useMediaBlobUrl";
import { Avatar, type AvatarSize } from "./Avatar";

/**
 * An {@link Avatar} whose image is an `mxc://` URI, fetched as an in-memory blob
 * (IL-4-clean — never a disk-cached `<img src=https-url>`). Falls back to the
 * name's initial while loading or when there's no avatar. Keeps the `Avatar`
 * primitive presentational; only this wrapper touches the media pipeline.
 * `presence` overlays a status dot (DM / member rows), same as {@link Avatar}.
 */
export function MediaAvatar({
  name,
  mxc,
  presence,
  size,
}: {
  name: string;
  mxc: string | undefined;
  presence?: PresenceStatus;
  size?: AvatarSize;
}) {
  const blobUrl = useMediaBlobUrl(mxc);
  return (
    <Avatar
      name={name}
      {...(blobUrl !== undefined ? { avatarUrl: blobUrl } : {})}
      {...(presence !== undefined ? { presence } : {})}
      {...(size !== undefined ? { size } : {})}
    />
  );
}
