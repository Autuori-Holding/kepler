# Google Calendar

Kepler shows your Google calendars beside your sessions, and changes events when you edit them in Kepler. Each deployment needs its own Google OAuth client. This takes about ten minutes.

## 1. Create the OAuth client

1. Open the [Google Cloud console](https://console.cloud.google.com) and create a project, or pick one you own.
2. Enable the **Google Calendar API** (APIs & Services → Library).
3. Set up the consent screen (Google Auth Platform → Branding, then Audience):
   - Give the app a name, such as "kepler", and your support email.
   - User type: **Internal** if you use a Google Workspace account and only you will connect. Otherwise **External**.
   - For an External app in Testing, add your own Google account as a test user.
4. Under Data Access, add these scopes:
   - `openid`
   - `.../auth/userinfo.email`
   - `.../auth/calendar.readonly` (see your calendars and events)
   - `.../auth/calendar.events` (change events you edit in Kepler)
5. Under Clients, create an OAuth client of type **Web application**. Add this **Authorized redirect URI**:

       https://<deployment>.convex.site/oauth/google/callback

   `<deployment>` is the name in your Convex URL: for `https://quiet-otter-123.convex.cloud`, the redirect URI is `https://quiet-otter-123.convex.site/oauth/google/callback`. Kepler builds it from the deployment's `CONVEX_SITE_URL` (`convex/providers/shared.ts`), so it must match exactly. Your development and production deployments have different names, so add one URI for each you use.

   On self-hosted Convex, use your backend's HTTP actions origin (`CONVEX_SITE_ORIGIN`) in place of `https://<deployment>.convex.site`. Google accepts `http://` only for `localhost` and `127.0.0.1`. Every other origin must be `https://`.
6. Copy the client ID and client secret.

## 2. Set the variables

Set both on the deployment. Pipe the values in, so they stay out of your shell history:

    pbpaste | npx convex env set GOOGLE_CLIENT_ID       # after copying the client ID
    pbpaste | npx convex env set GOOGLE_CLIENT_SECRET   # after copying the client secret

Add `--prod` for your production deployment.

| Variable | Value |
| --- | --- |
| `GOOGLE_CLIENT_ID` | The OAuth client ID, ending in `.apps.googleusercontent.com` |
| `GOOGLE_CLIENT_SECRET` | The OAuth client secret |

The deployment also needs `KEPLER_ENCRYPTION_KEY` (see [self-hosting.md](self-hosting.md)), because Kepler encrypts the Google tokens before it stores them.

## 3. Connect

In Kepler, open Settings, then connect Google Calendar. Google asks you to sign in and allow access. Tick **See and download any calendar** when Google shows the checkbox: Kepler can't read your calendars without it, and the connection fails with a message that says so. The change-events permission is optional. Without it, Kepler shows events but can't edit them.

## Notes

- **7-day sign-out.** Google expires the sign-in of an External app in Testing after 7 days, so Kepler would ask you to connect again every week. To avoid that, use an Internal app, or publish the app (Audience → Publish app). A published app that Google hasn't verified shows a warning screen when you connect. You can continue past it for your own account.
- **Disconnecting** in Kepler Settings removes the connection and its synced events from your deployment. To also revoke Kepler's access on Google's side, remove it at <https://myaccount.google.com/permissions>.
