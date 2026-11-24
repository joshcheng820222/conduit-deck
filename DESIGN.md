# DESIGN.md — ConduitDeck

## Surface Mode
- **Mode**: `Operate` (personal L4/IX dedicated-line infrastructure control plane; speed, scanability, accuracy, and surgical restraint).

## Visual Identity & Color Tokens (Precision Signal Lab + Swiss Architectural Grid)
Dual-theme frosted surface architecture supporting **Light** (方案二 warm archival drafting paper), **Dark** (方案一 matte obsidian), and **Auto** (tracks OS `prefers-color-scheme`), paired with an optional Retina `<canvas>` orthogonal crimson forwarding-ray backdrop (`normal` / `subtle` / `paused`).

### Light Theme (`:root`, Swiss Architectural Grid)
- `--bg-canvas`: `#f5f4f0` (warm archival stone)
- `--bg-sidebar`: `rgba(251, 250, 247, 0.88)`
- `--bg-surface`: `rgba(255, 255, 255, 0.86)` (frosted glass table/card surface; `--bg-surface-solid: #ffffff` for drawers/inputs)
- `--bg-muted`: `rgba(238, 236, 230, 0.85)`
- `--border`: `#d6d3cd` / `--border-strong`: `#b8b4ac`
- `--text-primary`: `#111214` / `--text-secondary`: `#4b4d52` / `--text-muted`: `#6e6e68`
- `--accent`: `#dc2626` (`#b91c1c` hover)
- `--accent-soft`: `rgba(220, 38, 38, 0.09)`

### Dark Theme (`[data-theme="dark"]`, Precision Signal Lab)
- `--bg-canvas`: `#090a0d` (matte obsidian)
- `--bg-sidebar`: `rgba(11, 13, 18, 0.84)`
- `--bg-surface`: `rgba(16, 18, 24, 0.84)` (`--bg-surface-solid: #11141c` for drawers/inputs)
- `--bg-muted`: `rgba(24, 28, 38, 0.85)`
- `--border`: `#222630` / `--border-strong`: `#323846`
- `--text-primary`: `#e6e8ec` / `--text-secondary`: `#9aa1b0` / `--text-muted`: `#6b7280`
- `--accent`: `#dc2626` (`#ef4444` hover)
- `--accent-soft`: `rgba(239, 68, 68, 0.14)`

## Layout, Branding & Craft Discipline
- **Shell**: Slim frosted `48px` top masthead (`SiteBrand`, live `↓/↑ Mbps` pill, `白天/自动/晚上` theme toggle, ray intensity toggle) + `212px` frosted left rail with crisp active surface border + leading crimson dot + centered frosted bottom attribution bar.
- **Custom Branding**: Site title and Logo (raster upload or URL, synced to browser tab `<title>` and `<link rel="icon">`) configurable via Settings Drawer and persisted in SQLite `site_settings`.
- **Motion**: Corner-wrapping orthogonal crimson rays rendered on Retina canvas cleanly pause under `prefers-reduced-motion`, tab hidden state, or user `关闭动效`.
