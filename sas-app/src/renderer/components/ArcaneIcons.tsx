import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

/**
 * Bespoke Signals & Sorcery vector emblem for the Audio Engine:
 * A precision alchemical tuning fork set inside a calibrated astrolabe ring
 * with radiating harmonic standing-wave arcs.
 */
export const ArcaneEngineIcon: React.FC<IconProps> = ({ size = 48, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    className={`shrink-0 ${className}`}
  >
    {/* Outer calibrated ring */}
    <circle cx="32" cy="32" r="28" stroke="#E0A958" strokeOpacity="0.45" strokeWidth="1.2" strokeDasharray="3 3" />
    <circle cx="32" cy="32" r="23" stroke="#B5DFDE" strokeOpacity="0.26" strokeWidth="1" />
    {/* Radiating acoustic arcs (left & right) */}
    <path d="M16 23 C12.5 27.5 12.5 36.5 16 41" stroke="#E0A958" strokeOpacity="0.75" strokeWidth="1.5" strokeLinecap="round" />
    <path d="M12 19 C7.2 26 7.2 38 12 45" stroke="#B5DFDE" strokeOpacity="0.45" strokeWidth="1.2" strokeLinecap="round" />
    <path d="M48 23 C51.5 27.5 51.5 36.5 48 41" stroke="#E0A958" strokeOpacity="0.75" strokeWidth="1.5" strokeLinecap="round" />
    <path d="M52 19 C56.8 26 56.8 38 52 45" stroke="#B5DFDE" strokeOpacity="0.45" strokeWidth="1.2" strokeLinecap="round" />
    {/* Central precision tuning fork */}
    <path
      d="M26 15 V29 C26 33.2 28.7 36 32 36 C35.3 36 38 33.2 38 29 V15"
      stroke="#E0A958"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
    <path d="M32 36 V50" stroke="#E0A958" strokeWidth="2.2" strokeLinecap="round" />
    <circle cx="32" cy="51" r="2.2" fill="#F2C074" />
    {/* Spark between tines */}
    <path
      d="M32 19 L33.3 22.7 L37 24 L33.3 25.3 L32 29 L30.7 25.3 L27 24 L30.7 22.7 Z"
      fill="#F7FFFB"
    />
  </svg>
);

/**
 * Bespoke vector emblem for the Sound Engine (Synthesizer):
 * Dual clockwork rotary dial + intertwined analog sine & sawtooth waveforms.
 */
export const ArcaneSynthIcon: React.FC<IconProps> = ({ size = 48, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    className={`shrink-0 ${className}`}
  >
    <circle cx="32" cy="32" r="27" stroke="#E0A958" strokeOpacity="0.45" strokeWidth="1.2" />
    {/* Tick marks around upper dial arc */}
    <circle cx="32" cy="9" r="1.5" fill="#F2C074" />
    <circle cx="16" cy="15.5" r="1.3" fill="#B5DFDE" fillOpacity="0.65" />
    <circle cx="48" cy="15.5" r="1.3" fill="#B5DFDE" fillOpacity="0.65" />
    <circle cx="9.5" cy="32" r="1.3" fill="#E0A958" fillOpacity="0.75" />
    <circle cx="54.5" cy="32" r="1.3" fill="#E0A958" fillOpacity="0.75" />
    {/* Inner diamond frame */}
    <polygon
      points="32,13 51,32 32,51 13,32"
      stroke="#E0A958"
      strokeOpacity="0.38"
      strokeWidth="1.2"
      fill="#E0A958"
      fillOpacity="0.05"
    />
    {/* Analog synth wave across center */}
    <path
      d="M14 33 C18.5 20 23.5 20 27.5 32 C31.5 44 36.5 44 41 32 C43.5 25 46.8 25 50 32"
      stroke="#E0A958"
      strokeWidth="2.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {/* Harmonic overtone sawtooth */}
    <path
      d="M17 38 L25 26 V38 L39 25 V38 L47 28"
      stroke="#B5DFDE"
      strokeOpacity="0.6"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Bespoke vector emblem for Sound Presets / Patch Library:
 * An open alchemical grimoire & crystalline harmonic sigil.
 */
export const ArcanePresetsIcon: React.FC<IconProps> = ({ size = 48, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    aria-hidden="true"
    className={`shrink-0 ${className}`}
  >
    <circle cx="32" cy="32" r="27" stroke="#E0A958" strokeOpacity="0.42" strokeWidth="1.2" strokeDasharray="4 2.5" />
    {/* Crystalline sigil rising above tome */}
    <polygon
      points="32,12 40,22 32,32 24,22"
      stroke="#E0A958"
      strokeWidth="1.8"
      fill="#E0A958"
      fillOpacity="0.14"
    />
    <path d="M32 16 L34 20.5 L38.5 22 L34 23.5 L32 28 L30 23.5 L25.5 22 L30 20.5 Z" fill="#F7FFFB" />
    {/* Open grimoire pages */}
    <path
      d="M14 29 C20 29 27 31 32 35 C37 31 44 29 50 29 V47 C44 47 37 49 32 52 C27 49 20 47 14 47 Z"
      stroke="#E0A958"
      strokeWidth="1.7"
      strokeLinejoin="round"
      fill="#0C1016"
    />
    <path d="M32 35 V51.5" stroke="#E0A958" strokeOpacity="0.8" strokeWidth="1.4" />
    <path d="M18 35 H27 M18 40 H26" stroke="#B5DFDE" strokeOpacity="0.65" strokeWidth="1.3" strokeLinecap="round" />
    <path d="M37 35 H46 M38 40 H46" stroke="#B5DFDE" strokeOpacity="0.65" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
);

/**
 * Bespoke vector emblem for Sample Vaults & Pack Installers:
 * An engraved resonance vault chest / cylinder with concentric acoustic rings.
 */
export const ArcaneVaultIcon: React.FC<IconProps> = ({ size = 24, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    aria-hidden="true"
    className={`shrink-0 ${className}`}
  >
    <rect x="4" y="7" width="24" height="19" rx="3" stroke="#E0A958" strokeOpacity="0.85" strokeWidth="1.4" fill="#121822" />
    <path d="M4 13 H28" stroke="#E0A958" strokeOpacity="0.55" strokeWidth="1.2" />
    <circle cx="16" cy="17.5" r="4.5" stroke="#E0A958" strokeWidth="1.4" fill="#050608" />
    <path d="M16 14.5 L17 16.5 L19 17.5 L17 18.5 L16 20.5 L15 18.5 L13 17.5 L15 16.5 Z" fill="#F2C074" />
    <path d="M10 7 V5.5 C10 4.7 10.7 4 11.5 4 H20.5 C21.3 4 22 4.7 22 5.5 V7" stroke="#AAB8C7" strokeOpacity="0.7" strokeWidth="1.3" />
  </svg>
);

/**
 * Canonical Signals & Sorcery Rye `S&S` Monogram Badge (inline vector matching public/favicon.svg).
 */
export const ArcaneMonogram: React.FC<IconProps> = ({ size = 40, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    aria-hidden="true"
    className={`shrink-0 rounded-lg shadow-md ${className}`}
  >
    <defs>
      <linearGradient id="sas-monogram-bg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="#454f58" />
        <stop offset="100%" stopColor="#2e363e" />
      </linearGradient>
    </defs>
    <rect width="64" height="64" rx="13" fill="url(#sas-monogram-bg)" />
    <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="12.25" fill="none" stroke="#789093" strokeWidth="1.5" />
    <path
      fill="#f3f4f1"
      d="M7.5 47.4Q6 49.1 4.6 49.1Q3.7 49.1 3.4 48.4Q3.9 47.8 3.9 46.6L3.9 46.3Q3.9 46.2 3.9 46.1Q2.9 45.1 2.9 43.9Q2.9 42.6 4 41.2Q3.7 40.5 3.7 39.7Q3.7 38.9 3.9 38.2Q4.1 37.5 4.5 37Q5.3 35.8 6.1 35.8Q6.9 35.8 7.2 36.5Q6.5 37.3 6.5 39Q6.5 40.7 6.9 41.9Q7.4 43.2 8.2 44.1Q10 46.1 12.7 46.1Q14.5 46.1 15.8 44.9Q17.2 43.7 17.2 41.5Q17.2 40 16.5 39.1Q15.5 37.6 13.4 36Q11.7 34.7 10.7 34.7Q9.7 34.7 8.5 35.6Q8.8 34.5 8.8 33.6Q8.8 33.4 8.4 33.1L7.7 32.4Q4.4 29 3.8 26.1Q3.6 25.1 3.6 23.5Q3.6 22 4.2 20.5Q4.9 18.9 6.1 17.8Q8.6 15.5 12.4 15.5Q14.7 15.5 16.6 16.3Q17.4 16.7 18.5 16.7Q18.9 16.7 19.3 16.6Q19.6 16.6 19.9 16.2Q20.1 15.8 20.1 15.5Q20.1 15.2 20.1 14.9Q20.2 14.9 20.4 14.9Q20.7 14.9 21 15.1Q21.2 15.2 21.5 15.6Q22 16.3 22 17.2Q22 18.1 21.5 18.5Q22.2 19.1 22.2 20.5Q22.2 21.8 21.4 22.7Q21.5 23.2 21.5 23.7Q21.5 24.1 21.4 24.5Q21.2 24.9 21 25.2Q20.4 25.9 19.9 25.9Q19.2 25.9 18.6 25.6Q19 24.8 19 23.8Q19 22.8 18.6 21.8Q18.2 20.8 17.5 20Q16 18.5 13.6 18.5Q12 18.5 11.1 19.5Q10.2 20.5 10.2 21.8Q10.2 22.9 10.6 23.6Q11.4 24.8 13.2 26L14.1 26.7Q14.8 27.2 15.1 27.2Q15.4 27.2 15.6 27.2Q15.9 27.1 16.2 27Q16.9 26.7 17.6 26.3L17.3 27.5Q17.2 28.1 17.2 28.3Q17.2 28.8 17.6 29.1Q21.2 32.5 22.4 34.8Q23.4 36.8 23.4 39.1Q23.4 41.4 22.7 43.1Q22 44.7 20.7 46Q17.8 48.9 13.2 48.9Q9.9 48.9 7.5 47.4ZM6.2 22Q5.5 22.3 5.5 23.7Q5.5 26.6 9 30.1L10.1 31.2Q10.7 31.8 10.7 32.1Q10.6 32.4 10.5 32.6Q10.5 32.8 10.4 33Q10.4 33.1 10.4 33.2Q11 32.8 11.5 32.8Q12.3 32.8 13 33.3Q16.7 35.8 18 37.8Q19 39.2 19 41.4Q19 42.2 18.9 42.7Q19.9 42 19.9 40.4Q19.9 38.9 19.6 38.1Q19.2 37.3 18.7 36.6Q18.2 36 17.4 35.2Q16.6 34.5 15.5 33.6L12.8 31.6Q9.4 29.1 7.7 26.5Q6.1 24.1 6.2 22ZM45.2 47.4Q43.7 49.1 42.3 49.1Q41.4 49.1 41.1 48.4Q41.5 47.8 41.5 46.6L41.5 46.3Q41.5 46.2 41.5 46.1Q40.6 45.1 40.6 43.9Q40.6 42.6 41.7 41.2Q41.4 40.5 41.4 39.7Q41.4 38.9 41.6 38.2Q41.8 37.5 42.2 37Q43 35.8 43.8 35.8Q44.5 35.8 44.9 36.5Q44.2 37.3 44.2 39Q44.2 40.7 44.6 41.9Q45.1 43.2 45.9 44.1Q47.6 46.1 50.4 46.1Q52.2 46.1 53.5 44.9Q54.9 43.7 54.9 41.5Q54.9 40 54.2 39.1Q53.2 37.6 51 36Q49.4 34.7 48.4 34.7Q47.4 34.7 46.2 35.6Q46.5 34.5 46.5 33.6Q46.5 33.4 46.1 33.1L45.4 32.4Q42.1 29 41.5 26.1Q41.2 25.1 41.2 23.5Q41.2 22 41.9 20.5Q42.6 18.9 43.8 17.8Q46.2 15.5 50 15.5Q52.4 15.5 54.3 16.3Q55.1 16.7 56.2 16.7Q56.6 16.7 56.9 16.6Q57.3 16.6 57.6 16.2Q57.8 15.8 57.8 15.5Q57.8 15.2 57.7 14.9Q57.9 14.9 58.1 14.9Q58.4 14.9 58.6 15.1Q58.9 15.2 59.2 15.6Q59.7 16.3 59.7 17.2Q59.7 18.1 59.2 18.5Q59.9 19.1 59.9 20.5Q59.9 21.8 59.1 22.7Q59.2 23.2 59.2 23.7Q59.2 24.1 59.1 24.5Q58.9 24.9 58.7 25.2Q58.1 25.9 57.6 25.9Q56.8 25.9 56.3 25.6Q56.6 24.8 56.6 23.8Q56.6 22.8 56.2 21.8Q55.8 20.8 55.1 20Q53.7 18.5 51.2 18.5Q49.7 18.5 48.7 19.5Q47.8 20.5 47.8 21.8Q47.8 22.9 48.3 23.6Q49.1 24.8 50.8 26L51.7 26.7Q52.5 27.2 52.8 27.2Q53 27.2 53.3 27.2Q53.6 27.1 53.9 27Q54.6 26.7 55.2 26.3L55 27.5Q54.9 28.1 54.9 28.3Q54.9 28.8 55.3 29.1Q58.8 32.5 60 34.8Q61.1 36.8 61.1 39.1Q61.1 41.4 60.4 43.1Q59.7 44.7 58.4 46Q55.5 48.9 50.9 48.9Q47.6 48.9 45.2 47.4ZM43.9 22Q43.2 22.3 43.2 23.7Q43.2 26.6 46.7 30.1L47.8 31.2Q48.4 31.8 48.3 32.1Q48.3 32.4 48.2 32.6Q48.2 32.8 48.1 33Q48.1 33.1 48 33.2Q48.7 32.8 49.1 32.8Q50 32.8 50.7 33.3Q54.4 35.8 55.7 37.8Q56.7 39.2 56.7 41.4Q56.7 42.2 56.6 42.7Q57.6 42 57.6 40.4Q57.6 38.9 57.3 38.1Q56.9 37.3 56.4 36.6Q55.9 36 55.1 35.2Q54.3 34.5 53.1 33.6L50.4 31.6Q47.1 29.1 45.3 26.5Q43.8 24.1 43.9 22Z"
    />
    <path
      fill="#e0a958"
      d="M40.3 26.9Q40.8 27.4 40.8 28.2Q40.8 28.9 40.2 29.5Q40.5 29.9 40.5 30.2Q40.5 30.5 40.4 30.7Q40.4 30.9 40.2 31Q40 31.2 39.8 31.3L39.2 31.6Q37.9 32.2 36.7 33.3Q36.3 33.7 36.1 34Q37.4 34.6 37.9 36.1Q38 36.6 38 37.6Q38 38.5 37.5 39.5Q36.9 40.5 36 41.3Q34 42.9 31.7 42.9Q27.8 42.9 25.6 40Q24.9 38.9 24.6 37.9Q24.3 36.8 24 36.5Q23.6 36.1 23.2 35.9Q24.1 35.3 24.4 34.5Q24.6 33.7 24.8 33.1Q25.1 32.6 25.5 32Q26.3 31 27.2 30.3Q25.5 29.6 25 27.9Q24.8 27.2 23.8 26.6Q24.8 26 25 25.2Q25.2 24.3 25.7 23.7Q26.3 23.1 27.1 22.7Q28.8 21.8 30.9 21.8Q31.5 21.8 32.1 21.9L32.9 22.1Q33.2 22.2 33.4 22.2Q33.7 22.2 34 22Q34.3 21.9 34.3 21.7Q34.7 21.9 34.7 22.5Q34.7 23.1 34.3 23.5Q34.5 23.9 34.5 24.4Q34.5 24.9 34.4 25.1Q34.3 25.4 34.1 25.6Q33.9 26 33.5 26Q33.1 26 33 25.8Q33.2 25.3 33.2 25Q33.2 24.6 33.1 24.4Q33 24.1 32.8 23.9Q32.4 23.4 31.9 23.4Q31.3 23.4 30.9 23.6Q30.5 23.7 30.2 24Q29.5 24.6 29.5 25.7L29.5 28.1Q29.5 29.2 30.1 29.5Q30.4 29.7 30.9 29.7Q31.5 29.7 31.9 29.2Q32.3 29.4 32.3 29.8Q32.3 30.2 32.2 30.4Q32.1 30.7 32 30.8Q31.7 31.2 31.2 31.5Q30.6 31.8 30.3 32.1Q30 32.3 29.7 32.7Q29.2 33.6 29.2 35.2L29.2 37.3Q29.2 39.2 30.2 40.2Q31 41 32.4 41Q33.4 41 34.6 40.2Q35.8 39.3 35.8 38.1Q35.8 37.1 35.3 36.7Q35.2 36.6 35 36.6Q34.8 36.6 34.7 36.7Q34.5 36.8 34.5 36.9Q34.4 37.1 34.4 37.4Q34.4 37.7 34.5 37.9Q34.3 38.6 33.5 38.2Q32.8 37.8 32.8 36.9Q32.8 35 35.3 31.4Q37.9 27.7 37.9 25.9Q37.9 24.9 37.2 24.3Q37.4 23.7 37.9 23.7Q38.4 23.7 38.8 23.9Q39.3 24.1 39.6 24.4Q40.5 25.2 40.5 26.2Q40.5 26.5 40.3 26.9ZM27.3 29Q27.3 28.8 27.2 28.6Q27.1 28.5 27 28.2Q26.9 27.6 26.9 26.7Q26.9 25.8 26.9 25.4Q27 25.1 27 24.8Q27.1 24.5 27.2 24.3L27.3 23.9Q27 24 26.6 24.4Q26.3 24.8 26.2 25.3Q26.1 25.7 26.1 25.9Q26 26.1 25.9 26.2Q25.7 26.4 25.2 26.6Q25.6 26.7 25.8 26.9Q26.1 27.2 26.2 27.7Q26.3 28.3 26.6 28.6Q27 28.9 27.3 29ZM35.4 33.3Q37.1 31.7 37.5 31.2Q39.3 29.3 39.3 28.1Q39.3 27.6 38.9 27.2Q38.6 28.7 37.2 30.8ZM27 39.9Q26.6 38.9 26.5 37.6Q26.3 36.4 26.3 35.8Q26.3 35.2 26.3 34.6Q26.4 33.9 26.5 33.4Q26.7 32.5 26.8 32Q26.1 32.1 25.6 34.6Q25.5 35.1 25.2 35.4Q24.9 35.6 24.6 35.7Q25.2 36 25.5 36.8Q25.5 37.1 25.6 37.6Q25.7 38 25.9 38.5Q26.1 39 26.3 39.3Q26.7 39.8 27 39.9Z"
    />
  </svg>
);
