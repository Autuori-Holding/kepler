# Connect Slack

Kepler shows Slack messages that mention you, your DMs, threads you're in and reactions to what you wrote in Inbox, and lets you reply, react, edit and delete from it. Kepler Agent (⌘J) can also draft a new message to a channel you're in or to a person ("draft a note about the outage and send it to #team-operations"); it posts as you when you press Send on its card. Slack shows "Sent using kepler" under those; Inbox replies have no such line. It does this through a Slack app that you create in your own workspace and point at your own Convex deployment. The app acts only as you, with your user token, and has no bot.

## 1. Create the Slack app

1. Open [`slack-app-manifest.yml`](slack-app-manifest.yml) and replace `<your-deployment>` in both URLs with your deployment's name. They're your deployment's HTTP actions URLs (`.convex.site`, not `.convex.cloud`). `npx convex dashboard` shows the name under Settings → URL and Deploy Key.
2. Open https://api.slack.com/apps, choose **Create New App → From a manifest**, pick the workspace Kepler should read, and paste the edited manifest. Slack may warn that it couldn't verify the events URL. That's expected until step 2, so create the app anyway.
3. If your workspace only allows approved apps, Slack asks an admin to approve it. You can connect once it's approved.
4. On the app's **Basic Information** page, copy the **Client ID**, **Client Secret** and **Signing Secret**. Keep the two secrets private: they go only into your deployment's env.

## 2. Give the deployment the app's credentials

```sh
npx convex env set SLACK_CLIENT_ID <client id> --prod
npx convex env set SLACK_CLIENT_SECRET --prod     # paste each secret when asked, so it stays out of your shell history
npx convex env set SLACK_SIGNING_SECRET --prod
npx convex env set FILE_PROXY_SECRET "$(openssl rand -hex 32)" --prod
```

`FILE_PROXY_SECRET` signs the short-lived links Kepler uses to show Slack images and files. Skip it if the deployment already has one. Leave out `--prod` for a development deployment. The deployment also needs `KEPLER_ENCRYPTION_KEY` (see the README), because it stores your Slack token encrypted.

Then, in the Slack app, open **Event Subscriptions** and choose **Retry** next to the request URL. It turns to Verified once the deployment has the signing secret. This is what makes new DMs, mentions and replies in threads Kepler follows arrive the moment they're sent instead of at the next sync, which runs every 2 minutes and finds mentions through Slack search, so a mention can take a few more minutes to show up.

An app created from an older manifest subscribes only to `message.im` and `message.mpim`. Under **Event Subscriptions → Subscribe to events on behalf of users**, add `message.channels` and `message.groups`, then choose **Save Changes**. They use the `channels:history` and `groups:history` scopes the app already has. Slack sends Kepler every message in the channels you're in, and Kepler drops all of them except the ones that mention you or reply in a thread it follows.

## 3. Connect

In Kepler, open Settings → Integrations. Slack now shows **Connect your Slack app** instead of "Needs setup". Choose it, check the workspace in the top right of Slack's page, and allow access. Kepler syncs once straight away, then on its usual schedule.

## PKCE

Kepler can add PKCE to the Slack sign-in, as it does for Google and Asana. Slack accepts it only from an app with PKCE turned on, and turning it on can't be undone: Slack then treats the app as a public client and its refresh tokens expire after 30 days. To use it, turn on PKCE in the app's **OAuth & Permissions** settings, then:

```sh
npx convex env set SLACK_PKCE 1 --prod
```

The sign-in still uses the client secret, so leaving PKCE off is safe too.

## Read state in Slack

When you read or archive a DM in Kepler's Inbox, Kepler marks that conversation read in Slack too (`conversations.mark`), using the `im:write` scope it already asks for. Group DMs are marked only when the token also has `mpim:write`, and channel mentions and threads aren't marked, because that needs `channels:write` and `groups:write` and would move your read cursor for the whole channel. Kepler doesn't ask for those three scopes. Marking an item unread, or moving it to Later, leaves Slack alone.

## Troubleshooting

- **"Needs setup" stays on Slack:** `SLACK_CLIENT_ID` or `SLACK_CLIENT_SECRET` is missing on the deployment the app points at. `npx convex env list` shows their names.
- **`redirect_uri` error, or `bad_redirect_uri`:** the redirect URL in the app doesn't match `https://<your-deployment>.convex.site/oauth/slack/callback` exactly.
- **`invalid_team_for_non_distributed_app`:** you signed in to a different workspace from the one the app was created in. Pick that workspace in the top right of Slack's page, or create the app in the workspace you want.
- **The events URL won't verify:** `SLACK_SIGNING_SECRET` is missing, or it is from a different app. DMs and mentions still arrive at the next sync, so only instant delivery is affected. Convex logs `slack events: refused a request` each time it turns one away.
- **Slack images and files don't load:** `FILE_PROXY_SECRET` isn't set.
- **Kepler Agent can't message a person ("it needs the im:write scope"):** the app's token predates the `im:write` scope. Add it to the app (the manifest has it), then choose Reconnect under Slack in Settings → Integrations.
- **Slack asks you to reconnect:** you removed the app in Slack, or regenerated its client secret. Connect again from Settings → Integrations.
