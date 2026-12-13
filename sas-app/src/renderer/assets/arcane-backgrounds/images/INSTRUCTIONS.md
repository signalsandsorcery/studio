# Arcane Background Images

Drop images into this directory. They are auto-discovered at build time, shuffled, and displayed as faint backgrounds behind accordion sections.

## Image Specs

| Spec | Value |
|------|-------|
| Format | PNG (preferred) or WebP |
| Dimensions | 1024x1024 px (square) |
| Style | White/light artwork on transparent background |
| File size | Under 500 KB per image |
| Naming | Anything (e.g. arcane-01.png, ouroboros.png) |

## Prompt Style Guide

> Adorned with swirling patterns, stars, and mystical glyphs, merging the essence of old-world sorcery with a contemporary twist, all depicted in a black and white line art style.

## Why Transparent Background?

Images render at ~3.5% opacity with `mix-blend-mode: screen`. Dark pixels become invisible; white/light pixels glow faintly against the dark UI. Transparent background gives the cleanest result.

## Workflow

1. Generate or source images following the specs above
2. Drop them into this directory
3. Rebuild the app (`npm run electron:dev`)
4. Images auto-appear shuffled across accordion sections each session
