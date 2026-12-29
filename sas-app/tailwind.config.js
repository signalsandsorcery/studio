/** @type {import('tailwindcss').Config} */
module.exports = {
  future: {
    hoverOnlyWhenSupported: true,
  },
  content: [
    "./index.html",
    "./src/renderer/**/*.{js,jsx,ts,tsx}",
    // The SDK and sibling plugin panels render in this app's renderer but live
    // outside src/renderer — without these globs their classes (e.g.
    // ConfirmDialog's w-[360px]) are silently missing from the generated CSS.
    "../sas-plugin-sdk/src/**/*.{ts,tsx}",
    "../sas-*-plugin/*.{ts,tsx}",
    "../sas-*-plugin/src/**/*.{ts,tsx}",
    "!./src/**/*.d.ts",
  ],
  theme: {
    extend: {
      colors: {
        // Retro-Futuristic "Magic Terminal" + Alchemical Brass Lab palette
        'sas-bg': '#050608',           // Deepest background
        'sas-panel': '#0C1016',        // Panel surfaces
        'sas-panel-alt': '#121822',    // Alternate panel surfaces
        'sas-border': '#1F2A3A',       // Borders
        'sas-text': '#F7FFFB',         // Primary text
        'sas-muted': '#AAB8C7',        // Muted/secondary text
        'sas-accent': '#E0A958',       // Lab Primary Accent: Alchemical Brass
        'sas-accent-hover': '#F2C074', // Bright Alchemical Brass hover
        'sas-accent-soft': '#C58B38',  // Deep Burnished Brass
        'sas-brass': '#E0A958',        // Alchemical Brass alias
        'sas-brass-soft': '#C58B38',   // Deep Alchemical Brass
        'sas-jade': '#6AF2C5',         // Arcane Jade (semantic connected status & Minstrel references)
        'sas-jade-soft': '#3BAE8E',    // Deep Arcane Jade
        'sas-mist': '#B5DFDE',         // Celestial Mist
        'sas-danger': '#FF5C7A',       // Danger/delete actions

        // Legacy colors (kept for backward compatibility during migration)
        'primary': '#3eaf7c',
        'primary-dark': '#2e8a5d',
        'primary-light': '#4ec58a',
        'text': '#2c3e50',
        'text-light': '#476582',
        'border': '#eaecef',
        'code-bg': '#282c34',
        'dark-bg': '#1a1a1a',
        'dark-surface': '#242424',
        'dark-surface-light': '#2a2a2a',
      },
      fontFamily: {
        // Retro terminal monospace font stack
        'mono': ['JetBrains Mono', 'SF Mono', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
        // The Settings heading
        'display': ['Rye', 'serif'],
      },
      backgroundColor: {
        'dark': '#1a1a1a',
      },
      boxShadow: {
        'glow': '0 0 0 1px #E0A958, 0 0 12px rgba(224, 169, 88, 0.4)',
        'glow-soft': '0 0 8px rgba(224, 169, 88, 0.3)',
      },
      animation: {
        'pulse-glow': 'pulse-glow 2s ease-in-out infinite',
      },
      keyframes: {
        'pulse-glow': {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.6' },
        },
      },
    },
  },
  plugins: [],
}
