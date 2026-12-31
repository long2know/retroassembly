# Mounted libraries (Node runtime)

This fork indexes an existing collection in place. Emulation still runs in the
browser using upstream Nostalgist/Libretro cores. It does not run desktop
emulators, stream gameplay, download games/firmware, convert sources, or import
native saves.

## Runtime configuration

| Environment variable                                 | Default | Meaning                                                                                                                                                        |
| ---------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY`   | `false` | Enable mounted sources in Node. Workers retain uploaded-library behavior.                                                                                      |
| `RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY`         | `false` | Hide uploaded games and reject new ROM uploads while mounted sources are enabled.                                                                              |
| `RETROASSEMBLY_RUN_TIME_SHARED_ROM_DIRECTORY`        | empty   | Required absolute, existing ROM root when enabled.                                                                                                             |
| `RETROASSEMBLY_RUN_TIME_SHARED_BIOS_DIRECTORY`       | empty   | Optional absolute, existing BIOS root.                                                                                                                         |
| `RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY`    | empty   | Optional absolute `gamelists` root outside app data. If unset, only `esde-gamelists` directly under the configured data directory is checked.                  |
| `RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY`        | empty   | Optional absolute `downloaded_media` root. If unset, only `/app/emulation/storage/downloaded_media` is checked.                                                |
| `RETROASSEMBLY_RUN_TIME_SHARED_ROM_SCAN_INTERVAL`    | `300`   | Initial seconds between completed scans (`0` to `86400`); `0` is manual-only after startup. Persisted app settings take precedence after first initialization. |
| `RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED` | `true`  | Allow provider identification and cover caching. `false` disables automatic and explicit provider requests; manual metadata/art editing still works.           |

Use read-only mounts for explicit sources. Writable data and storage roots retain
their upstream runtime settings and must be disjoint from each explicit source, including
canonical/symlink-resolved paths. Explicit missing, unreadable, overlapping, or
invalid roots fail startup before database migrations/storage creation. Sources
are never created, renamed, chmodded, chowned, or written by the application.
Never configure native saves or mixed emulator storage as a scan root.

The scanner recognizes existing upstream platforms case-insensitively, with
ES-DE aliases including `mastersystem` → `sms`, `megadrive`/`md` → `genesis`,
`famicom` → `nes`, `sfc` → `snes`, `ps1` → `psx`, and
`mame`/`mame2003`/`mame2003-plus`/`fbneo`/`neogeo` → `arcade`.
Arcade folder recognition does **not** validate ROM sets against a core version.
Unknown systems and unrelated sidecars are not imported.

Files are indexed recursively beneath system directories. Original relative
paths, case, punctuation, and Unicode are retained; equal basenames in distinct
directories remain separate games. Symlink entries are skipped, including
directory symlinks. Reads reject traversal, encoded escapes, and symlink escapes
and use opaque source IDs rather than accepting host paths.
Game links carry an opaque `rom_id` query parameter so identical relative names
in different aliased system directories cannot select the wrong game.

### ES-DE gamelists and media

On Linux/Node, keep `/app/data`, `/app/roms` and `/app/bios` unchanged. Add
one read-only `Emulation` bind at `/app/emulation` for media. A gamelist
copy in existing app data needs no additional bind or environment variable.
See the [four-bind Compose example](../deploy/README.md#optional-es-de-sources).
These sources never add games: only the ROM scanner does that. They work for
**every mounted platform**, not uploads or Workers.

When mounted libraries are enabled, Node checks two independent locations at startup:

- `${RETROASSEMBLY_RUN_TIME_DATA_DIRECTORY}/esde-gamelists/<system>/gamelist.xml`
  (normally `/app/data/esde-gamelists/<system>/gamelist.xml` in Docker).
  Only this implicit direct child may be inside writable app data. The
  application treats it as read-only and does not serve the XML.
- `/app/emulation/storage/downloaded_media`. No sibling directories under
  the Emulation bind are searched.

Each explicit source takes precedence over its corresponding default and
must pass full startup validation. A missing, unreadable, linked or otherwise
unsafe default is ignored. Neither default directory is created, and neither
may overlap managed storage. The app-data root itself must still exist.
Restart after adding a previously absent source.

For example, a ROM and matching files might look like this:

```text
/app/roms/amiga600/Flight/Beacon (1989)[cr Group].adz
/app/data/esde-gamelists/amiga600/gamelist.xml
/app/emulation/storage/downloaded_media/amiga600/covers/Flight/Beacon (1989)[cr Group].png
/app/emulation/storage/downloaded_media/amiga600/videos/Flight/Beacon (1989)[cr Group].mp4
/app/emulation/storage/downloaded_media/amiga600/manuals/Flight/Beacon (1989)[cr Group].pdf
```

```xml
<gameList>
  <game>
    <path>./Flight/Beacon (1989)[cr Group].zip</path>
    <name>Beacon</name>
    <desc>Follow the light &amp; land safely.</desc>
    <releasedate>19890101T000000</releasedate>
    <developer>Signal Lab</developer><publisher>Example Studio</publisher>
    <genre>Action</genre><players>1-2</players>
  </game>
