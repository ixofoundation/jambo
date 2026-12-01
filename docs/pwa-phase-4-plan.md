# PWA Phase 4: push notifications (work plan)

Status on 1 Dec 2026: built on `feat/pwa-phase-4`, mute rule replaced by a silent notice in the worker, worker renews the pusher itself; how it works is in `docs/pwa.md`. Not yet tested on real phones or against Sygnal (no app entry for JAMBO yet). Builds on Phases 1–3.

## What we're building

A youth gets a phone notification when **support messages them in a DM**, even with JAMBO closed. Tapping it opens that DM in JAMBO.

That's the whole scope. Nothing else pushes.

## How it works

No new server, database or notification service. It's the same setup as Portal Lite (ixoworld/ixo-portal-lite, `components/Pages/Lite/lib/push.ts`):

1. JAMBO asks the browser for a push subscription (Web Push, with our public VAPID key).
2. JAMBO registers that subscription with the youth's Matrix homeserver as a **pusher** (`setPusher`, `kind: "http"`).
3. When a message arrives, the homeserver checks the account's **push rules**. If they say "notify", it sends the event to Sygnal (`https://sygnal.ixo.world/_matrix/push/v1/notify`).
4. Sygnal sends it to the browser's push service (Google, Apple, Mozilla, Microsoft).
5. JAMBO's service worker gets the push and shows the notification.

## Why only support DMs

Write this into `docs/pwa.md` when it's built.

- **Claim approved, payment received:** these happen on the chain, not in Matrix, so a Matrix pusher never sees them. Pushing them would need our own sender (watch the chain, store subscriptions, send). That's a separate project.
- **The shared support room:** every youth in an entity is in one public support room (`#<entity did>-sup:<homeserver>`). It pushes for `@room` messages, or for other people's messages that happen to contain the youth's display name. JAMBO doesn't change push rules (see "Mute rule" below); the worker shows these as one silent "New message on ixo" notice.
- **Replies to a youth's own support threads:** these are posted in the shared support room, so they only get that silent notice. They still show in the in-app unread count (`hooks/useSupportUnread.ts`). This is a known gap. Covering it needs our own push gateway.
- **Everything else on the ixo account:** push rules belong to the whole Matrix account, not to one app. JAMBO can't ask for "only support DMs" while Portal Lite gets everything. See "Shared accounts" below.

## Shared accounts (team leads, org heads, our team)

The same ixo account is used in JAMBO, Portal, Portal Lite and ixo Mobile. Every app with a pusher gets the same notifications.

- **Normal youth:** they only use JAMBO. They get support DMs and support DM invites, and the silent notice for the support room's `@room` messages and the odd invite to another ixo room.
- **Team leads, org heads, our team:** if they turn push on in JAMBO **and** another ixo app, both get every message, including chats JAMBO can't open. We accept that. Like Portal Lite, JAMBO shows them the list of where their push already goes, so they can choose.
- We'd only build our own push gateway (one that drops anything that isn't a support DM) if those duplicates bother people in practice.

## Work

### 1. Service worker (`sw/sw.js`)

- `push` handler. Parse the payload Sygnal sends (`notification.room_id`, `event_id`, `sender`, `sender_display_name`, `content`, `counts.unread`).
  - Every push **must** show a notification (`userVisibleOnly`). Otherwise Chrome shows its own "This site has been updated in the background" notice.
  - DM text visible: title is the support agent's name, body is the message.
  - DM encrypted (no `content.body`): title "Support", body "New message from support". No text.
  - DM invite: "Support wants to chat with you".
  - Anything else (shared accounts only): "New message on ixo". Don't invent detail.
  - `tag` = room id, so a burst of messages in one DM replaces one notification instead of stacking.
- `notificationclick` handler. Focus an open JAMBO window if there is one, otherwise open one. Go to the DM screen (`screens/supportDm.tsx`) for that room. For other rooms, open the support list.
- `pushsubscriptionchange` handler. Re-subscribe and update the pusher. Portal Lite's worker does this with a token it keeps. JAMBO's worker reads the homeserver, token and pusher settings the page saves in IndexedDB while push is on; if that fails, the page puts the pusher back on the next app open.
- Bump nothing by hand: `scripts/build-sw.js` already stamps the version.

### 2. Push client (`lib/pwa/push.ts`, new)

Model it on Portal Lite's `push.ts`.

