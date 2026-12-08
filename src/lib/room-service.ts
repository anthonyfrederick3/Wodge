import type { MatrixDataLayer } from "@chat/contracts/data-layer";

type MembershipLayer = Pick<MatrixDataLayer, "getMembership" | "inviteUser">;

export const isServiceInRoom = async (
  layer: Pick<MatrixDataLayer, "getMembership">,
  roomId: string,
  serviceUserId: string,
): Promise<boolean> => {
  const membership = await layer.getMembership(roomId, serviceUserId);
  return membership === "join" || membership === "invite";
};

export const ensureDocumentsService = async (
  layer: MembershipLayer,
  roomId: string,
  serviceUserId: string | undefined,
): Promise<void> => {
  if (serviceUserId === undefined) return;
  try {
    if (await isServiceInRoom(layer, roomId, serviceUserId)) return;
    await layer.inviteUser(roomId, serviceUserId);
  } catch {
    const present = await isServiceInRoom(layer, roomId, serviceUserId).catch(() => false);
    if (!present) {
      throw new Error(
        "The documents service isn’t in that room and you can’t add it. Ask a room admin to share the first document there.",
      );
    }
  }
};
