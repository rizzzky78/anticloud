---
page: Sign In
route: /sign-in
root: ../../../README.md
related:
  - ../sign-up/README.md
---

# Sign In

**Route / access:** `/sign-in`, reached by visiting the app while logged out (any protected page redirects here) or via the "Sign in" link on the sign-up page.
**Part of:** [Project root README](../../../README.md)

## Purpose

Lets a returning user authenticate to reach their files and account.

## What the user sees

A wide glass panel over the full-screen nebula carousel. On large screens it splits in two: the left half carries the Anticloud wordmark, the headline "Your files, on your own ground." and three feature rows (self-hosted storage, sharing on your terms, hardened access); the right half holds the form. On smaller screens only the form half shows, with the wordmark above the "Sign in" heading. The form has an "Email or Username" field, a "Password" field with a show/hide toggle, a primary "Sign in" button, a "Continue as guest" button and a "Sign up" link. A footer credits the site's creator.

## What the user can do

- Enter an email address or a username plus a password and submit to sign in.
- Reveal or hide the typed password.
- Continue as a guest to browse public files.
- Follow the "Sign up" link to create a new account instead.

## States & feedback

- Inline validation errors appear under a field if it's left empty.
- A "Caps Lock is on" hint shows under the password while Caps Lock is active.
- Server failures show as an inline destructive alert above the fields: "Too many attempts" when rate-limited, "Sign in blocked" with the server's reason (e.g. a disabled account), or "Couldn't sign you in" for wrong credentials.
- The submit button shows a spinner and "Signing in…" while the request is in flight, and stays busy until the next page loads.

## Flow

Users land here from a redirect off any authenticated page, or from the header/sign-up link. On success they're taken to [Files](../../(app)/files/README.md).
