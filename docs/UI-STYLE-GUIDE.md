# Signals & Sorcery UI Style Guide: Text Colors, Tokens & Typography

This guide defines the text-color hierarchy, semantic tokens, contrast rules, and typography pairing across Signals & Sorcery Studio Lab (Desktop and Web), the Plugin SDK, all generator panels, Minstrel, and documentation surfaces.

---

## 1. Surface Accents

Every surface shares the dark **Engraved Slate & Clockwork Woodcut** visual language (`Rye` display headings, `JetBrains Mono` workstation and code typography, obsidian-slate panels), with primary accents scoped by surface:

| Surface | Primary Interactive Accent | Supporting Accents |
|---|---|---|
| **Studio Lab & Generator Panels** (`sas-app`, `sas-plugin-sdk`, `sas-*-plugin`) | **Alchemical Brass** (`#E0A958`) | **Arcane Jade** (`#6AF2C5`) strictly for live, connected, playing & success states |
| **Minstrel Player & Music Site** | **Arcane Jade** (`#6AF2C5` / `#8AEBBD`) | **Alchemical Brass** (`#E0A958`) for wordmark `&`, section kickers, warnings & Lab badges |
| **Website & Documentation** | **Arcane Jade** (`#8AEBBD`) for links & Minstrel pills; **Alchemical Brass** (`#E0A958`) for kickers, heading rules & Lab pills | **Engraved Silver** (`#D8DEE9`) on developer SDK & Blueprint cards |

---

## 2. The Four-Color Text Hierarchy (White, Grey, Brass, Green)

Use this table whenever choosing a text color. Avoid raw Tailwind palette classes (`text-white`, `text-gray-*`, `text-slate-*`, `text-zinc-*`, `text-green-*`, `text-emerald-*`, `text-amber-*`, `text-yellow-*`, `text-red-*`) in application and plugin components; use the semantic `sas-*` tokens instead.

