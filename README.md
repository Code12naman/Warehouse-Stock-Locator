# Stock Locator

A single-page stock locator for a motorbike-parts warehouse. It uses Express, SQLite, vanilla JavaScript, and an append-only event history. The interface is an industrial floor tool rather than a dashboard or marketing page.

## Requirements

- Node.js 20 or newer
- npm

## Setup and run

```powershell
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). On an empty database, the first screen asks you to create the first administrator. No account or password is preconfigured.

By default, SQLite stores data in `stock-locator.sqlite` in the current working directory. Set `DB_PATH` to use another file. Set `PORT` to change the HTTP port. In production, set `NODE_ENV=production` to enable the secure cookie flag and terminate TLS at the server or a trusted reverse proxy.

To load the sample B1 · F1 warehouse into a database with no existing B1 building:

```powershell
npm run seed
```

The seed script never creates users or passwords. It can optionally attribute seed events to a real user by setting `SEED_USER_ID`. The script refuses to overwrite an existing B1 layout.

## Tests

```powershell
npm test
```

Tests use Node's built-in `node:test` runner, in-memory SQLite databases, and Supertest.

## Roles

| Role | Access |
| --- | --- |
| Admin | Search, history, stock and layout changes, and crew account management |
| Manager | Search, history, stock changes, and warehouse layout management |
| Viewer | Search and history only |

Authorization is enforced by server middleware on API routes; hiding navigation items is only a usability measure. The only public API paths are login and the first-run setup endpoint. New and reset accounts must change their password before any other API use. Five reserved password attempts cause a 60-second lockout, including concurrent attempts. Login and setup are limited to 20 requests per minute per IP; exceeding the limit returns 429. Incorrect and locked-account logins share the same 401 response to avoid username enumeration. At least one administrator must remain; the last admin cannot be demoted. Sessions use an httpOnly, SameSite=Strict cookie and expire after 15 minutes without authenticated activity; authenticated requests refresh the cookie and session timestamp.

The current hash route and the session's last route retain the selected floor, open rack, and selected slot so a browser refresh returns to the same working location.

## Locations and stock

The location code is derived from the location hierarchy and one-based indexes, for example `B1 · F1 · R3-C2-B`. Levels are lettered A, B, C; columns are numbered from 1. Removing a level or column compacts subsequent indexes, and box audit timelines record label changes caused by compaction. Building, floor, and rack codes are trimmed and normalized to uppercase while names retain their entered case. Startup migration records code changes as rename events; if normalization would create a duplicate, that row is left unchanged and a warning is logged. A box occupies a single level/column pair, and all box quantities are validated as non-negative whole numbers.

The layout API is rooted at `/api/layout`, stock records at `/api/boxes`, fuzzy lookup at `/api/search?q=...`, and event history at `/api/history`. JSON routes return explanatory errors, use 409 for conflicting deletions/occupied slots, and include potential duplicate-location warnings when a box is created or edited.

## Audit and historical views

Warehouse and account changes append an event in the same SQLite transaction as the write. Triggers reject event updates and deletions. The history view rebuilds the layout and stock by replaying events through the selected timestamp, including locations removed later. Slot timelines are newest-first and include the actor and before/after snapshots. History timestamps containing a time must include an explicit timezone (for example `Z` or `+05:30`); the UI sends ISO instants and the user's local-day start for changed-slot markers.

History is only complete from the moment event recording begins. Direct database modifications bypass the application audit trail and therefore cannot be reconstructed. The UI's floor picker lists floors that currently exist; a floor deleted after a historical date can still be queried through its retained floor ID in the history API.

## Search

Search normalizes case and diacritics, tokenizes the query and part fields, and scores tokens with an in-house Damerau-Levenshtein distance implementation. Prefix matches are also allowed. A token of 4–5 characters can have one edit; a token of 6 or more can have two; shorter tokens require exact or prefix matches. Results group boxes by item name, size, and color, summing quantity and listing matching locations. With an empty search box, Find lists all parts matching the selected filters; filters default to All.

## Design and implementation decisions

- One Express process serves static files and JSON APIs; no frontend framework or client router dependency is used.
- Passwords use Node's built-in `crypto.scrypt` with a fresh random 16-byte salt.
- Rack shelving is rendered as an accessible table with selectable stock cells and direct level/column controls. Tables scroll within their own containers on narrow screens.
- The responsive interface uses system fonts and no external assets or frontend dependencies. Light mode is the default, with a manual theme toggle and system dark mode when no preference is saved.
- Box editing, moving, confirmation, account creation, and keyboard-shortcut help use in-page dialogs. Box labels have a print-only layout.
- The Find screen jumps directly to a box when its exact box code is entered or scanned; `/`, `N`, and `?` open search, add-box, and shortcut actions.
- Dates use the local display format `11 Dec 2026, 11:58`; only the History banner includes the user's time-zone name.
- IDs remain stable across layout edits and historical replay, while human-facing location codes are computed from the current or replayed hierarchy.

## Limitations

- This is a local, single-server warehouse application. It has no multi-site synchronization, external identity provider, password recovery email, or deployment automation.
- The database file should be backed up using SQLite-aware procedures, and production deployments should use HTTPS, filesystem permissions, and a managed backup plan.
- Search currently evaluates the warehouse's stock set in application memory; it is intended for a compact warehouse inventory rather than an unbounded catalogue.
- The seed dataset is illustrative and should be replaced with actual inventory before operational use.
