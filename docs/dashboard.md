# Web dashboard

https://shadyyasser.github.io/autopost/dashboard/

A glass-style page (Takwen colors) that shows, for every account:

- how many videos are left in each Drive folder and for how many days they last
- the queue: which video goes out next, in order, with "publish now", "one platform" and "skip"
- today's and tomorrow's slots with the video (and the Takwin dua) that is next in line for each
- the texts of every sheet-based brand (Takwin duas, Quran reels, الصلاة على النبي), editable in place,
  plus "new row"; brands that post to the same Facebook page are shown as one page
- everything published in the last 30 days with links, and totals per platform
- a pause / resume switch for automatic publishing

## How it works

- `.github/workflows/dashboard.yml` runs `python -m autopost dashboard-export` (read-only), puts `site/` and
  the fresh `data/status.json` into the `gh-pages` branch under `dashboard/`, and keeps a single dashboard
  commit there (the privacy policy pages stay as they are). It runs after every publish / prescreen /
  dashboard-action run, every 30 minutes, and from the dashboard's refresh button.
- Buttons start workflows through the GitHub API with a fine-grained token that is stored only in your
  browser (Settings tab): `publish.yml` (test-post) for publishing now, `dashboard-action.yml` for
  sheet edits, skip / unskip and pause / resume.
- The token needs one permission on this repository only: **Actions: Read and write**.

The data file is public like the repository itself (titles, Drive file ids, the sheet link); the controls
need the token.