</gameList>
```

- Match the original system folder, case, subfolders, punctuation and tags.
  `amiga600` is not `amiga1200`; `nes` is not `famicom`. A relative XML path
  may start with `./`. An exact path wins. If a ROM was converted, a unique
  stem on **both** sides can match a different recognized extension (e.g.
  ZIP ↔ ADZ, HDZ or CHD). No fuzzy title searches or flattening. For
  `Orbit.m3u/Orbit.m3u`, a real or inferred set can also use `./Orbit.m3u`
  with `covers/Orbit.png` or `covers/Orbit.m3u.png`. Grouped disks are skipped.
- One UTF-8 `gamelist.xml` per system, up to 32 MiB, 100,000 games and 16
  levels. Only name, description, release date, developer, publisher, genre
  and player count (maximum for ranges) fill missing fields. The parser
  ignores ES-DE's `alternativeEmulator`, rating, favorites, play history,
  other private activity and XML media paths. It rejects DTDs and custom
  entities. Malformed documents do not partially import.
- Media filenames omit the ROM extension. Images are JPEG, PNG or WebP in
  `covers`, `3dboxes`, `miximages` or `screenshots`, in that cover fallback
  order. `videos` accepts MP4/WebM; `manuals` accepts PDF. Files must match
  their signatures. Browser codec and PDF support still apply. Duplicate or
  ambiguous matches, links, unsafe paths and unreadable sidecars are skipped.
  The server only offers indexed media for a visible game to signed-in users.

Startup, periodic scans and **Settings → ROM / Metadata → Scan ROM folders**
reconcile these local sources, even for unchanged ROMs and with provider
network access disabled. Refresh the page after scanning. **Refresh metadata**
and **Retry missing covers** remain separate provider jobs. Provider fields
and cached artwork take priority. Explicit matches, manual edits and clears,
including removed covers, are respected. Editing one field doesn't copy
the others into manual metadata. ES-DE media is not copied into storage or
managed as an uploaded attachment. Removing a sidecar and rescanning, or
removing a mount and its variable and restarting, removes only that fallback.
An unavailable ES-DE tree during a scan does not mark ROMs unavailable.

<a id="commodore-amiga-experimental"></a>

### Amiga (experimental)

**First scan:** Keep your existing `roms/` and sibling `bios/` mounted read-only
(`/app/roms` and `/app/bios` in Compose). No renaming, unpacking or conversion
is needed. Wait for the startup scan or choose **Settings → ROM / Metadata → Scan ROM folders**.
The top-level system folder determines the library entry, independently of the
emulated model. Folder matching is case-insensitive and scanning is recursive.

| System folder                                                          | Library entry  | Default hardware            |
| ---------------------------------------------------------------------- | -------------- | --------------------------- |
| `amiga/`, `amiga500/`, `amigawhdload/`, `Commodore Amiga/`, `whdload/` | Amiga          | Automatic by media and tags |
| `amiga600/`                                                            | Amiga 600      | A600 (ECS)                  |
| `amiga1200/`                                                           | Amiga 1200     | A1200 (AGA)                 |
| `amigacd32/`                                                           | Amiga CD32     | CD32 for optical images     |
| `cdtv/`                                                                | Commodore CDTV | CDTV for optical images     |

`amiga/Amiga Hardfiles/` and `amiga1200/Amiga Hardfiles/` stay on separate
shelves even for identical filenames. ES-DE lookups use the original folder.
Existing games are reclassified in place, retaining IDs, saved states,
manual edits, favorites, history and collections. Old Amiga links with a
matching `rom_id` redirect to the new shelf. If Amiga was enabled before the
split, populated profiles remain visible until you make a new selection under
**Settings → Library → Enabled Platforms**. Empty systems can be enabled there too.

Use your own games and firmware. Nostalgist runs PUAE in the browser using
pinned, integrity-checked CDN assets. Indexing does not guarantee a game boots.
Uploads (including Workers) still accept only `.adf`, `.zip` and `.lha`;
the additional standalone extensions and playlists below are for Node mounts.

#### Single games and archives

- **Floppies:** Keep loose disks or one disk per ZIP. A TOSEC-tagged file such
  as `amiga600/Polar Signal (1992)(Demo Studio)[cr Group].zip` displays as
  **Polar Signal** without renaming it. Use a complete raw or UAE extended
  `.adf`, gzip-compressed ADF (`.adz`) or complete, unencrypted 80-cylinder
  `.dms` (stored mode tested). The limit is 11 MiB per disk, including after
  decompression. `.ipf` is indexed but cannot play: this core lacks CAPSIMG.
- **WHDLoad:** A `.lha` or a ZIP containing a `.slave` is treated as an
  installation, not a floppy. It needs one **installed** game with one `.slave`
  and its required data, not just an installer.
- **Hardfiles:** `.hdf` and gzip-compressed `.hdz` need one OFS/FFS volume
  (direct or in a single RDB partition), 512-byte blocks and at most 128 MiB
  before and after decompression. The browser copies files to a temporary
  `DH0:` to boot `S/Startup-Sequence`. Without that file it looks for one
  installed WHDLoad game. Amiga Test Kit booted via `DH0:` from a zipped OFS
  HDF and an HDZ. This is not raw hard-disk emulation or RTG support.
- **CD32 and CDTV:** Use a single ISO 9660 `.iso` or compatible CD `.chd` (v5),
  up to 768 MiB, under `amigacd32/` or `cdtv/`. The firmware pairs below
  are not interchangeable. There is no AROS fallback for either optical system.
  Image checks and missing-firmware handling were tested, not a boot with real
  firmware. No CUE/BIN track assembly or optical playlists.

The browser unpacks unencrypted ZIP/LHA archives in memory (128 MiB each for
the archive and total expanded contents, up to 4,096 entries). A ZIP without
a `.slave` must contain exactly one supported image. For ADZ or HDZ, prefer
gzipping the actual ADF or HDF image. A standalone `.adz` or `.hdz` can also
be a gzipped ZIP containing one matching `.adf` or `.hdf`, respectively.
The browser does not unpack archives recursively.

**No padding needed:** Compressed ADZ/HDZ and CHD file lengths never require
alignment. Raw ADFs allow up to 511 trailing bytes after a complete image.
Extended ADFs use their track table. The HDF reader ignores a partial final
sector. The server leaves the original files untouched and sends their bytes
unchanged.

**If converting:** Update each affected M3U line to the exact `.adz` path and
case. Keep ZIP backups outside scanned roots. For CD32, use `chdman createcd`
to make a standalone CHD v5, not a renamed ZIP or hard-disk CHD. The pinned
reader supports `chdman` 0.289's default CD codecs (`cdlz`, `cdzl`, `cdfl`).
A generated disc passed preflight; CD32 boot remains unverified.

#### ES-DE floppy sets (Node mounts only)

An existing `amiga1200/Orbit.m3u/Orbit.m3u` is a playlist **file** inside a
same-named **folder**. Its lines set the play order. For example:

```text
./Orbit (1992)(Demo Studio)(Disk 1 of 2)[cr Group].zip
Parts/Orbit (1992)(Demo Studio)(Disk 2 of 2).adz
```

- **With a playlist:** UTF-8 `.m3u` files up to 64 KiB can mix **2–20 distinct
  floppies** (ADF, ADZ, DMS or one floppy per ZIP). Match case exactly and use
  relative paths in the same folder or below it. One leading `./`, blank lines,
  `#` comments and an initial BOM are allowed. No URLs, `..`, backslashes,
  percent escapes, symlinks or nested playlists.
