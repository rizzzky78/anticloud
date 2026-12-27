---
page: Search
route: /search
root: ../../../README.md
related:
  - ../files/README.md
---

# Search

**Route / access:** `/search`, reached via the "Search" link in the sidebar.
**Part of:** [Project root README](../../../README.md)

## Purpose

Lets a user find files across their entire library by name, tag, mention, or type, instead of browsing folder by folder.

## What the user sees

A page titled "Search" with one search box. Results follow in the same file list as the main [Files](../files/README.md) page. A side panel holds the filters: tags, uploader, file type and upload date. On a phone the filters open from a button next to the search box. Active filters are listed as chips above the results.

## What the user can do

Type a search term; results update while typing. Narrow them with the filters, and remove one filter with the cross on its chip. More results load while scrolling. Clicking a result opens its [file detail page](../files/[id]/README.md).

## States & feedback

- The search and its filters are part of the address, so a search can be bookmarked or shared.
- Without a term or a filter the page invites to search; without matches it says so.
- Results only ever include files the current user is permitted to see.

## Flow

Reached from the sidebar. Selecting a result leads to that file's detail page; there's no dedicated "back" — the user returns to Search via the sidebar link.
