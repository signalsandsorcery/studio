---
name: ui-style
description: Signals & Sorcery UI text-color hierarchy (White, Grey, Brass, Green/Jade), semantic Tailwind/CSS tokens, WCAG solid-fill contrast rules, and Rye / JetBrains Mono typography pairing. Load before creating or modifying React components, modal dialogs, status pills, toasts, or panel styles in sas-app, sas-plugin-sdk, or any sas-*-plugin.
---

# UI Style & Text Color Hierarchy

Full reference: [docs/UI-STYLE-GUIDE.md](../../../docs/UI-STYLE-GUIDE.md).

## The Four-Color Text Rule

Never guess text colors or introduce raw Tailwind palette classes (`text-white`, `text-gray-*`, `text-slate-*`, `text-zinc-*`, `text-green-*`, `text-emerald-*`, `text-amber-*`, `text-yellow-*`, `text-red-*`). Always use semantic `sas-*` tokens:

1. **White — `text-sas-text` (`#F7FFFB`):** Content, titles & values.
   - Page, modal, and panel titles (`font-display` / bold headers), user-authored names & prompts, form input values, primary body text, keycaps (`.sas-keycap`), resting neutral button labels, and technical values (BPM, bars, dB, file paths, URLs, CLI commands).
2. **Grey — `text-sas-muted` (`#AAB8C7`):** Chrome, labels & supporting context.
   - Field/column labels (`Description:`, `Version`, `Legal`), helper descriptions, secondary metadata (counts, timestamps, durations), inactive tabs, resting close/action icons, placeholders (`placeholder-sas-muted/60`), and disabled controls (`text-sas-muted/50`).
3. **Brass — `text-sas-brass` / `text-sas-accent` (`#E0A958`, hover `text-sas-accent-hover` `#F2C074`):** Actions, active selection & crafted kickers.
   - Uppercase mono section/modal kickers (`text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass`, `✦`), outlined primary buttons (`.sas-btn-primary`), inline action links, active tabs, pinned toggles (`📌 Pinned`), version tags (`v6.x`), wordmark `&`, and non-destructive warnings (`◆`).
   - **Never** use Brass for connected/playing/success states, multi-sentence prose, or passive code/path blocks.
4. **Green (Arcane Jade) — `text-sas-jade` (`#6AF2C5`):** Live audio, connected status & positive confirmations.
   - Engine/gateway `Connected` pills, `Active` plugin badges, currently-playing indicators (`●` playing alternative), `Success` toasts (`✦`), `"Saved"` / `"Installed"` / `"· learned"` confirmations, checkmarks, and `"Good"` transition compatibility.
5. **Danger Red — `text-sas-danger` (`#FF5C7A`):** Destructive actions, validation errors, disconnected/failed states, and error toasts (`!`).

## Contrast & Typography Invariants

- **Invert on solid fills:** Never put White text on solid `bg-sas-accent`, `bg-sas-brass`, or `bg-sas-jade`. Always pair solid accent fills with dark obsidian ink (`text-sas-bg`, `#050608`).
- **80 / 15 / 5 proportion:** ~80–85% White + Grey, ~10–15% Brass, ~2–5% Green (Jade) or Danger Red.
- **Typography:** `Rye` (`font-display`) is always White, weight `400`, normal case (never `uppercase`), for titles only. `JetBrains Mono` (`font-mono`) handles workstation controls, `tabular-nums` readouts, code blocks, and uppercase Brass kickers.
