import type { Activity } from './contract';
import type { Wire } from './wire';

export interface AdminUser {
  id: string;
  username: string;
  displayName: string;
  admin: boolean;
  service: boolean;
  disabled: boolean;
  pending: boolean;
  created: number;
  lastSeen: number;
  devices: number;
}

export type AdminRoom = Wire<'AdminRoom'>;
export type Policy = Wire<'Policy'>;

export interface PendingInvite {
  username: string;
  displayName: string;
  service: boolean;
  admin: boolean;
  expires: number;
}

export interface AdminOverview {
  users: AdminUser[];
  rooms: AdminRoom[];
  invites: PendingInvite[];
  policy: Policy;
}

export type UserAction = 'disable' | 'enable' | 'promote' | 'demote';
export type RoomAction = 'destroy' | 'record' | 'unrecord';

export interface AdminClient {
  overview(): Promise<AdminOverview>;
  invite(input: { username: string; displayName: string; service: boolean; admin: boolean }): Promise<{ code: string; expires: number }>;
  user(uid: string, action: UserAction): Promise<void>;
  room(id: string, action: RoomAction): Promise<void>;
  setPolicy(policy: Policy): Promise<void>;
  log(): Promise<Activity>;
}