| Color | Token (`tailwind.config.js`) | Role Summary | Always Use For (DO) | Never Use For (DON'T) |
|---|---|---|---|---|
| **White**<br>*(Alabaster Ink)* | `text-sas-text`<br>(`#F7FFFB`) | **Content, Titles & Values**<br>*What the user reads or authored* | • Page, modal, and panel titles (`font-display` and bold headers)<br>• User-authored text: project, scene, and track names, prompts, input values<br>• Primary reading copy, list items, and keycaps (`.sas-keycap`)<br>• Technical values, file paths, URLs, CLI commands, and numeric readouts (BPM, bars, dB, time)<br>• Resting neutral button labels | • Field labels (`BPM:`, `Version`) — use **Grey**<br>• Raw `text-white` (use `text-sas-text`) |
| **Grey**<br>*(Muted Slate)* | `text-sas-muted`<br>(`#AAB8C7`) | **Chrome, Labels & Subtext**<br>*Quieter structural framing* | • Field, control, and column labels (`Description:`, `Version`, `Legal`)<br>• Helper descriptions, empty-state explanations, and secondary metadata (timestamps, counts, durations)<br>• Inactive tabs, unselected navigation items, resting icon/close buttons<br>• Input placeholders (`placeholder-sas-muted/60`) and disabled controls (`text-sas-muted/50`) | • Primary headings or user-entered values<br>• Raw `text-gray-*`, `text-slate-*`, `text-zinc-*` |
| **Brass**<br>*(Alchemical Brass)* | `text-sas-brass` or `text-sas-accent`<br>(`#E0A958`)<br>Hover: `text-sas-accent-hover` (`#F2C074`) | **Actions, Active Selection & Kickers**<br>*Where to act or orient* | • **Uppercase kickers / eyebrows** (`10px–12px` mono uppercase tracked headers, `✦` modal/section kickers)<br>• **Interactive actions & links**: outlined primary buttons (`.sas-btn-primary`), inline action links (`Open again`, help/legal links), numbered onboarding steps (`1.`, `2.`, `3.`)<br>• **Active / selected UI state**: active tab text/badges, pinned toggles (`📌 Pinned`), selected filter chips<br>• **Brand highlights & warnings**: wordmark `&`, version tags (`v6.x`), non-destructive caution callouts & warning toasts (`◆`) | • **Live connection, playing state, or success messages** (use **Green**)<br>• Multi-sentence paragraphs, static file paths, or passive code blocks<br>• Text on a solid Brass background (invert to `text-sas-bg`!)<br>• Raw `text-amber-*` or `text-yellow-*` |
| **Green**<br>*(Arcane Jade)* | `text-sas-jade`<br>(`#6AF2C5`)<br>Deep: `text-sas-jade-soft` (`#3BAE8E`) | **Live Audio, Connected Status & Success** | • **Live / Connected / Playing status**: engine and gateway `Connected` pills, `Active` plugin status, currently-playing indicators (`●` active alternative, live playback badges)<br>• **Positive outcomes & confirmations**: `Success` toasts (`✦`), `"Saved"`, `"Installed"`, `"· learned"`, checkmarks, and `"Good"` harmonic/transition compatibility<br>• **Minstrel & Docs**: player primary CTAs, `✦ CHARM ACTIVE` badge, and prose/nav links | • Generic section kickers or static labels in Lab (use **Brass** or **Grey**)<br>• Warnings or pending/connecting states<br>• Text on a solid Jade background (invert to `text-sas-bg`!)<br>• Raw `text-green-*` or `text-emerald-*` |

### Supporting Semantic Tokens

- **Danger Red** (`text-sas-danger`, `#FF5C7A`): Destructive actions (`Delete`, `Remove`), validation errors, disconnected/failed alerts, and error toasts (`!`). Use `text-sas-danger` instead of `text-red-*`.
- **Celestial Mist** (`text-sas-mist`, `#B5DFDE`): Subtle cool tint reserved for quotes or secondary technical callouts — never a competing primary accent.

> **`text-sas-brass` vs. `text-sas-accent`:** In Studio Lab, `sas-accent` resolves to Alchemical Brass (`#E0A958`). Prefer **`text-sas-brass`** for brand kickers (`✦`), version badges, and warning callouts; use **`text-sas-accent`** for interactive buttons, focus rings, and active tabs; and always use **`text-sas-jade`** (never `text-sas-accent`) for connected, playing, or success states.

---

## 3. Contrast, Solid Fills & Proportion Rules

1. **Invert text on solid Brass or Jade fills (WCAG AA):**
   - Brass (`#E0A958`) and Jade (`#6AF2C5`) are bright pastels built for dark obsidian panels (`#050608`–`#121822`, achieving **≥ 8.5:1** contrast).
   - **Never put White text on a solid Brass or solid Jade fill** (~1.4–2.1:1 contrast).
   - Solid accent buttons (`bg-sas-accent`, `bg-sas-brass`, `bg-sas-jade`) **must** use dark obsidian ink (`text-sas-bg`, `#050608`).
   - Translucent pills (`bg-sas-brass/10 border-sas-brass/50 text-sas-brass` or `bg-sas-jade/10 border-sas-jade/40 text-sas-jade`) keep colored text over the dark surface.
2. **The 80 / 15 / 5 Proportion Rule:**
   - **~80–85%** of visible text on any screen should be **White** (titles, user content, values) and **Grey** (labels, helper copy).
   - **~10–15%** should be **Brass** (kickers, active tab, primary interactive controls).
   - **~2–5%** should be **Green (Jade)** or **Danger Red** (truthful live connection, playback, success, or error state).

---

## 4. Typography Pairing

- **`Rye` (`font-display`):** Always **White** (`text-sas-text`), weight `400`, normal case (never `uppercase`), reserved for primary titles (titlebar wordmark, modal `H2`, page headings). Only `&` in `Signals & Sorcery` may take **Brass**.
- **`JetBrains Mono` (`font-mono`):** All workstation UI controls, `tabular-nums` musical readouts (BPM, meter, bars, dB), keycaps (`.sas-keycap`), code/CLI blocks, and **Brass** uppercase kickers (`text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass`).

---

## 5. Component Recipes

1. **Modal or Section Header:**
   - Kicker: `text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass` (`✦ Signals & Sorcery`)
   - Title: `text-lg font-display text-sas-text` (**White**)
   - Subtitle: `text-xs text-sas-muted` (**Grey**)
2. **Toasts & Save Confirmations:**
   - **Success / Saved / Installed:** **Green** (`text-sas-jade`, `border-sas-jade/50`), **White** title, **Grey** detail.
   - **Warning / Attention:** **Brass** (`text-sas-brass`, `border-sas-brass/70`), **White** title, **Grey** detail.
   - **Info:** **Brass** star icon (`✧ text-sas-brass`) with `border-sas-border`, **White** title, **Grey** detail.
   - **Error:** **Danger Red** (`text-sas-danger`, `border-sas-danger/70`), **White** title, **Grey** detail.
3. **Track Row & Status Pills:**
   - Track name & prompt input text: **White** (`text-sas-text`)
   - Role label, helper hint, resting icons: **Grey** (`text-sas-muted`)
   - Active drawer tab, `📌 Pinned` toggle, `Create` CTA: **Brass** (`text-sas-accent`, or `bg-sas-accent text-sas-bg` when solid)
   - Currently-playing alternative dot (`●`), `Connected` status pill, `· learned` / `Active` badge: **Green** (`text-sas-jade`)
4. **Code Blocks, Endpoints & File Paths:**
   - Field label (`MCP SSE Endpoint`): **Grey** (`text-sas-muted`)
   - URL, CLI command, or file path inside `bg-sas-bg border-sas-border`: **White** (`text-sas-text`) or **Mist** (`text-sas-mist`) — *not* Brass
   - `Copy` action button: **Brass** (`text-sas-accent`)
