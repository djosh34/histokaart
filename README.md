# histokaart

## Private source archive

`archive.py` copies the [PDOK TOPRaster national ZIPs](https://service.pdok.nl/kadaster/brt-topraster/atom/index.xml) for 2023 through 2026. Credit: CC-BY Kadaster, publication year per package, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The GeoTIFFs are unchanged. These six scales do not establish native zoom coverage or local edition dates for the 1815–2026 timeline.

Run `python3 -B -m unittest` offline. The uploader uses Python 3.9+ on Linux, the existing private B2 archive, and the original TOP250 ZIPs and feed in `~/.local/share/histokaart/topotijdreis/`. It expects a single writer. On the upload host, run this preflight from the checkout:

```sh
sudo systemd-run --wait --pipe --uid="$(id -un)" -d \
  -p LoadCredentialEncrypted=histokaart-upload:/etc/credstore.encrypted/histokaart-upload \
  -p LimitCORE=0 -p RuntimeMaxSec=12h -p NoNewPrivileges=yes \
  /usr/bin/python3 -I archive.py
```

Preflight checks the private bucket, its versions, the initial manifest and the feeds. It reads back any initial files it has not verified yet. Append `--copy` to transfer or resume. After an interrupted upload, the next run checks B2 before writing again. A partial PDOK download restarts that ZIP. A completed download stays on disk until all its parts pass SHA-256 read-back.

Keep `~/.local/share/histokaart/pdok-2023-2026/` private and preserve `progress.json`. Allow 6 GB for one ZIP plus space for the checkpoint. The uploader reserves each ZIP and B2 read before requesting it. It stops at 60 GB of ZIP requests, 100 GB of B2 reads or 100 GB stored, including previous versions. It refuses duplicate versions and unfinished large files. At $6.95/TB per 30 days and $0.01/GB downloaded, those B2 limits cost at most $1.72 for 31 days before taxes, without free allowances. This is a batch limit, not a provider billing cap.

In B2, `sources/manifests/nl-topraster-2023-2026-v1.json` lists the ZIPs. Concatenate each package's `parts` in order, prefixing each hash with `sources/sha256/`. Check the package `sha256` before opening the ZIP. Each sheet entry identifies a GeoTIFF by its original member path, ZIP header offset and uncompressed SHA-256. TOP250 uses the sheet index in the linked initial manifest. Use the embedded georeferencing and sheet evidence, not the package year, for local lookups.