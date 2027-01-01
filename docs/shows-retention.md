# Verified-human retention receipts

Passki issues Sybil-resistant "a real person came back" receipts. A view counts only when a `.passki.eth` name owner signs in with a passkey (WebAuthn `passkey` or ML-DSA-65 passkey) and attests they watched an episode. Wallet logins are refused. One palias counts once per episode.

Live page: [https://passki.xyz/shows](https://passki.xyz/shows)

## Public JSON

| Endpoint | What it returns |
| --- | --- |
| `GET /api/shows/leaderboard` | Series ranked by the Wilson lower bound of episode 1 → episode 2 returns |
| `GET /api/shows` | Series list and ordered episodes (external media URLs only) |
| `GET /api/shows/:id` | One series |
| `GET /api/shows/:id/stats` | Unique verified viewers, EpN → EpN+1 return rates, Wilson scores, snapshot hash |
| `GET /api/shows/:id/receipt` | Latest creator-signed ML-DSA-65 stats receipt |
| `GET /api/shows/nonce` | Single-use sign-in nonce |

Public stats never list viewer paliases.

## Write path

1. Creator: `POST /api/shows` with `{ id, title, episodes, login }` after Sign in with Passki.
2. Viewer: `POST /api/shows/:id/views` with `{ episodeId, watchPercent, login }`. `watchPercent` must be at least 70.
3. Optional paid episode: `GET /api/shows/:id/episodes/:episodeId` returns the same x402 / SuiPay 402 as creator licensing. `POST` with payment plus passkey login unlocks and counts as a paid return.
4. Creator signs the current stats snapshot as a retention receipt (`Passki Retention Stats Receipt v1`) and `POST`s the envelope to `/api/shows/:id/receipt`. If a Walrus publisher is configured, Passki mirrors the envelope the same way receipt batches are published.

## Embed

```html
<script src="https://passki.xyz/login.js"></script>
<script src="https://passki.xyz/shows.js"></script>
<script>
  PasskiShows.leaderboard().then(console.log);
  PasskiShows.attest({ seriesId: 'passki-returns', episodeId: 'ep1', watchPercent: 80 });
</script>
```

No video is hosted. Episodes carry optional external `https` media URLs.
