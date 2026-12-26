# Atkinson Hyperlegible Next (self-hosted)

Variable font, weight axis 200 to 800, WOFF2, served from this folder so the app
makes no request to a font host.

- Source: the `@fontsource-variable/atkinson-hyperlegible-next` package, version 6.0.0,
  which repackages the Google Fonts release. Files are unmodified.
- Licence: SIL Open Font License 1.1 (see `OFL.txt`). Copyright 2020-2024 The Atkinson
  Hyperlegible Next Project Authors. The licence allows bundling and redistribution
  with software, provided the licence text travels with the files.
- Subsets kept: latin, latin-ext and "extra" (maths signs such as the infinity sign)
  for the upright face, and latin for the italic. The `@font-face` rules are at the
  top of `src/index.css`.
