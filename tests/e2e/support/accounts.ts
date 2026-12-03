import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Accounts created by auth.setup.ts and their saved browser sessions. */
export const AUTH_DIR = join(process.cwd(), "tests", "e2e", ".auth");

export type AccountKey = "admin" | "alice" | "bob";

export interface SeededAccount {
  id: string;
  username: string;
  email: string;
  name: string;
  password: string;
  role: string;
  storageState: string;
}

export const storageStateFor = (key: AccountKey) => join(AUTH_DIR, `${key}.json`);

export function saveAccounts(accounts: Record<AccountKey, SeededAccount>): void {
  mkdirSync(AUTH_DIR, { recursive: true });
  writeFileSync(join(AUTH_DIR, "accounts.json"), JSON.stringify(accounts, null, 2));
}

export function loadAccounts(): Record<AccountKey, SeededAccount> {
  return JSON.parse(readFileSync(join(AUTH_DIR, "accounts.json"), "utf8"));
}