- **Without a playlist:** Only a `.m3u` folder can produce a virtual playlist.
  Its disks must form one complete numbered set, e.g. `Relay (Disk 1 of 2).zip`
  and `Relay (Disk 2 of 2).zip`. `Disc` also works. Titles and other tags must
  match, with the same total (2–20) and each number present once. Subfolders,
  links, other recognized media or any real playlist, even an invalid one,
  prevent inference. Nothing is written to the folder.

A valid same-named or inferred playlist replaces just its members in browsing,
search and counts. Loose playlists leave individual cards visible. Disk IDs,
metadata, favorites, collections, history and saves remain separate. Start the
playlist to load all disks before boot. When prompted, **Pause → Change disc**
to select a disk for `DF0:`, then **Resume**. Playlist disks are write-protected.

#### Model, controls and Kickstart

In **Settings → Emulating → Emulation for**, select the system. Each user can
set or reset the computer model, Kickstart ROM, RetroPad mode and automatic
fast-forward independently. The original **Amiga** entry retains legacy PUAE
choices. The new profiles use the same BIOS directory.

- **Amiga:** On `auto`, AGA/A1200 or A600 tags select that model. Otherwise
  floppies use A500; hardfiles and WHDLoad use A1200.
- **Amiga 600** and **Amiga 1200:** `auto` uses the matching computer model
  unless an explicit Kickstart selects another model.
- **Amiga CD32:** Optical images require `kick40060.CD32` and `kick40060.CD32.ext`.
  Existing non-optical games here still use A1200 on auto.
- **Commodore CDTV:** Optical images require `kick34005.A500` and `kick34005.CDTV`.
  The optical profiles select their model and firmware automatically.

For Amiga computers, `auto` uses a compatible, checksum-verified Kickstart or
falls back to built-in AROS. Choose `aros` to force AROS. A specific Kickstart
guides automatic model selection and blocks launch if missing or incompatible.
A WHDLoad slave can still require its own Kickstart.

Leave **RetroPad** on `mouse` for mouse and keyboard or choose `joystick` for
player-one mappings. Configure bindings in **Settings → Inputs**. **Pause**
opens the overlay (`Esc` or `L1 + R1` by default); **Restart** resets the Amiga.
Amiga Test Kit responded to `F4` on the A500, A600 and A1200 models.

Put the matching ROM in the read-only BIOS tree under either name below.
Mounted names are case-insensitive; BIOS uploads use the exact PUAE name.
Rescan and reload after changing mounted files. Check scan warnings for MD5
mismatches. Encrypted ROMs and `rom.key` are not supported.

