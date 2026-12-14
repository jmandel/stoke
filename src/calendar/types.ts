export const maxCallMinutes = 24 * 60;
export type Rule = {
  anchor?: string;
  frequency: "weekly" | "fortnightly" | "fourweekly" | "monthly" | "dates";
  until: string;
};
export type Audience = "public" | "members" | "chairs";
export type Call = {
  isTemplate?: boolean;
  id: string;
  version: string;
  title: string;
  owner: string;
  ownerName: string;
  space?: string;
  start: string;
  minutes: number;
  cancelled: boolean;
  reason?: string;
  series?: string;
  rule?: Rule;
  list?: string;
  invites?: { owner: string; list: string }[];
  notes?: string;
  join?: string;
  source?: number;
  audience: Audience;
  recurrenceId?: number;
  changed?: boolean;
  updated?: string;
  canManage?: boolean;
};
export type Owner = {
  id: string;
  name: string;
  space?: string;
  canManage?: boolean;
  lists?: string[];
};
export type Filter = {
  owners?: string[];
  series?: string[];
  ids?: string[];
  q?: string;
  mine?: boolean;
  hideCancelled?: boolean;
};
export type Saved = { id: string; name: string; filter: Filter; feed: boolean };
export type Personal = {
  version: string;
  dates: string[];
  series: string[];
  owners: string[];
  views: Saved[];
};
export type Agenda = {
  calls: Call[];
  owners: Owner[];
  personal: Personal;
  wgm: string[];
};
export type Preference =
  | {
      version: string;
      action: "add" | "remove";
      kind: "date" | "series" | "owner" | "space";
      id: string;
    }
  | {
      version: string;
      action: "save";
      name: string;
      filter: Filter;
      issue?: boolean;
    }
  | { version: string; action: "delete" | "issue" | "revoke"; id: string };
export type Change = {
  versions?: Record<string, string>;
  action: "create" | "edit" | "cancel" | "restore";
  scope: "one" | "future" | "all";
  call: Call;
  preview: boolean;
};
export type ChangeResult = { calls: Call[]; warnings: string[] };
export type Actor = {
  practitioner?: string;
  method?: string;
  agent?: { scope: any; device?: any; [k: string]: any };
};
