# Oshioma Archives

A local macOS app for backing up and preserving a HostGator reseller account (WHM plus every cPanel account) before the hosting is cancelled. It runs only on your Mac, on localhost. There is no cloud, no external database, no telemetry and no AI service.

![Dashboard](docs/dashboard.png)

## Launch

You need **Node.js 22.13 or newer** (`brew install node` or the LTS from nodejs.org). Then:

```bash
cd oshioma-archives && npm run app
```

The first run installs dependencies, builds the app and downloads Chromium for the visible browser, which takes a few minutes. After that it starts in seconds and opens **http://localhost:4377**. You can also double-click **`Oshioma Archives.command`** in Finder.

To try it with simulated accounts and sample archives, without touching your real archive:

```bash
cd oshioma-archives && npm run demo
```

## How to use it

1. **Import accounts.** Load the CSV exported from WHM → List Accounts. Re-importing updates the account details and never resets backup progress.
2. **Settings.** Set your WHM address and choose the watch folder (`~/Downloads` by default).
3. **Backup assistant**
   - **Mode A (assisted manual).** A step-by-step guide for each account, smallest first. Download each full backup into the watch folder. The app detects it, waits until the file stops growing, copies it into `Original Backups/<domain>/` and verifies it.
   - **Mode B (browser automation).** Stays off until you type a confirmation that your provider permits browser automation. It then runs one small test account, which must download and verify successfully before the remaining accounts are offered.
4. **Reports.** Generate the completion report as printable HTML, CSV and JSON.

## Folder layout (`~/Oshioma Archives`)

```
Original Backups/<domain>/backup-…_<user>.tar.gz   (read-only, never modified)
                         metadata.json
                         checksum.sha256            (check by hand: shasum -a 256 -c checksum.sha256)
Extracted Websites/  Website Previews/  Image Library/  Reports/  Database/
```

Set `OA_ROOT=/Volumes/External/Oshioma Archives` to keep the archive on an external drive.

## Safety guarantees

- **Passwords:** you log in yourself. The app never fills, reads or stores login fields. The browser session exists only in memory, and cookies and tokens are never exported.
- **Mode B rules:** it uses only the visible WHM/cPanel pages, processes one account at a time, and stops on a CAPTCHA, an expired login, a permission error or a page it can't read. It never clicks *Generate Backup* twice for the same account: if completion isn't confirmed, the account is marked **Needs check** and can only be downloaded, never regenerated. It never changes passwords, quotas, DNS or settings, and never deletes anything on the server.
- **Archive checks:** gzip integrity, tar readability and a SHA-256 match against the copy that was made. Each archive is inventoried for website files, databases, email and configuration. Unsafe paths, escaping symlinks, hard links, device files and decompression bombs (size, ratio and entry-count limits) are reported. Safe extraction never creates symlinks, strips execute bits, and leaves out mail, mailbox passwords, SSH and SSL keys.
- **Interruptions:** pausing, quitting or crashing loses nothing. Unfinished work is re-queued the next time the app starts.
- **Integrity vs restoration:** reports say plainly that a verified archive has not yet been restored and tested.

## Development

```bash
npm test          # 36 tests: parsing, archive safety, pipeline, and Mode B against a simulated WHM/cPanel
npm run typecheck
```

## Roadmap (stage 2)

Phase 5, the Digital Time Capsule: a searchable gallery, a timeline, technology detection (already captured in the inventory), safe static previews, and Docker recovery environments with networking disabled. Phase 6 will extend the final verification beyond the current report.