| PUAE name            | Mounted Amiga Forever alias | Required MD5                       |
| -------------------- | --------------------------- | ---------------------------------- |
| `kick33180.A500`     | `amiga-os-120.rom`          | `85ad74194e87c08904327de1a9443b7a` |
| `kick34005.A500`     | `amiga-os-130.rom`          | `82a21c1890cae844b3df741f2762d48d` |
| `kick37175.A500`     | `amiga-os-204.rom`          | `dc10d7bdd1b6f450773dfb558477c230` |
| `kick37350.A600`     | `amiga-os-205-a600.rom`     | `465646c9b6729f77eea5314d1f057951` |
| `kick40063.A600`     | `amiga-os-310-a600.rom`     | `e40a5dfb3d017ba8779faba30cbd1c8e` |
| `kick39106.A1200`    | `amiga-os-300-a1200.rom`    | `b7cc148386aa631136f510cd29e42fc3` |
| `kick40068.A1200`    | `amiga-os-310-a1200.rom`    | `646773759326fbac3b2311fd8c8793ee` |
| `kick40068.A4000`    | `amiga-os-310-a4000.rom`    | `9bdedde6a4f33555b4a270c8ca53297d` |
| `kick34005.CDTV`     | `amiga-os-130-cdtv-ext.rom` | `89da1838a24460e4b93f4f0c5d92d48d` |
| `kick40060.CD32`     | `amiga-os-310-cd32.rom`     | `5f8924d013dd57a89cf349f4cdedc6b1` |
| `kick40060.CD32.ext` | `amiga-os-310-cd32-ext.rom` | `bb72565701b1b6faece07d68ea5da639` |

**WHDLoad versions:** With built-in AROS, check the version the `.slave` requires:

- **v18 or earlier:** The browser keeps the pinned WHDLoad 18.9 even if an
  override is mounted. The SDK `Speed` diagnostic ran with this helper.
- **v19:** Supply WHDLoad **19.x**. With a user-mounted 19.2 executable, the
  SDK `ReadJoyPort` diagnostic ran from both ZIP and LH6-compressed LHA archives.
