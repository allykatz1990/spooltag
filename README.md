# SpoolTag

Tag your filament spools with NFC stickers from an Android phone so an **Anycubic ACE Pro / ACE Pro 2** recognizes *exactly which spool* is in each slot and your [Spoolman](https://github.com/Donkie/Spoolman) inventory tracks usage automatically. Works with printers running [Rinkhals](https://github.com/rinkhals-community/Rinkhals) (Kobra S1, Kobra 3, …).

- **Write ACE tags from your phone**: material, colour, temperatures, brand, plus the Spoolman spool ID.
- **Insert a spool and it's tracked.** The ACE reads the tag, Rinkhals binds that slot to the Spoolman spool, and switches the active spool whenever the printer changes slot. No manual "select spool" step.
- **Two tags per spool** (left and right side). Either one identifies the spool.
- **Anycubic factory spools** too: their read-only tags are linked by UID, and you assign the ACE slot with one tap (or by auto-detecting the slot you load).
- **Tap any spool with the phone** to see what's left, set its location, or archive it.
- **Inventory and ACE view**: every spool with remaining weight, and live slot status with dryer temperature/humidity.

## How it works

```
 Android phone (SpoolTag app)          your server (Docker)                printer (Rinkhals)
 ┌──────────────────────────┐   HTTPS  ┌─────────────────────┐            ┌──────────────────┐
 │ WebView ── SpoolTag UI   │ ───────► │ nginx: SpoolTag web │ ─────────► │ Moonraker :7125  │
 │ native NFC bridge        │          │  /spoolman → API    │ ──┐        │  mmu_ace         │
 └────────────┬─────────────┘          └─────────────────────┘   │        └────────┬─────────┘
              │ writes raw NTAG pages                            ▼                 │ reads tag
              ▼                                           ┌────────────┐     ┌─────┴─────┐
        NTAG sticker on spool  ──── put spool in ACE ───► │  Spoolman  │ ◄── │  ACE Pro  │
        (SKU = "SM<spool id>")                            └────────────┘     └───────────┘
```

Each tag is written in the ACE's own RFID format, with the SKU field set to `SM<spool id>` (e.g. `SM12`). Rinkhals reads that SKU as a Spoolman spool ID (`sku_spool_id: spoolkid_ac`), so the ACE slot is bound to the right spool the moment you load it.

The Android app is a thin WebView: all UI and tag-format logic live in the web app on your server, and the app only adds raw NFC read/write (which browsers can't do). Most updates therefore don't need a new APK.

## Requirements

- A printer with an ACE Pro / ACE Pro 2 running **Rinkhals 20261203_01 or newer** (the release that added `sku_spool_id`).
- **Spoolman** (any recent version; tested with 0.27.1).
- A machine with **Docker** on the same network as the printer.
- An **Android** phone with NFC. (iPhones can't run it: iOS doesn't let apps write raw NTAG pages from a web view.)
- **NTAG213 / NTAG215 / NTAG216** stickers (or MIFARE Ultralight C).
- **HTTPS** to the server from the phone. The easiest way is [Tailscale](https://tailscale.com) `serve`, which is free and also gives you remote access.

## Setup

### 1. Configure Rinkhals

Moonraker's config on Rinkhals is regenerated at every boot, so edit **`moonraker.custom.conf`** (Mainsail/Fluidd → Machine → config files), not `moonraker.conf`:

```ini
[spoolman]
server: http://YOUR-SERVER-IP:7912

[mmu_ace]
# Read the Spoolman spool ID from ACE tags whose SKU is SM<id>
sku_spool_id: spoolkid_ac
```

Restart the printer. Afterwards `moonraker.conf` should contain both sections.

### 2. Run SpoolTag

```sh
git clone https://github.com/allykatz1990/spooltag.git
cd spooltag
cp .env.example .env      # set SPOOLMAN_URL and MOONRAKER_URL
docker compose up -d
```

Open `http://YOUR-SERVER-IP:7913`. The two dots in the header (Spoolman, Printer) should be green.

On first load it adds an **NFC tag UID** extra field to Spoolman spools, where it stores each spool's tag IDs.

### 3. Serve it over HTTPS

With Tailscale installed on the server (and **HTTPS Certificates** enabled in the Tailscale admin console under DNS):

```sh
sudo tailscale serve --bg http://localhost:7913
```

It's now at `https://<machine>.<tailnet>.ts.net/`, reachable only from your tailnet. Any other HTTPS reverse proxy works too.

### 4. Install the Android app

Download `spooltag.apk` from the [latest release](../../releases/latest) on your phone and install it (allow installs from your browser). On first launch, enter your HTTPS address from step 3.

To build it yourself (Docker only, no Android SDK needed):

```sh
android/build.sh   # → android/app/build/outputs/apk/release/app-release.apk
```

Without `android/keystore.properties` it's signed with a debug key. To sign with your own key, create a keystore and an `android/keystore.properties` with `storeFile`, `storePassword`, `keyAlias`, `keyPassword`. Both are git-ignored. Keep them safe: Android only installs updates signed with the same key.

## Using it

1. **New spool:** *New* → pick or create the filament → *Create*. The app then asks for the **left** tag, then the **right** tag. Stick them on the spool.
2. **Existing spool:** open it → *Write tags*.
3. **Load the ACE.** The *ACE* tab shows the slot bound to `Spool #N`. Filament used from that slot is charged to that spool.
4. **Tap any tag** while the app is open to jump to its spool.
5. **Anycubic spools with factory tags** (read-only): tap the tag → *Add as Anycubic factory spool*. SpoolTag reads the tag's UID and data and creates the spool **without writing to the tag**. The ACE only reports a factory tag's product code, which is the same for every roll of that product, so tell Rinkhals which slot the spool is in: open the spool → *Put in ACE…* → *Auto-detect* (insert it within 90 s), or pick the slot. Rinkhals keeps the assignment until a different product shows up in that slot. Same-product swaps aren't detectable, so re-assign when you swap two identical rolls.
6. **Tools → Read tag** shows everything on a tag, raw pages included.

## Tag format

Raw NTAG pages, user memory only (the app never writes pages 0–3 or the config/lock pages):

| Page | Contents |
|---|---|
| 4 | `7B 00 65 00` header |
| 5–8 | SKU, ASCII, 16 bytes: `SM<spool id>` |
| 10–13 | Brand, ASCII, 16 bytes |
| 15–18 | Material (`PLA`, `PLA+`, `PETG`, …), ASCII, 16 bytes |
| 20 | Colour: `FF B G R` (alpha, blue, green, red) |
| 24 | Nozzle temp min, max: uint16 LE each |
| 29 | Bed temp min, max: uint16 LE each |
| 30 | Diameter × 100, length in m: uint16 LE each |
| 31 | Net weight in g: uint16 LE, then `00 00` |

The colour byte order was verified on an ACE Pro 2: writing `FF R G B` makes blue show up as red.

The encoder has tests: `docker run --rm -v "$PWD:/w" -w /w node:22-alpine node tests/ace.test.mjs`.

## Troubleshooting

- **Printer dot is red / 401 errors**: Moonraker must trust the SpoolTag server's IP. Rinkhals trusts the LAN by default; otherwise add it under `[authorization] trusted_clients` in `moonraker.custom.conf`.
- **Slot shows "No Spoolman spool linked"**: check `sku_spool_id: spoolkid_ac` made it into the generated `moonraker.conf`, then re-seat the spool so the ACE re-reads the tag. Tags written by other apps carry Anycubic SKUs, which are product codes shared by many rolls, so Rinkhals ignores them on purpose. Rewrite them with SpoolTag.
- **"Verify failed on page …"**: the tag is locked or password-protected. Use a fresh tag, or for a factory Anycubic tag use *Link a tag without writing*.
- **"This tag already has an Anycubic code"**: SpoolTag won't overwrite an Anycubic SKU without asking. Overwrite tags you made with another app; link factory tags instead.
- **App shows "Can't reach SpoolTag"**: is Tailscale connected on the phone? Tap *Change server* to fix the address.

## Credits

- Tag layout from the public format notes of [DnG-Crafts/ACE-RFID](https://github.com/DnG-Crafts/ACE-RFID). SpoolTag is an independent implementation.
- [Rinkhals](https://github.com/rinkhals-community/Rinkhals)'s `mmu_ace` does the slot binding and active-spool switching.
- [Spoolman](https://github.com/Donkie/Spoolman) for the inventory.

Not affiliated with Anycubic.

## License

MIT. See [LICENSE](LICENSE).
