# Qalam

A screenwriting app for iPad and Mac that works with no internet. Write in
Fountain (plain text), see real screenplay pages as you type, export
industry-standard PDFs and Final Draft files. English, Arabic and Urdu.

It's a Progressive Web App: a website that installs like an app. No App Store.

## What's in this folder

| File | What it does |
| --- | --- |
| `index.html` | The app's page |
| `styles.css` | Look and feel (light and dark) |
| `app.js` | The interface: script list, editor, pages, export, versions, sync |
| `screenplay.js` | Fountain parser, page layout and pagination rules |
| `pdf.js` | Builds the PDF on the device |
| `fdx.js` | Final Draft (.fdx) export and import |
| `db.js` | Storage on the device (IndexedDB), backups |
| `sync.js` | Optional sync through a private GitHub repository |
| `sw.js` | Service worker: makes the app open offline |
| `manifest.json` | App name and icons for the Home Screen / Dock |
| `fonts/` | Courier Prime and Noto Naskh Arabic (both SIL Open Font License) |
| `vendor/` | jsPDF 4.2.1 (MIT License) |
| `icons/` | App icons |

## Put it online (free)

The app has to be served over https once so devices can install it. After that
it runs offline. Your scripts are never uploaded; they stay on each device
(and in your private sync repo, if you turn sync on).

**GitHub Pages (recommended, permanent):**
1. Create a repository on github.com, for example `qalam` (public, which free Pages requires; it holds only the app's code).
2. Upload everything in this folder to it.
3. Repository › Settings › Pages › Source: *Deploy from a branch* › `main` / root › Save.
4. After a minute the app is at `https://YOUR-NAME.github.io/qalam/`.

**Netlify (drag and drop):** sign in at app.netlify.com, open *Add new site › Deploy manually*, and drag this folder onto the page.

**Vercel:** `npx vercel deploy --prod` from this folder.

## Install it

**iPad:** open the address in **Safari** › Share button › **Add to Home Screen** › Add.
**Mac:** open it in **Safari** › File › **Add to Dock**. (In Chrome: the install icon in the address bar.)

Then open the installed app once while online. You'll see “Qalam is ready to use offline.”

### Before the trip
1. Open Qalam from the Home Screen icon while online.
2. Turn on Airplane Mode, force-quit Qalam (swipe it away), and open it again from the icon. It should open with your scripts.
3. Export a backup (Share icon › Back up all scripts › Save to Files) so a copy lives in iCloud Drive.

### Things to know about iPad
- Always write in the **Home Screen app**. Safari tabs keep their own separate storage.
- Deleting the Home Screen icon deletes that app's scripts. Back up or sync first.

## Moving scripts between Mac and iPad

**Sync (set up once):** Settings › Sync › Set Up Sync. You need a private GitHub
repository (e.g. `qalam-scripts`) and a fine-grained access token with
*Contents: Read and write* on only that repository. Paste the same two things on
both devices. After that Qalam syncs on launch, when you come back online, and a
couple of minutes after you edit. Nothing is ever deleted by sync; if both
devices changed the same script, the newer one wins and the other is saved in
Versions.

**Without sync:** Share icon › *Back up all scripts* (or a single Fountain/FDX
file) › AirDrop or Save to Files. On the other device: Settings › *Import a
File*. Importing never deletes anything.

## Updating the app later

Edit the files, then change `VERSION` in `sw.js` (for example `qalam-v1.0.1`)
and upload again. Open devices show “A new version of Qalam is ready” with an
Update button.

## Screenplay format

US Letter, Courier 12pt, 1.5" left margin, 1" top/bottom/right, 54 lines per
page. Character 3.7", parenthetical 3.1", dialogue 2.5" (35 characters).
Automatic (MORE)/(CONT'D) across page breaks, (CONT'D) when a character keeps
talking after action, scene headings never stranded at the bottom of a page, a
character name always kept with at least two lines of dialogue, page numbers
from page 2.
