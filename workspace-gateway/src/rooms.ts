export interface RoomConnectorDeps {
  readonly homeserver: string;
  readonly serviceToken: string;
  readonly fetchImpl?: typeof fetch;
}

export type RoomConnector = (roomId: string) => Promise<boolean>;

export function createRoomConnector(deps: RoomConnectorDeps): RoomConnector {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const inFlight = new Map<string, Promise<boolean>>();

  const join = async (roomId: string): Promise<boolean> => {
    const res = await fetchImpl(
      `${deps.homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${deps.serviceToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    if (res.ok) return true;
    if (res.status === 403 || res.status === 404) return false;
    throw new Error(`joining ${roomId} answered ${String(res.status)}`);
  };

  return (roomId) => {
    const held = inFlight.get(roomId);
    if (held !== undefined) return held;
    const attempt = join(roomId).finally(() => {
      inFlight.delete(roomId);
    });
    inFlight.set(roomId, attempt);
    return attempt;
  };
}
