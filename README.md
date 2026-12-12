# Family Calendar Picker

Upload 100–150 trip photos, share one link, and let the whole family narrow them down to the
best 13 (e.g. cover + 12 months, or prints for framing) by tapping their favorite of two photos, over and over.

## How it picks the winners

- **Head-to-head duels** (like the MKBHD photo tests). Two photos on screen, tap the one you'd rather
  have on your wall. "Can't decide" and "Skip" are available; Undo fixes mis-taps.
- **Everyone's votes are combined with a Bradley-Terry model**, the same math behind chess ratings,
  fitted over all votes at once, so a photo's score reflects who it beat, not just how often it was shown.
- **Smart matchmaking.** Early on everyone sees a broad mix. As results come in, the app spends votes on
  photos near the cut line for the top 13 and shows each person photos they haven't judged yet.
  (In simulation this beat random pairing: ~83% vs ~66% of the best-possible picks at 70 votes/person.)
- **Fair to everyone.** Heavy voters are down-weighted, so nobody's taste counts more by clicking more.
- **Knows when it's done.** The organizer page shows how many of the 13 spots are "locked in" versus
  "contested", plus a list of close calls.
- **Trends.** Each person's favorites, who agrees with the family most, "signature picks" (photos someone
  likes much more than everyone else), the most divisive photos, and average appeal per trip and photographer.
- **Organizer tools.** 📌 pin or ✖ exclude any photo, cap photos per trip for variety, choose how many winners
  you want (13 by default), and download the final list (with original filenames and pixel sizes) as a CSV.
- **Print-aware.** Each photo shows the largest size it prints sharply (about 200 pixels per inch, from the
  original file's dimensions), and low-resolution winners are flagged, which matters if you frame them.
- **Keeps the surprise.** The family-facing pages never mention a calendar or a number of winners
  ("Family Favorites" by default, renameable in settings). Only the organizer page knows the plan.

Plan on roughly **50–80 votes per person** (about 5 minutes). Voters can't see photographer or trip labels,
so there's no bias toward whose photo it is.

## Run it

```bash
npm start            # needs Node 18+, no dependencies to install
```

It prints the voting link and your **admin key**. Open `/admin`, enter the key, and use
**Upload & settings** to add photos (you can label each batch with a trip and photographer). Photos are
resized in your browser to 1800px for fast viewing on phones. **Keep your originals for printing**: the CSV tells
you exactly which original files won.

## Share it with the family

The link needs to be reachable from the internet. Any of these work:

- **Quick & free (your computer is the server):** run `npm start`, then expose it with a tunnel such as
  `npx cloudflared tunnel --url http://localhost:3000` (or ngrok) and send that URL to the group chat. Keep your
  computer on while people vote.
- **Always on:** deploy the included `Dockerfile` to Fly.io, Railway, Render, etc. **Attach a persistent
  volume at `/data`** (that's where photos and votes live), and set `ADMIN_KEY` as an environment variable.

Anyone with the voting link can vote. Treat it like an unlisted link. Names are just labels (typing an existing
name resumes that person's votes, so there's nothing to sign up for).

## Files

- `server.js`: HTTP server and storage (`data/`: photos, `state.json`, append-only `votes.jsonl`)
- `lib/rank.js`: the ranking, matchmaking, and trend analysis
- `public/index.html`: what the family sees · `public/admin.html`: organizer dashboard
- `test/sim.js`: simulate a family voting: `node test/sim.js 8 70` (8 people, 70 votes each; add `random` to compare)
