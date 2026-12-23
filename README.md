# All-In-One Steam Showcase Uploader

A Tampermonkey userscript for batch-uploading images and GIFs to Steam as
Artwork, Screenshot, Workshop items, or Guide images - directly through the
Steam Chat client channel (CM), with no manual form filling.

## Features

- Batch upload with drag & drop (Artwork / Screenshot / Workshop / Guide)
- Auto-converts WebP, HEIC, AVIF, BMP to Steam-supported formats
- APNG and GIF support (including tail patching for Steam compatibility)
- Title / Description / Visibility / Guide icon controls
- "Hide title" (blank title trick) for all showcase types
- Progress bar, pause / resume, per-file status and "Open" link after publish
- Remembers panel position, collapse state, mode, visibility, guide icon

## Installation

1. Install the [Tampermonkey](https://www.tampermonkey.net/) extension for
   your browser (Chrome, Firefox, Edge, Opera, Safari).
2. Open the userscript file:
   [all-in-one-steam-showcase-uploader.user.js](https://raw.githubusercontent.com/adrnya/all-in-one-steam-showcase-uploader/main/all-in-one-steam-showcase-uploader.user.js)
3. Tampermonkey will detect it and show an install page - click **Install**.
   (Alternatively: open the Tampermonkey dashboard -> **Create a new script** ->
   paste the contents of the `.user.js` file -> **Save**.)
4. Make sure the script is enabled in Tampermonkey.

## Usage

1. Go to [steamcommunity.com/chat](https://steamcommunity.com/chat/) and sign in.
2. The upload panel appears in the top-right corner. Drag the panel by its
   header to move it, double-click the header to reset its position.
3. Pick a target mode (Artwork / Screenshot / Workshop / Guide).
4. Drag images into the drop zone or click it to choose files.
5. Set Title / Title mode / Description / Visibility (and Guide icon for Guides).
6. Click **Start Upload**. Progress and status are shown per file.
7. After upload, use **Open** next to a file or **Open Showcase Manager**
   to place the item on your profile showcase.

## Notes

- Max file size: **5 MB** per file.
- Supported input formats: GIF, PNG, APNG, JPG, WebP, HEIC, AVIF, BMP.
  WebP/HEIC/AVIF/BMP are converted automatically; animated WebP and animated
  AVIF are not supported - use GIF.
- Requires you to be logged into Steam Chat (the script uses the Chat CM socket).
- Works only on `steamcommunity.com/chat/*`.

## Author

Made by [Precision Artwork](https://www.deviantart.com/precisionartwork)
([Steam](https://steamcommunity.com/profiles/76561198022870534) ·
[Ko-Fi](https://ko-fi.com/precision_artwork)).
