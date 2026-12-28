# The filament catalog the image bundles (ADR 0018), pinned by tag and digest. This file is never
# built. The image build's catalog stage reads the reference on the FROM line below, and Dependabot
# proposes a newer catalog by moving it. A newer catalog may change the schema Prism3D reads: its
# pull request then fails check-catalog until crates/filament/src/catalog/schema.sql matches.
# Catalogs have calendar versions, YYYY.M.R; the numbered ones before them are older.
FROM ghcr.io/prism3d-app/filament-catalog:2026.12.1@sha256:d7133c630dbe949efb3dd7a7b47047a8fcfa49e6068e5232e556cbd0c93141f6
