# Connect Asana

Kepler reads the Asana tasks assigned to you, comments on tasks you follow, and likes on your comments, and lets you comment back from Inbox. It does this through an Asana app that you create in your own Asana account and point at your own Convex deployment. No one else's app or server is involved.

## 1. Create the Asana app

1. Open the Asana developer console (https://app.asana.com/0/my-apps) and choose **Create new app**. Name it `kepler`, or anything you like: it's the name Asana shows when you sign in.
2. Open **OAuth** in the app's sidebar and add this redirect URL, with your deployment's name in it:

   ```
   https://<your-deployment>.convex.site/oauth/asana/callback
   ```

   It's your deployment's HTTP actions URL (`.convex.site`, not `.convex.cloud`). `npx convex dashboard` shows it under Settings → URL and Deploy Key.
3. Under **OAuth → Permission scopes**, turn on **Full permissions**. Kepler asks for Asana's default scope, which only an app with Full permissions can grant. Without it, the sign-in stops with `forbidden_scopes`.
4. Copy the **Client ID** and **Client secret** from the OAuth page. Keep the secret private: it goes only into your deployment's env.

## 2. Give the deployment the app's credentials

```sh
npx convex env set ASANA_CLIENT_ID <client id> --prod
npx convex env set ASANA_CLIENT_SECRET --prod   # paste the secret when asked, so it stays out of your shell history
```

Leave out `--prod` for a development deployment. The deployment also needs `KEPLER_ENCRYPTION_KEY` (see the README), because it stores your Asana tokens encrypted.

## 3. Connect

In Kepler, open Settings → Integrations. Asana now shows **Connect** instead of "Needs setup". Choose it, sign in to Asana in your browser and allow access. Kepler syncs once straight away, then on its usual schedule.

## Read state in Asana's Inbox

When you read, mark unread or archive an item in Kepler's Inbox, Kepler sets the matching notifications in your Asana Inbox to read or unread, through Asana's Notifications API. A comment matches its own notification, and an assigned task matches every notification about the task. Asana's API has no archive, so an item you archive in Kepler is only marked read in Asana. Each Asana sync also reads the newest page of your Asana Inbox, and an item whose notifications you've already read in Asana is marked read in Kepler. Asana's default scope covers this. If Asana refuses (an older app without Full permissions), Kepler stops asking until you connect again.

## Troubleshooting

- **"Needs setup" stays on Asana:** one of the two env vars is missing on the deployment the app points at. `npx convex env list` shows their names.
- **`redirect_uri` error in the browser:** the redirect URL in the Asana app doesn't match `https://<your-deployment>.convex.site/oauth/asana/callback` exactly.
- **`forbidden_scopes`:** turn on Full permissions (step 1.3), then connect again.
- **Asana asks you to reconnect:** you revoked the app in Asana, or reset its client secret. Connect again from Settings → Integrations.