- **v20 or later:** This build blocks WHDLoad 20+ on AROS. Versions 20.0 and
  21.0 hit a UCL error; the pinned core predates the fix
  ([aros-development-team/AROS#1174](https://github.com/aros-development-team/AROS/issues/1174)).
  A compatible user-supplied Kickstart and WHDLoad executable are required.
  That combination has not been verified here.

For an override, put your own Amiga executable named `WHDLoad` (no extension,
up to 2 MiB) in the mounted BIOS tree, then rescan and reload. When booting
with Kickstart instead of AROS, the mounted executable takes precedence.

**Saving:** Disk writes, including changes to `DH0:` and WHDLoad files in
`WHDSaves:`, disappear on exit. **Save State** and **Save & Exit** store private
emulator snapshots, not copies of those writes. **Continue** restores the
selected disk on the same playlist revision, tested through disk 20 on a
synthetic set. Changing a member or the playlist can invalidate old snapshots.
Rewind and run-ahead are disabled.

#### Matching titles and covers

After upgrading, choose **Settings → ROM / Metadata → Refresh metadata** to
match already indexed games without renaming or rescanning them. With automatic
downloads enabled, the next metadata job also revisits earlier Amiga and CD32
misses once. A genuine catalog miss does not repeat on every scan. If the game
already has a title, **Retry missing covers** retries artwork alone.

The server downloads and indexes the pinned Libretro catalog for each system
in use. `amigacd32/` uses **Commodore - CD32**, `cdtv/` uses **Commodore - CDTV**,
and computer profiles share **Commodore - Amiga**. Matching runs locally, not through msleuth. Standalone
ADFs prefer an exact disk MD5. Otherwise the server compares the filename
without its extension to catalog titles, ROM names and descriptions. It
recognizes common TOSEC tags, regions and WHDLoad version suffixes. Archives,
ADZ/DMS, hardfiles, optical images and playlists are not hashed. An unrecognized
playlist name can match if every listed disk identifies the same title.

The server never selects a search result just because it looks similar.
Several editions can share a title and cover without establishing a particular
release. A conflicting filename year does not override the catalog or assign
a different edition. Unknown or ambiguous games keep their filenames. On the
game page use **Find match** → **Use full match** to choose a release, or
**Use cover only** to keep your details. Manual edits and uploaded or removed
covers are preserved.

## Data, scans, and privacy

Mounted ROM rows have a nullable owner and an explicit `mountedSource` record;
there is no fabricated authentication account. All authenticated users can see
available mounted games, including users in upstream shared-library mode.
Favorites, launch history, and savestates remain per-user, including generic
file delivery for state/thumbnail bytes. New users automatically see indexed
platforms; explicitly saved platform filters are respected.

On a console page, use **Filter games** to match a title or filename across
that console. Filtering keeps sorting and favorites in the cover grid. Press
Escape while the filter is focused, or use its clear button, to clear it.

Shared titles/descriptions, manual matching, and uploaded artwork are app-wide
metadata edits. Mounted ROMs cannot be deleted or hidden from the library, even
by an administrator. ROM deletion and bulk selection apply only to uploads
you can edit. **Delete from history** removes only your own launch records.

Games hidden by older versions stay hidden across rescans. The app
administrator (the oldest active account) can open **Settings → Library →
Hidden mounted games** and select **Restore for everyone**. This makes the same
game visible again, retaining its metadata, artwork, and private favorites and
savestates. It does not recover deleted launch history or uploaded ROMs.
Availability in the hidden list reflects the saved index. If a ROM is missing
or has changed, make it available again and run **Scan ROM folders** under
**ROM / Metadata** before retrying the restore.

Scans are idempotent and coalesce concurrent requests. Only a complete,
successful enumeration reconciles missing files. An inaccessible/replaced root
or an incomplete traversal preserves previous rows and records an error.
Verified removals mark sources unavailable without deleting metadata or states.
Same-path replacement changes the revision, clears automatic identification/art,
and queues fresh enrichment. Explicit manual metadata survives rescans and
replacement. Existing savestates are not converted or guaranteed compatible with
replacement ROM bytes. Reads detect unscanned replacements and return `409`
until a rescan; unavailable/unsafe sources return `503`.

### Sync in-game cartridge saves

For a supported NES or Famicom game, save using the game's own save menu.
Pause the game and select **Sync in-game save**. Wait for the confirmation
before exiting. The next **Start** on the same account loads the latest
compatible copy, including on another browser. **Save State**, **Continue**
and **Save & Exit** still operate on snapshots; they do not sync a cartridge
save. Closing the tab does not sync it either.

This initial release supports standalone `.nes` files with a standard iNES
MMC1 battery header and 8 KiB of SRAM, using FCEUmm. It works with both uploads
and mounted files. It needs a secure browser context (HTTPS or localhost).
Other mappers and cores, archives, disks, playlists and demos do not
participate. For these compatible cartridges, RetroAssembly preserves the
cartridge RAM when loading a snapshot and disables rewind and run-ahead so
they cannot roll back the RAM.

The copy lives in RetroAssembly's database, not beside the ROM. It is private
to the signed-in account and tied to the game, core and exact ROM contents
(plus the mounted revision where applicable). A new ROM revision does not
load the old copy. If another session syncs first, the older session cannot
overwrite it. Exit and choose **Start** to load the newer copy. If sync
storage is unavailable on launch, gameplay can continue, but syncing is
disabled for that session until you exit and start again. If you switch
accounts in the browser, a game already running cannot sync to the new account.

Authenticated API endpoints (prefix these paths with `BASE_URL` on subpath deployments):

- `GET /api/v1/roms` and `GET /api/v1/roms/:id`: visible games/details.
- `GET /api/v1/roms/:id/content`: original ROM bytes, or generated M3U text
  for an inferred Amiga set.
- `GET /api/v1/roms/:id/discs/:disc?revision=…`: a visible, indexed playlist
  member by one-based number, including original ZIP bytes. The server checks
  the playlist and disk revisions, not a client-supplied path. Rescan and
  reload if either changes.
- `DELETE /api/v1/roms/:id` and `DELETE /api/v1/roms?ids=…`: delete editable
  uploads only. A visible mounted ROM returns `403`, and the entire batch is
  rejected before any ROM or launch record is deleted.
- `GET /api/v1/files/:encodedFileId`: authorized ROM, BIOS, art, ES-DE media or
  private state bytes; encode the complete opaque file ID as one URL component.
  `mountedSource.esde.media` entries have `kind` and `fileId`; the latter is
  bound to the ROM and media revisions. GET/HEAD support single byte ranges
  for local ES-DE files; changed files require a rescan. No public storage
  redirect, XML URL or user-supplied filesystem path is used for these files.
- `GET /api/v1/mounted-library`: scan status, errors, BIOS warnings, persisted
  `settings: { automaticMetadata, scanIntervalSeconds }`, `networkAllowed`,
  effective `automaticMetadataEnabled`, `platforms: [{ platform, indexed,
  unsupported }]`, and metadata job progress (`running`, `operation`,
  `processed`, `total`, `errors`, timestamps, optional error). Counts come only
  from available, non-hidden games across all platforms, counting grouped Amiga
  sets once. Saved platform choices do not filter them. Unsupported counts do
  not predict playability. This endpoint never walks or hashes source files.
- `PATCH /api/v1/mounted-library`: JSON `{ "automaticMetadata": false,
  "scanIntervalSeconds": 0 }` (either field may be omitted). Settings are
  application-wide and persist in SQLite across restarts. Scan intervals are
  integer seconds from `0` to `86400`; `0` disables periodic scans, not the
  startup reconciliation. Environment values seed new settings, not upgrades.
- `POST /api/v1/mounted-library`: reconcile source folders, preserving previous
  rows on partial or failed scans. This retains the existing no-body contract.
- `GET /api/v1/mounted-library/hidden`: administrator-only list of hidden
  mounted games, including entries marked unavailable in the index. It returns
  IDs, display names, filenames relative to their system folders, platforms,
  and indexed availability without exposing mount paths or reading ROMs.
- `POST /api/v1/mounted-library/hidden/:id/restore`: administrator-only restore
  of a hidden game whose source still matches the saved index. This checks
  the source and any playlist members without writing files or reading ROM
  bytes. Returns `404` for non-hidden/non-mounted or unknown IDs, `409` for
  unavailable or changed index entries or an unscanned replacement, and `503`
  if the source cannot be opened safely. Failed checks do not change the row.
- `POST /api/v1/mounted-library/metadata`: JSON `{ "platform": "nes",
  "retryArtwork": false }` (both optional). Explicitly re-identify browsable
  non-manual games, including earlier misses and filename-only matches, using
  cached hashes for unchanged revisions. `retryArtwork` intentionally retries
  earlier artwork misses/errors; otherwise those negative results remain cached
  after the one-time Amiga catalog upgrade.
- `POST /api/v1/mounted-library/artwork`: JSON `{ "platform": "nes" }` (optional
  scope) retries artwork without a full scan, hashing or requesting ROM
  identification again. Existing cached/custom art and manual rows remain
  untouched. Metadata/artwork jobs coalesce while one runs and return status
  immediately; poll GET for progress. Client-supplied filesystem paths and
  provider URLs are not accepted.
- `POST /api/v1/roms/:id/identify`: retry/match with JSON `{ "name": "Game name" }`,
  or a `launchboxId`/`libretroId`. This remains the legacy single-result msleuth
  endpoint; provider failures are persisted and retryable. CD32 and CDTV return
  `422`. Use the catalog match endpoint for the Amiga family.
- `GET /api/v1/roms/:id/match?query=...`: search the game's platform catalog for
  up to 12 candidates. An empty list is a successful search with no matches;
  an unavailable provider is `502`. PC Engine CD and SuperGrafx folder aliases
  return `422` rather than searching the PC Engine cartridge catalog. Search
  does not edit a game.
- `POST /api/v1/roms/:id/match`: apply `{ "candidateId": "...", "snapshot": "...",
  "intent": "cover" }` from a search on this game. Omit `intent` or use `"match"`
  to apply the full match. The server resolves the ID in the game's platform
  catalog. An invalid candidate or stale game/source is `409`; search again
  after reloading or rescanning as appropriate. The response reports
  `artwork: "ready"`, `"missing"`, `"error"` or `"manual"`. A cover-only request
  changes nothing unless the cover is ready.
- `POST /api/v1/roms/:id/retry-artwork`: retry only this game's cover, using its
  chosen cover if set, or its current match or title, without re-identifying
  it. Returns the same cover outcomes, or `"no-title"` when a match or title
  is needed first. Both repair actions use the existing mounted edit
  authority; they do not require admin.
- Existing ROM `PATCH`, artwork, favorites, history, and state APIs also work
  with mounted rows under the same authorization checks.

Open a mounted game's details and choose **Find match** to search by title (or
MAME set name). Review the candidates and choose the intended release. Titles
include regions and revisions where available; an available year is shown
without inventing a release date. Choose **Use cover only** to try a candidate's
cover without changing the game's title, description, videos, or other details.
No cover or a provider error leaves the existing cover untouched. A successful
choice is remembered by **Retry cover art**.

Choose **Use full match** to set the title and update scraped details. An
already confirmed catalog match or the exact Libretro release on the same
platform preserves existing details and provider media. A different or
unverified release discards the old scraped details and videos while
preserving manually edited fields. Freeform changes protect only the
fields that actually changed (release dates are compared by UTC calendar day);
a no-op does not change automatic enrichment. Older manual records without
field tracking retain their existing fields. The media editor can upload
custom cover art. An uploaded or removed cover is never replaced by either action.
Both actions are available with automatic metadata off, but respect the server
network ceiling (`403`). Source bytes are immutable.

## BIOS and browser format boundaries

BIOS discovery recursively matches **only** declared platform filenames and
the Amiga aliases above, case-insensitively. Matching files are supplied through
normal browser preferences under their exact core virtual names. Known
MD5 requirements are verified before automatic selection; mismatches are logged
and listed in scan warnings. Files without a published checksum are
name-matched, not validated as working firmware. Discovery skips empty files and
files over 32 MiB. Synthetic fixtures prove byte routing only, never firmware
validity. Uploaded BIOS remains a fallback when a mounted match is unavailable
or the feature is disabled.

Node mounts additionally recognize compatible PlayStation PBP and the
[Amiga formats above](#commodore-amiga-experimental). Mounted `.m3u` playlists
accept 2–8 CHDs for PlayStation or 2–20 floppies for Amiga. ISO is limited
to standalone CD32 images. CUE/BIN sets and M3U8 are not playable.
The scanner shows why a recognized format or playlist is unsupported; it
never converts source files.
After an upgrade, run **Scan ROM folders** to refresh compatibility for
unchanged entries, including previously unsupported Virtual Boy `.bin` cartridges
in `vb` or `virtualboy` folders.
Archive/core/ROM-set compatibility is still the upstream browser runtime’s
responsibility; indexing a supported extension is not a compatibility guarantee.

### Standalone PlayStation PBP

The pinned PCSX ReARMed browser core can play compatible, unencrypted single-disc
`.pbp` images in mounted `psx` or `ps1` folders, including `.PBP`. Both an explicit
final block end and the standard zero-padded index terminator (as written by
PSXPackager) are accepted. For a zero terminator, the browser supplies the validated
end offset to the emulator in memory; the mounted file and authenticated file
responses remain byte-for-byte unchanged.

Packages with stored (uncompressed) blocks, encrypted packages, PSP games/updates,
multi-disc PBP and PBP entries in M3U are not supported. Scanning checks the
container, disc table and block index and samples compressed blocks. It accepts
both a disc-relative lead-out (as written by PSXPackager) and a lead-out that
includes the 150-frame lead-in (as written by pop-fe when it generates the disc
table). These checks do not verify every block or guarantee that a game boots.

After upgrading, run **Scan ROM folders** to enable compatible PBP files already
in the index, including those previously blocked because of these index or
lead-out differences.
Rescanning preserves existing IDs and metadata. Identification uses the name,
not the container hash. Compatible PBP uses the same app save states as other
standalone games. PlayStation uploads still accept only CHD; PBP support is not
available on Workers.

### PlayStation disc playlists

Put a UTF-8 `.m3u` file (up to 64 KiB) under a mounted `psx` or `ps1` folder.
List **two to eight distinct CHDs**, one per line in play order, using the
exact names and case on disk. Relative paths may go into subfolders beside the
playlist: for example, `Disc 1.chd` and `Discs/Disc 2.chd`. Blank lines, `#`
comments and an initial UTF-8 BOM are allowed. Absolute paths, URLs,
backslashes, `.`/`..` segments, percent escapes, symlinks, duplicate discs and
nested playlists are not allowed. Fix any reported line and rescan; one bad
entry prevents the playlist from launching but does not hide standalone CHDs.

The playlist boots disc 1 with PCSX ReARMed. When the game asks for another
disc, open the in-game overlay and choose it under **Change disc**. Later
discs are downloaded on demand. If you skip an unloaded disc, the core needs
that image too; it is downloaded when you make the jump, not at launch. If a
download fails before the tray opens, the current disc stays active and you can
retry. If a file changes or disappears, rescan and reload the game. Existing
individual CHD entries, favorites and saves are unchanged.

Manual and automatic playlist saves remember the disc and the indexed playlist
revision. **Continue** or loading an in-game save selects the right disc first.
Changing the playlist or replacing a disc can make old playlist saves
incompatible; those saves are kept, but cannot load on the new revision.
Standalone CHD saves, external states and native saves are not imported into
playlists. Rewind and its controls are disabled for playlists so rewind cannot
load a snapshot from another disc. Playlist playback is for Node mounts only,
not uploads or Workers.

On platforms with more than one emulator, use **Emulator for this game** on a
game’s details page to choose one just for your account. Choose **Platform
default** to follow your platform-wide setting again. Manual saves remain tied
to the emulator that made them and are available when you switch back.
Auto-save retention still applies per ROM, across all emulators.

Before serving this version, self-hosted Workers deployments must apply any
pending D1 migrations, including `0011_mounted_playlist_states.sql`,
`0012_private_game_collections.sql`, and `0013_in_game_saves.sql`, to their library
database. Existing saves are unchanged. Node applies migrations automatically
at startup.

## Private game collections

Open **Collections** in library navigation to create a private list, then use
**Collections** on a game's details page to add or remove it. Lists can contain
mounted, uploaded, or shared-library games across platforms, even if their
platforms are disabled in your browse settings. A hidden or unavailable game
is not shown or counted until it becomes visible again. Removing a game from
a collection or deleting the collection does not change the ROM or its files.

## Metadata and covers

On supported platforms, the installed msleuth SDK tries platform-scoped
Libretro MD5 matching followed by ROM-name, No-Intro/GoodTools-aware filename,
and LaunchBox alternate-name matching. Normal cartridge files are hashed in
bounded chunks. For ZIPs other than arcade sets and Amiga archives, a
random-access reader hashes only one safe, system-eligible payload, never compressed
archive bytes or an arbitrary first entry. The payload's basename is the first
filename fallback after content MD5; the archive basename is tried only when
that lookup finds no match. No mounted directory path is sent to the provider.
Directories, documentation and macOS
resource forks are excluded. Atari cartridge and Mega Drive `.bin` payloads are
accepted according to their existing upstream cores. Arcade ZIPs remain complete
sets: no member is chosen as the game's content identity. Set/core compatibility
is not established by identification.

Server identification permits at most 100 MiB of source/payload data, 256 archive entries,
100 MiB total declared expansion, a 1000:1 expansion ratio and 4 MiB random-read
ranges. Actual streamed output is bounded and CRC-checked. Ambiguous multi-ROM,
unsafe-path, duplicate-path, encrypted or oversized ZIPs persist a precise error
without automatic provider guessing; an explicit manual name/ID match remains
possible. Oversized files, unsupported formats and disc containers (including
CHD) are filename-only: container hashes are not disc-track catalog hashes.
No universal header stripping, byte swapping, hack/overdump repair, disc
extraction, source conversion, core additions or credentials are introduced.
Exact identity depends on a provider catalog containing the same payload bytes.

`mountedSource.identification` persists algorithm version, source revision,
input name, selected payload name, MD5, size, hash timestamp and match confidence
in the app database. A content-confidence result requires the returned Libretro
MD5 to equal the submitted digest; otherwise matching is explicitly filename
confidence. Precise Libretro identity is retained even when a canonical base-game
name supplies artwork. Provider outcomes (`matched`, `no-match`, `error`) and
metadata/artwork timestamps persist separately. Cached negative outcomes and
unchanged hashes survive restart and explicit metadata refresh. Browsing,
settings counts and artwork-only retries do not rescan the library or rehash
disks. Inferred playlists are rechecked against their folders on use. A successful
source rescan invalidates hashes only for changed fingerprints, including when
manual metadata itself is retained. Manual metadata, custom art, hidden flags,
ROM IDs, favorites, history and state associations are not replaced by bulk jobs.

Automatic enrichment runs separately from startup scanning and request handling,
sequentially with a pause between batches of 50. Metadata failures back off at
least five minutes before periodic automatic retries. Turning automatic lookup
off persists and prevents new automatic provider/cover work while preserving all
cached/manual data. Explicit metadata/artwork actions still work when automatic
lookup is off, unless the server environment network policy is disabled; that
hard ceiling returns `403` for explicit provider actions. The browser starts
cached-only until it has status authorizing automatic requests; the authenticated
status endpoint supplies that state when the page loader has no snapshot.

Explicit search and mounted Amiga identification read the [Libretro database](https://github.com/libretro/libretro-database/tree/90601bff67dba7057381292f17e08ed2cecbd6dc)
(CC BY-SA 4.0, Libretro database contributors) at a pinned revision using the
MIT-licensed `libretrodb` parser. Only the platform's RDB is downloaded, with a
small in-memory cache. The limit is 10 MiB, except for Amiga (11 MiB for the
pinned 11,023,578-byte catalog). A match does not guarantee artwork: the pinned
Amiga catalog has 48,380 records, while the pinned mirror has 3,349 covers.
Arcade search uses MAME names and
set names; a match is not a guarantee of emulator or ROM-set compatibility.
Famicom/NES, Super Famicom/SNES, and Mega Drive/Genesis each share a cartridge
catalog across regions; Famicom Disk System is separate. Game & Watch uses the
Libretro handheld electronic game `.mgw` catalog. The recognized
`pcenginecd`/`supergrafx` folder aliases are not part of the PC Engine cartridge
picker scope.
None of the catalog data is bundled. The search text, mounted paths and ROM
bytes are not sent to the catalog host.

Artwork uses the canonical Libretro name, with a canonical LaunchBox title
or arcade set name as applicable. For each name, an origin `404` tries a pinned
jsDelivr mirror for the same system. Mounted Amiga games try up to three
catalog-derived names. Computer covers often use a base title without tags
such as `(Disk 1)[a]`; CD32 covers often use the complete TOSEC name,
including bracketed tags, or a regional title such as `Superfrog (Europe)`.
Only catalog names, not private filenames, paths or hashes, are used for
these artwork requests. **Retry cover art** remembers the selected aliases.
Only all-`404` results are marked `missing`.
HTTP errors, timeouts, redirects and unsafe media are marked `error`; a saved
match remains saved. A changed full match drops the old automatic cover if no
replacement is available. An unsuccessful cover-only choice or a failed refresh
for the same target keeps any existing cached cover. App-stored covers take
priority. A previously identified mounted game may fall back to Libretro box
art, title screens, or gameplay screenshots for its existing provider identity
only while both the server network policy and automatic metadata are enabled.
A custom or removed cover,
an edited title no longer matching that identity, and an explicit catalog
cover or full match do not use the old browser cover fallbacks.
Cached covers persist below `storage/metadata/`; manually supplied art below
`storage/attachments/`. Source folders receive no index, image or digest sidecars.

Provider cover URLs use only the Libretro thumbnail origin and pinned mirrors, never an
arbitrary host or file URL. Server-side cover caching rejects redirects,
invalid image signatures or content types, and images larger than 10 MiB.
No media or index sidecars are created beside ROMs/BIOS.

### Focused production browser check

```sh
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm exec playwright test -c tests/e2e/mounted-metadata-repair.config.ts --tsconfig=tests/e2e/tsconfig.playwright.json
```

The spec starts a local production Node bundle on an ephemeral loopback port
and uses synthetic mounted files and mocked provider responses at `/` and a
nested base path. It verifies that repairing a cover leaves the Atari 7800
fixture's synopsis, video and mounted ROM intact. It does not need Docker,
real ROMs, or a running deployment.
