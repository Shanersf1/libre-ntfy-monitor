# Libre ntfy monitor

A local dashboard for a FreeStyle Libre sensor shared through LibreLinkUp. It draws recent glucose readings and sends [ntfy](https://ntfy.sh) alarms when glucose crosses the low or high threshold.

This uses [`libre-link-unofficial-api`](https://www.npmjs.com/package/libre-link-unofficial-api), an unofficial client for Abbott's LibreLinkUp service. It is not affiliated with Abbott or ntfy. It is not a medical device. Keep using the official Libre app for treatment decisions. Abbott can change the service and break this client without notice.

The published client is still alpha and sends LibreLinkUp version `4.7.0` unless you override it. This app sets `4.16.0`, which Abbott has required. If login fails and mentions a newer `minimumVersion`, update `LIBRE_LINK_UP_VERSION` and restart.

## Run it

Requires Node.js 20 or newer.

```bash
npm install
copy .env.example .env
```

On macOS or Linux, use `cp .env.example .env`.

Fill in `.env`:

| Variable | Purpose |
| --- | --- |
| `LLU_EMAIL` | LibreLinkUp follower email |
| `LLU_PASSWORD` | LibreLinkUp password |
| `LLU_REGION` | Starting region: `eu`, `eu2`, `us`, `au`, or `ca`. UK accounts are often `eu2`. The client follows Abbott's region redirect. |
| `NTFY_TOPIC` | Secret topic name. Treat it like a password. |
| `NTFY_URL` | ntfy server. Default `https://ntfy.sh`. |
| `LIBRE_LINK_UP_VERSION` | App version header sent to Abbott. |
| `POLL_INTERVAL_SEC` | How often readings are fetched. Minimum 120 seconds. |
| `HOST` | Bind address. Leave this as `127.0.0.1`. |
| `PORT` | Default `3000`. |

Generate a topic:

```bash
node -e "console.log('libre-' + crypto.randomUUID().replaceAll('-', ''))"
```

Subscribe to that topic in the ntfy app, then start the monitor:

```bash
npm start
```

Open http://127.0.0.1:3000. You can also leave the email and password blank in `.env` and enter them in the page. The password stays in memory for the session and is not written back to `.env`.

## Alarms

A reading at or below the low threshold, or at or above the high threshold, sends an ntfy message. The message repeats while the reading stays past that line. Readings are fetched every 2 minutes, so a repeat goes out on the first check after 5 minutes, usually about 6 minutes apart. Returning to the range clears the timer.

Each alert is three notifications, about 1.5 seconds apart, so the phone rings longer than a single ding.

- Low uses ntfy priority **Max** (5).
- High uses ntfy priority **High** (4).

ntfy does not accept a custom sound from this server. In the ntfy app, open the topic, enable custom notification settings, and choose one sound for Max and another for High. The dashboard buttons **Test low sound** and **Test high sound** send one burst on each channel.

A lost sensor signal stays on the dashboard and does not send an ntfy message.

## Graph

The chart shows LibreLinkUp history for about the last 12 hours. Points are saved in `data/series.json` so a restart does not clear the line. That file stays on this machine.

## Security

The server listens on `127.0.0.1` only. Do not set `HOST` to a public address. Anyone who can open the page can see glucose readings and the ntfy topic, and can submit the LibreLinkUp password.

Keep `.env` private. The topic name is the only thing protecting the ntfy feed.

Before you deploy or upgrade dependencies, run `npm audit`. The Libre client is unofficial and can stop working when Abbott changes the API.
