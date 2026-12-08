import type { Method } from "matrix-js-sdk";

// Synapse Admin API types extracted from WebDataLayer (god-file split): the
// adminRequest signature + the /_synapse/admin response shapes.

/** The signature adminRequest returns (path is relative to /_synapse/admin). */
export type AdminRequestFn = (
  method: Method,
  path: string,
  queryParams?: Record<string, string>,
  body?: Record<string, unknown>,
) => Promise<unknown>;

/** The Synapse Admin API's GET /_synapse/admin/v1/rooms response shape. */
export interface SynapseRoomsResponse {
  rooms?: {
    room_id: string;
    name?: string | null;
    joined_members?: number;
    encryption?: string | null;
    public?: boolean;
    room_type?: string | null;
    creator?: string | null;
  }[];
  next_batch?: string | number | null;
}

/** The Synapse Admin API's GET /_synapse/admin/v2/users response shape. */
export interface SynapseUsersResponse {
  users?: {
    name: string;
    displayname?: string | null;
    admin?: boolean;
    deactivated?: boolean;
  }[];
  next_token?: string | number | null;
}
