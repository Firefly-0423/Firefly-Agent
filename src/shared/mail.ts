export const MAIL_PLUGIN = "dev.firefly.mail";
export const MAIL_TOOL = "compose";
export type MailModel = { id: string; label: string; destination: string };
export type MailAccount = {
  user: string; host: string; port: number; imap: string; receive: boolean; auto: boolean;
  model: string; destination: string; needsAuthorization?: boolean;
};
export type MailDraft = {
  id: string; account: string; to: string[]; cc: string[]; subject: string; body: string;
  files: {name:string; bytes:number}[]; unknown?: boolean; incoming?: boolean;
};
export type MailView = {
  enabled:boolean; accounts:MailAccount[]; models:MailModel[]; drafts:MailDraft[]; status:string;
};
export type MailCommand =
  | {op:"list"|"poll"|"acknowledge"}
  | {op:"save";account:MailAccount & {password:string}}
  | {op:"remove";user:string}
  | {op:"discard";id:string}
  | {op:"send";id:string;body:string;account?:string};
