# SUSE (self-hosted)

The app's one typeface: body, labels, headings and the wordmark. Served from this
folder, so the app makes no request to a font host. The four files total 129 kB.

- Variable font, weight axis 100 to 900, WOFF2, upright and italic.
- Source: the `@fontsource-variable/suse` package, version 6.0.0, which repackages
  the Google Fonts release. Files are unmodified. No package was added to `package.json`.
- Licence: SIL Open Font License 1.1 (see `OFL.txt`). Copyright 2025 The SUSE Project Authors.
  The licence allows bundling and redistribution with software, provided the licence
  text travels with the files.
- Subsets kept: latin-ext, latin and extra for the upright face, and latin for the italic.
- Files: `suse-latin-ext-wght-normal.woff2` (21.1 kB), `suse-latin-wght-normal.woff2` (46.6 kB),
  `suse-extra-wght-normal.woff2` (10.5 kB), `suse-latin-wght-italic.woff2` (50.8 kB).

Why this face: the zero is a plain oval (the files have no slashed-zero feature),
the figures are all the same width, and I, l and 1 are easy to tell apart.

The `@font-face` rules, the weight steps and the type scale are at the top of
`src/index.css`.

## To update or replace the files

    cd "$(mktemp -d)"
    npm pack @fontsource-variable/suse@6.0.0
    tar -xzf fontsource-variable-suse-6.0.0.tgz
    # copy the four files named above from package/files/
    # copy package/LICENSE here as OFL.txt

Do not add the package to `package.json`. Keep the copyright line and `OFL.txt` with the files.
