# The filament catalog the image bundles (ADR 0018), pinned by tag and digest. This file is never
# built. The image build's catalog stage reads the reference on the FROM line below, and Dependabot
# proposes a newer catalog by moving it. A newer catalog may change the schema Prism3D reads: its
# pull request then fails check-catalog until crates/filament/src/catalog/schema.sql matches.
# Catalogs have calendar versions, YYYY.M.R; the numbered ones before them are older.
FROM ghcr.io/prism3d-app/filament-catalog:2026.12.5@sha256:a9bc17a4750b74cfbb84343c2144b11c779cfda9e7e2102571d022740fc3ee9f
