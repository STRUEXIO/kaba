# Container sources and attribution

This record covers the tested Linux AMD64 build. Each image also contains its installed Debian source versions in `/app/licenses/debian-runtime.tsv` and JavaScript server module versions in `/app/runtime-packages.txt`. Compare those records before reusing this inventory for another build or architecture.

## Debian Bookworm

[377 installed packages](debian-amd64.tsv) map to 245 source package versions. [Source files](debian-sources.tsv) lists all 784 files from the main, security and updates source indices, including Debian patches, descriptors and SHA-256 hashes. Download every row for a source/version pair, check its hash and run `dpkg-source -x file.dsc` in the download directory. If a mirror rotates, look up the same version on [Debian Snapshot](https://snapshot.debian.org/) and verify the recorded hash. Package copyright texts remain under `/usr/share/doc`. Verify the reference image with `sha256sum -c /app/licenses/debian-copyright.sha256`.

## Native image processing

The [sharp-libvips 1.3.5 build recipe](https://github.com/lovell/sharp-libvips/tree/v1.3.5) gives the build steps, configuration and patches. See [component versions](libvips-versions.json), [source and patch URLs](libvips-sources.txt) and [upstream notices](libvips-notices.md). The reference package is @img/sharp-libvips-linux-x64 1.3.5. Its npm archive matches the integrity field in pnpm-lock.yaml.

[libvips 8.18.8 source archive](https://github.com/libvips/libvips/releases/download/v8.18.8/vips-8.18.8.tar.xz) · SHA-256 `7871fc98498d90879d866b7de46cb52209dc859de7662dd6f596e7b0ff95014b`. Rebuild the shared library using the linked recipe and replace the corresponding libvips-cpp.so in the sharp package when testing a modified build. See [LGPL v3](https://www.gnu.org/licenses/lgpl-3.0.html) and [GPL v3](https://www.gnu.org/licenses/gpl-3.0.html).

## Node and web

[Node.js v22.24.0 source](https://nodejs.org/dist/v22.24.0/node-v22.24.0.tar.xz) · [checksums](https://nodejs.org/dist/v22.24.0/SHASUMS256.txt). See the [server inventory](server-amd64.tsv), [workspace inventory](../../dependencies.json), [notices](../../THIRD_PARTY_NOTICES.txt) and [supplement](../../SUPPLEMENTAL_NOTICES.txt). The lockfile records package integrity. For source distributions of MPL components see [ical.js](https://registry.npmjs.org/ical.js/-/ical.js-2.2.1.tgz) and [web-push](https://registry.npmjs.org/web-push/-/web-push-3.6.7.tgz). The KaBa source for the running build is available at `/kaba-source.tar.gz`.
