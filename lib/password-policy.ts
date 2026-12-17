/**
 * Account password policy (OWASP ASVS 2.1.1/2.1.2): 12 to 128 characters, no
 * composition rules. Shared by Better-Auth, admin actions and the client forms.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Per-file access password: 4 to 128 characters (Unicode code points), no
 * composition rules. The upper bound only caps scrypt work per request.
 * Kept here, not in lib/file-password.ts, so client forms can import it.
 */
export const FILE_PASSWORD_MIN = 4;
export const FILE_PASSWORD_MAX = 128;