- `pushSupported()`: service worker, `PushManager` and `Notification` present. On iPhone, only when installed to the Home Screen (iOS 16.4+).
- `pushState()`: `unsupported | allow | blocked | on | off`.
- `turnPushOn()`:
  1. `Notification.requestPermission()`. Only called from a tap.
  2. `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`.
  3. `setPusher` with:
     - `app_id`: `earth.ixo.jambo.web` (to be confirmed with Petrus)
     - `app_display_name`: `JAMBO` (so it reads clearly in Portal Lite's pusher list)
     - `device_display_name`: browser and phone, e.g. "Chrome on Android"
     - `pushkey`: the subscription's `p256dh`
     - `data`: `{ url: <gateway>, endpoint, auth, events_only: true, default_payload: {...} }`
     - `append: false`
  4. Save the pusher settings and token for the worker (see "Mute rule" below for why there's no rule).
  5. Remember "push is on for this user" in `localStorage`.
- `turnPushOff()`: remove the pusher (`kind: null`), clear what the worker kept, unsubscribe.
- `keepPush()`: on each app open while signed in, if push is meant to be on, put the pusher back if it's missing (someone may have removed it from another app's list). Same as Portal Lite.
- `listPushers()` and `removePusher()`: the account's pushers, from `getPushers()`.
- Config from env: `NEXT_PUBLIC_PUSH_GATEWAY_URL`, `NEXT_PUBLIC_PUSH_VAPID_KEY`. Add both to `.env.example`. With no VAPID key set, push is hidden, not broken.

### 3. Mute rule (dropped 1 Dec 2026)

The first build added the rule below. It was taken out: push rules are shared by every ixo app on the account, so it also silenced the support room in Portal Lite and ixo Mobile. The worker now shows the support room as one silent notice instead (`docs/pwa.md`, "No push rules"). Kept for the record:

One override rule per shared support room the youth is in:

```
PUT /_matrix/client/v3/pushrules/global/override/jambo.mute.<room id>
{ "conditions": [{ "kind": "event_match", "key": "room_id", "pattern": "<room id>" }], "actions": [] }
```

- It has to be an **override** rule, not a room rule. The server's default `@room`, display-name and room-upgrade rules are override rules and run before room rules. Override rules a user adds run before the defaults.
- Skip it for support admins (`fetchSupportAdminUserIds`), so their pushes from the room still work.
- It's on the youth's account only, so it mutes that room in every ixo app for that one person. Nobody else is affected.
- Add it when push is turned on, and when the youth joins another entity's support room while push is on. Remove it when push is turned off.

### 4. Asking for permission

Same pattern as Portal Lite (commit `39d0beb`): push is something the youth chooses.

- **Ask once after sign-in**, as a sheet: "Allow" or "Not now". "Not now" holds on that phone until logout. The browser's own permission prompt only appears after tapping "Allow".
  - Only show it where push can work (not on an iPhone browser tab: there, show nothing; the install sheet already covers installing).
- **Also ask when a youth accepts a support DM invite**, if push isn't on. That's when it matters most. Each offer is asked once; "Not now" after sign-in doesn't stop the DM-invite offer.
- **Settings row** (`screens/settings.tsx`): Push on/off, "Blocked" if the browser denied it (with a line on how to unblock it in the browser).
- **"Pushing to" list** in the sheet and in Settings: every pusher on the account, by app and device. This phone's row stays. Any other can be removed. Say under the list that another app adds its own back when it's next opened.

### 5. Logout

In the logout path that already clears the outbox (`providers/auth.tsx`): remove this phone's pusher, clear what the worker kept, unsubscribe, and clear the "asked" and "on" flags. Do it before the Matrix session is dropped. If it fails (offline), still log out. The pusher then points at a subscription nobody reads, and the homeserver drops it once Sygnal reports it as gone.

### 6. Unread badge

When the app is open, clear notifications for a DM once it's been read, and set the app icon badge (`navigator.setAppBadge`) from the existing support unread count. When closed, set it from `counts.unread` in the push. Skip quietly where the Badging API isn't there.

### 7. Analytics (PostHog)

`push_prompt_shown`, `push_enabled`, `push_declined`, `push_blocked`, `push_disabled`, `push_pusher_removed`, `push_opened` (notification tapped). No message content in any event.

### 8. Dev sender

`scripts/push-send.mjs` (like Portal Lite's): sends a test push to one subscription with a local VAPID pair, so the service worker can be tested without Sygnal or a homeserver. The private key comes from an env var, never from the repo.

### 9. Tests

- Unit: payload → notification text (DM, encrypted DM, invite, other room), `pushState()`, the silent notice for the support room, worker pusher renewal, should-ask logic.
- Service worker: push and click handlers with a fake `self.registration`.
- By hand: Android Chrome (installed and not installed), iPhone installed from the Home Screen, Desktop Chrome. Push with the app closed, tap it, check it opens the right DM. Turn off, log out, check no push arrives.
- Check that a team lead account with Portal Lite push on sees both pushers in the list.

### 10. Docs

- `docs/pwa.md`: how push works, the "why only support DMs" note, the env vars.
- `docs/pwa-plan.md`: mark Phase 4 built.

## Needed from others (doesn't block building)

| What | Who |
| --- | --- |
| A Sygnal app entry `earth.ixo.jambo.web`, type `webpush`, in `ixofoundation/ixo-terra-infra` `config/yml/helm_values/core-values/ixo_sygnal.yml`, per network. With `vapid_contact_email` and `allowed_endpoints` for Apple, Google, Mozilla and Microsoft. Or confirm JAMBO can share Portal Lite's `earth.ixo.lite.web` entry. | Petrus / infra |
| A VAPID key pair per network. Private half in Vault, public half as `NEXT_PUBLIC_PUSH_VAPID_KEY` in Vercel. | Petrus / infra |
| Confirm JAMBO's homeservers can reach `sygnal.ixo.world`. | Petrus |
| Does ixo Mobile put its pusher back when opened? (Affects what the "Pushing to" note says.) | ixo Mobile team |

Until those exist, everything can be built and tested with the dev sender.

## Done when

- A youth with push on gets a notification for a new support DM with JAMBO closed, on Android and on an installed iPhone app, and tapping it opens that DM.
- `@room` and name mentions in the shared support room don't push.
- Logout and "off" stop pushes on that phone.
- The tests above pass, and `docs/pwa.md` explains why only support DMs push.
