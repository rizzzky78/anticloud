/**
 * Account password policy (OWASP ASVS 2.1.1/2.1.2): 12 to 128 characters, no
 * composition rules. Shared by Better-Auth, admin actions and the client forms.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
