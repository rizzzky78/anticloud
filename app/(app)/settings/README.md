---
page: Settings & Account
route: /settings
root: ../../../README.md
---

# Settings & Account

**Route / access:** `/settings`, reached via the "Settings" link at the bottom of the sidebar.
**Part of:** [Project root README](../../../README.md)

## Purpose

Lets a user manage their profile, appearance, account security and connected services, and sign out.

## Layout

A "Settings" page header, then section navigation and the active section:

- **Narrow content area:** a horizontally scrollable strip of section pills under the header.
- **Wide content area (`@3xl/main` and up):** a sticky vertical list on the left (label + one-line summary), with the section on the right (max width `4xl`).

Each section has a heading (title + description) followed by a stack of cards. Cards share one rhythm: header (title, description, optional status badge or action), content, and a bordered footer holding the primary actions on the right.

The active section is stored in the URL as `?tab=<id>`, so every section is linkable:

| Section | URL | Contents |
| --- | --- | --- |
| Profile (default) | `/settings` or `/settings?tab=profile` | Public profile (picture upload/remove, full name, username) and read-only Account details (email, role, member since, user ID) |
| Appearance | `/settings?tab=appearance` | Theme: Light / Dark / System mode and a palette for each of light and dark |
| Security | `/settings?tab=security` | Password change, two-factor authentication, active sessions, sign out of this device |
| Integrations | `/settings?tab=integrations` | Google Drive connection, or an empty state when the server has no Google credentials |

An unknown `tab` falls back to Profile. The Google consent round-trip returns to `?tab=integrations&drive=connected|error` (a bare `?drive=` also opens Integrations).

Files in this folder: `page.tsx` (Suspense wrapper), `settings-view.tsx` (session gate, header, section switch, sign-out card), `settings-nav.tsx`, `settings-section.tsx`, `settings-sections.ts` (section list and `?tab=` parsing), `profile-settings.tsx`.

## What the user can do

- Upload, change or remove their profile picture (PNG, JPG, WebP, GIF or AVIF, up to 5 MB).
- Edit their full name and username and save or discard changes.
- Switch color mode (Light, Dark, System) and choose a palette for each mode.
- Change their password, optionally signing out other devices.
- Turn two-factor authentication on or off and generate new backup codes.
- Review signed-in devices and sign out one or all other devices.
- Connect, reconnect, retry failed syncs for, or disconnect Google Drive.
- Sign out of the current device.

## States & feedback

- "Save changes" is disabled until a field actually changes; "Discard" appears while there are unsaved edits; a spinner shows while saving. Field errors appear under the field.
- Toasts confirm or report errors for every action.
- "Sign out" shows a spinner and disables while processing, then redirects to Sign In.
- Email and role are read-only ("Cannot be changed" / "Managed by administrators").
- Switching sections moves keyboard focus to the new section heading.

## Flow

Reached from the sidebar and the user menu. Signing out redirects to [Sign In](../../(auth)/sign-in/README.md).
