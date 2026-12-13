/**
 * Sample category guessing (S-010): the legacy ingest patterns are unchanged,
 * and a whole-word drum/perc vocabulary catches the drum loops they missed.
 *
 * The corpus is the 135 real Splice/Ableton drum-loop paths from Steve's album
 * bounces (`~/Desktop/SignalsAndSorcery-SpliceBounces/<bpm>-<project>/loops/
 * <scene>/*.wav`, 2026-09-26), as strings only — no audio is read. Before
 * S-010, 110 categorised (all drums) and 25 came out uncategorised.
 */
import * as path from 'path';

import {
  basenameWords,
  guessCategoryFromPath,
} from '../sample-category';

const ROOT = '/Users/artist/Desktop/SignalsAndSorcery-SpliceBounces/';

const SPLICE_LOOPS: readonly string[] = [
  '089-yapyap/loops/16 bars/CAP_85_drum_loop_lofi_clouds_no_kick_89bpm.wav',
  '089-yapyap/loops/16 bars/RARE_brushes_on_calabash_85_loop5_89bpm.wav',
  '089-yapyap/loops/c-minor/de_bt85_percussion2_89bpm.wav',
  '089-yapyap/loops/c-minor/SM_BSS_85_percussion_smoke_89bpm.wav',
  '089-yapyap/loops/minor-ea/85_Percsussion_TL_26_89bpm.wav',
  '089-yapyap/loops/minor-ea/cm_drum_85_bliss_perc_89bpm.wav',
  '089-yapyap/loops/minor-ea/SC_HHD_85_drum_perc_loop_march_snare_89bpm.wav',
  '090-boomfap/loops/16-bars/JP_ET_drum_loop_water_bottle_percussion_close_wet_110_90bpm.wav',
  '090-boomfap/loops/16-bars/nw_RCS01_90_drums_full_loop_neosoul_posion_spring_90bpm.wav',
  '090-boomfap/loops/big-bass/BB3_90_drum_break_chewtoy_90bpm.wav',
  '090-boomfap/loops/big-bass/dhh2_drum_loop_knock_full_90_90bpm.wav',
  '090-boomfap/loops/electro/91V_FRNB_89_drum_loop_slap_yo_face_90bpm.wav',
  '090-boomfap/loops/electro/NW_SF_90_drum_loop_memoir_full_90bpm.wav',
  '092-beyond92/loops/92-16bars/DBK_NY3_91_perc_cymbals_loop_hustlers_anthem_Cmin_92bpm.wav',
  '092-beyond92/loops/92-16bars/srs_prc90_skunktins_92bpm.wav',
  '092-beyond92/loops/electro-16/DSC_LTT_95_drum_stack_getdown_92bpm.wav',
  '092-beyond92/loops/electro-16/RARE_Zilcymbals_texture_weapon_percs_92_loop3_92bpm.wav',
  '092-beyond92/loops/hard-ease/pc_drum_loop_jessie_percussion_90_92bpm.wav',
  '092-beyond92/loops/hard-ease/RARE_percussion_talkingdrum_blackpantherr_drum_92_loop5_92bpm.wav',
  '094-fuckyak/loops/8-bars/fps_drum_100_starve_snap_94_000bpm.wav',
  '094-fuckyak/loops/8-bars/xpfp_drum_100_entrol_perc_94_000bpm.wav',
  '094-fuckyak/loops/cminor/EXB_90_Sensory_Minimal_Flow_94_000bpm.wav',
  '094-fuckyak/loops/cminor/FPV3_Kit2_Percussion_A#m_90bpm_94_000bpm.wav',
  '094-fuckyak/loops/hard-af/de2_drm90_twostep_prc_94_000bpm.wav',
  '094-fuckyak/loops/hard-af/SO_DD_90_drum_loop_full_nugget_tambo_rototoms_94_000bpm.wav',
  '104-the-endless-stair/loops/acoustic-depart/DSC_HWD_100_drum_loop_flash_tight_104bpm.wav',
  '104-the-endless-stair/loops/acoustic-depart/ORBIT_Drum_Loop_Perc_Acoustic_Depart_100_104bpm.wav',
  '104-the-endless-stair/loops/dark-min/fps_drum_100_shack_perc_104bpm.wav',
  '104-the-endless-stair/loops/dark-min/xpfp_drum_100_entrol_perc_104bpm.wav',
  '104-the-endless-stair/loops/melodic-8bars/DSC_LTT_100_drum_stack_joy_104bpm.wav',
  '104-the-endless-stair/loops/melodic-8bars/OLIVER_hat_drum_loop_ride_clap_109_104bpm.wav',
  '105-midmids/loops/ab-major/EXA_110_Sensory_Industrial_Syncopate_105bpm.wav',
  '105-midmids/loops/ab-major/SNS_MI_100_perc_loop_caffeine_105bpm.wav',
  '105-midmids/loops/arps-gone-wild/DSC_EID_110_percussion_loop_claps_live_105bpm.wav',
  '105-midmids/loops/arps-gone-wild/DSC_LTP_110_drum_loop_drumnpercs_dancefloor_105bpm.wav',
  '105-midmids/loops/majick/DSC_MPL_100_drum_loop_sunrise_radio_105bpm.wav',
  '105-midmids/loops/majick/OLIVER_110_percussion_loop_boogie_boy_electro_tom_G_105bpm.wav',
  '110-riff-daddy/loops/1970-electro/OLIVER_110_clap_loop_disco_wet_110bpm.wav',
  '110-riff-daddy/loops/1970-electro/SO_AIR_110_top_loop_coro_110bpm.wav',
  '110-riff-daddy/loops/giorimi/FUTURE_TIMES_drum_loop_gated_rides_105_110bpm.wav',
  '110-riff-daddy/loops/giorimi/TS_DARK_CHILL_105_drum_loop_stripped_percussion_song_2_110bpm.wav',
  '110-riff-daddy/loops/italian/at_drum_loop_enter_percussion_110_110bpm.wav',
  '110-riff-daddy/loops/italian/SSL_115_perc_loop_small_lense_110bpm.wav',
  '110-SecondRain/loops/agressive/BFTF_-_105_-_Ride_Loop_02_110_000bpm.wav',
  '110-SecondRain/loops/agressive/NH_IAP_115_drum_clairo_110_000bpm.wav',
  '110-SecondRain/loops/dark-chi/RARE_percussion_Sticks_metals_hihat_drums_111_loop_110_000bpm [2026-09-25 202910].wav',
  '110-SecondRain/loops/dark-chi/SKALP_top_loop_congas_funk_115_110_000bpm.wav',
  '110-SecondRain/loops/vibey/DSC_UTI_110_drum_loop_exuberance_dry_110_000bpm.wav',
  '110-SecondRain/loops/vibey/RARE_percussion_sticks_metals_hihats_111_loop3_110_000bpm.wav',
  '120-signal-to-wub/loops/140-bass/fgdk_drum_loop_pots_percussion_120_120bpm.wav',
  '120-signal-to-wub/loops/140-bass/FSS_ODHE_120_drum_percussion_loop_court_120bpm.wav',
  '120-signal-to-wub/loops/ab-maj/lp_ind125_guaguanco_120bpm.wav',
  '120-signal-to-wub/loops/ab-maj/RO_043_JerryCansCJNCGroove8_4-4_125bpm_L05_T02_Dry_120bpm.wav',
  '120-signal-to-wub/loops/f-minor/BOS_NR_123_Kit_Loop_NyamaChoma_Drums_Percussion_120bpm.wav',
  '120-signal-to-wub/loops/f-minor/lp_ens125_songo3_2_120bpm.wav',
  '124-one-two-four/loops/disco-wi/DD_BWSB_127_drum_groove_simple_rock_ride_groove_124_000bpm.wav',
  '124-one-two-four/loops/disco-wi/KVIP_Fngr_Cyms_D_120_02_124_000bpm.wav',
  '124-one-two-four/loops/g-minor/CO_CD_130_drum_perc_loop_raven_124_000bpm.wav',
  '124-one-two-four/loops/g-minor/jc_sr_130_drum_loop_lonely_ride_1_124_000bpm.wav',
  '124-one-two-four/loops/the-big-16/DSC_VNG_130_drum_loop_hot_saturated_124_000bpm.wav',
  '124-one-two-four/loops/the-big-16/TS_COLOSSUS_130_arcturus_fuller_124_000bpm.wav',
  '126-technology-house/loops/dark-fun/TL_Loops_Percussion_Top_Brushes_05_120_126_000bpm.wav',
  '126-technology-house/loops/dark-fun/ZEN_SONI_122_drum_perc_loop_yame_126_000bpm.wav',
  '126-technology-house/loops/funky-ho/TL_Loops_Percussion_Top_Brushes_03_120_126_000bpm.wav',
  '126-technology-house/loops/funky-ho/TS_AB_120_ride_breakbeat_bell_latin_126_000bpm.wav',
  '126-technology-house/loops/minor-an/Bpm120_Strobe_03_126_000bpm.wav',
  '126-technology-house/loops/minor-an/DSC_TPQ_120_drum_loop_nightout_fat_126_000bpm.wav',
  '128-e-house/loops/e-minor/DD_BWSB_127_drum_groove_sparse_rock_groove_128bpm.wav',
  '128-e-house/loops/e-minor/lp_ens125_calypso_3_128bpm.wav',
  '128-e-house/loops/euphoric/jc_sr_130_drum_loop_lonely_ride_2_128bpm.wav',
  '128-e-house/loops/euphoric/TS_RS_125_drum_forest_groove_beat_128bpm.wav',
  '128-e-house/loops/minimal/RARE_Cajon_handy_snare_132_loop3_128bpm.wav',
  '128-e-house/loops/minimal/tp_ukf_130_drum_loop_alienskank_fx_dubby_2_128bpm [2026-09-25 205428].wav',
  '138-assyd/loops/16-bar-d/DSC__130_drum_loop_drumsclaps_silver_dry_138_000bpm.wav',
  '138-assyd/loops/16-bar-d/SS_SL_138_drum_loop_cerise_138_000bpm [2026-09-26 082014].wav',
  '138-assyd/loops/a-flat-m/jc_sr_130_drum_loop_lonely_ride_2_138_000bpm.wav',
  '138-assyd/loops/acid-tec/SO_DUB_130_hh_loop_16ths_up_138_000bpm.wav',
  '138-assyd/loops/acid-tec/TS_NF_130_drum_snare_skip_funk_138_000bpm [2026-09-26 082101].wav',
  '138-sci-trance/loops/16-bars/MEDASIN_percussion_fx_loop_transition_tanztheater_130_138_000bpm.wav',
  '138-sci-trance/loops/16-bars/tabla_loop_130bpm_1_22_138_000bpm.wav',
  '138-sci-trance/loops/8-bar-ri/017_a__Zenhiser_KFTB01_136_bpm_138_000bpm.wav',
  '138-sci-trance/loops/8-bar-ri/ukg_drm130_cookie_snrprc_138_000bpm.wav',
  '138-sci-trance/loops/dark-psy/CIEL_percussion_loop_pony_steps_136_138_000bpm.wav',
  '138-sci-trance/loops/dark-psy/TRKTRN_MC_130_kit_loop_massacre_drums_perc_Dmin_138_000bpm.wav',
  '140-deep-dark-and-delusional/loops/140-dubs/FL_TML2_140_Drum_Full_Zeta_140_000bpm.wav',
  '140-deep-dark-and-delusional/loops/140-dubs/TS_OD_140_drum_perc_train_crash_140_000bpm.wav',
  '140-deep-dark-and-delusional/loops/a-dubstep-16/007_-_Drum_Beat_140bpm_G_-_DDH_Zenhiser_140_000bpm.wav',
  '140-deep-dark-and-delusional/loops/a-dubstep-16/RARE_percussion_Hybridmetals_Sizzle_texture_HH_140_loop11_140_000bpm.wav',
  '140-deep-dark-and-delusional/loops/d-minor-8/Lev2_Drumloop_140_12_KS_140_000bpm [2026-09-26 082712].wav',
  '140-deep-dark-and-delusional/loops/d-minor-8/RARE_percussion_cajon_drum_snare_bass_140_loop6_140_000bpm.wav',
  '140-one-four-tee/loops/d-minor-16/FL_UFO_Drum_Loop_26_130_Full_140_000bpm.wav',
  '140-one-four-tee/loops/d-minor-16/ud_drm140_gremlins_top_140_000bpm.wav',
  '140-one-four-tee/loops/dark-dub/DS_KTB_140_drum_full_dorian_140_000bpm.wav',
  '140-one-four-tee/loops/dark-dub/RKU_EDV_140_Top_Loop_Stay_In_Love_140_000bpm.wav',
  '140-one-four-tee/loops/old-clocks/OS_OTK_140_Drum_Loop_1__Tops__140_000bpm [2026-09-26 083039].wav',
  '140-one-four-tee/loops/old-clocks/PMSH3_Full_Drum_Loop_140_02_140_000bpm.wav',
  '150-brostep/loops/bro-step/OS_ASAP_150_drum_loop_drift_150bpm.wav',
  '150-brostep/loops/bro-step/RARE_percussion_talkingdrum_blackpanther_africa_drum_150_loop7_150bpm.wav',
  '150-brostep/loops/f-minor/PMWT2_Kick_&_Snare_Loop_150_Stretch_150bpm.wav',
  '150-brostep/loops/f-minor/RARE_percussion_talkingdrum_blackpantherr_drum_150_loop3_150bpm.wav',
  '150-brostep/loops/half-tim-8bars/OS_DPS_150_drum_loop_seven_150bpm.wav',
  '150-brostep/loops/half-tim-8bars/RARE_percussion_UDU_drum_africa_150_loop13_150bpm.wav',
  '150-platform-one/loops/ab_maj-16b/LEX_MY_150_Drum_Loop_Kick_Snare_Minos_150bpm.wav',
  '150-platform-one/loops/ab_maj-16b/RARE_percussion_bongo_reggae_drum_loop3_150_150bpm.wav',
  '150-platform-one/loops/f-minor-8/AU_CBM_150_kick_snare_loop_golden_150bpm_-6steps.wav',
  '150-platform-one/loops/f-minor-8/DD_BNB_150_drums_loop_funk_kick_snare_hats_percussion_groove_150bpm.wav',
  '150-platform-one/loops/hard-dub/FL_150_BPM_Kit_01_Kick_Snare_Em_150bpm_1steps.wav',
  '150-platform-one/loops/hard-dub/FL_AS_KIT01_150_Snap_150bpm_-1steps.wav',
  '150-platform-one/loops/hard-dub/RARE_percussion_Akete_reggae_bongo_drum_150_loop3_150bpm.wav',
  '164-Nocturnals/loops/agressive/PMHJ_Kick_&_Snare_Loop_174_Clipz_164bpm.wav',
  '164-Nocturnals/loops/agressive/TSP_ILL_174_drum_woodshop_break_alt2_percussion_164bpm [2026-09-26 083832].wav',
  '164-Nocturnals/loops/eb-maj/BOS_MDNB_174_Drum_Full_Loop_Bed_164bpm.wav',
  '164-Nocturnals/loops/eb-maj/TSP_TJDV2_174_drum_layered_break_sandbreak_164bpm.wav',
  '164-Nocturnals/loops/hard-164/KPD_Perc_Loop_19_174_164bpm.wav',
  '164-Nocturnals/loops/hard-164/KSHMR_sok5_164_kick_snare_pop_dont_go_164bpm.wav',
  '164-slow-dark-dnb/loops/agressive/SHS_MRO_172_perc_think_fills_164bpm.wav',
  '164-slow-dark-dnb/loops/agressive/tp_ju_174_drum_loop_live_kick_164bpm.wav',
  '164-slow-dark-dnb/loops/agressive/VSN_NOISIA_V3_172_drum_loop_maffe_snare_jungle_164bpm [2026-09-26 084120].wav',
  '164-slow-dark-dnb/loops/emotions/NH_DRP_170_kick_snare_candles_164bpm.wav',
  '164-slow-dark-dnb/loops/emotions/TS_IRONWORKS_168_drum_loop_tops_dnb_solid_2_164bpm [2026-09-26 084031].wav',
  '164-slow-dark-dnb/loops/verse-16/KSHMR_sok5_174_kick_snare_dnb_movin_164bpm.wav',
  '164-slow-dark-dnb/loops/verse-16/TS_VDNB_170_top_ride_crossstick_finish_164bpm.wav',
  '170-one-six-six/loops/179-8bar-o/TS_VDNB_170_drum_two_step_170bpm.wav',
  '170-one-six-six/loops/179-8bar-o/TSP_ENEI_174_drum_ninja_percussion_170bpm.wav',
  '170-one-six-six/loops/d-minor/RO_066_OpenKitSplayedSticks_4-4_168bpm_L05_T02_Dry_170bpm.wav',
  '170-one-six-six/loops/d-minor/STCR2_KP_175_Kick_Snare_Project_170bpm.wav',
  '170-one-six-six/loops/dnb-16/OS_TL_160_Perc_Loop_17_170bpm.wav',
  '170-one-six-six/loops/dnb-16/PMHJ_Kick_&_Snare_Loop_174_Hazard_170bpm [2026-09-26 084701].wav',
  '170-one-six-six/loops/dnb-16/PMHJ_Kick_&_Snare_Loop_174_Hazard_170bpm [2026-09-26 084709].wav',
  '174-dark174-jul27/loops/16-bar-p/Drums_-_Perc_174bpm.wav',
  '174-dark174-jul27/loops/16-bar-p/FL_UKT_170_Drum_Stripped_Vindictive_174bpm.wav',
  '174-dark174-jul27/loops/heavy-dr/SO_TL_175_perc_runnin_tambo_gospel_174bpm.wav',
  '174-dark174-jul27/loops/heavy-dr/STCR2_KP_175_Dreamlight_Drums_Kick_Snare_174bpm.wav',
  '174-dark174-jul27/loops/progress/ELX_TJ_percussion_revere_fill_172_174bpm.wav',
  '174-dark174-jul27/loops/progress/OS_RFL_174_Drum_Loop_11__Kick:Snare__174bpm.wav',
];

/** The pre-S-010 `guessCategoryFromPath`, verbatim — the no-regression oracle. */
function legacyGuess(filePath: string): string | null {
  const lowerPath = filePath.toLowerCase();
  const filename = path.basename(lowerPath);
  const categoryPatterns: Array<{ pattern: RegExp; category: string }> = [
    { pattern: /drum|kick|snare|hat|hihat|hi-hat|clap|perc/i, category: 'drums' },
    { pattern: /bass|sub|808/i, category: 'bass' },
    { pattern: /synth|lead|pad|arp/i, category: 'synth' },
    { pattern: /vocal|voice|vox/i, category: 'vocal' },
    { pattern: /fx|effect|riser|sweep|impact/i, category: 'fx' },
    { pattern: /perc|shaker|tamb/i, category: 'perc' },
    { pattern: /key|piano|organ|rhodes/i, category: 'keys' },
    { pattern: /guitar|gtr/i, category: 'guitar' },
  ];
  for (const { pattern, category } of categoryPatterns) {
    if (pattern.test(filename) || pattern.test(lowerPath)) return category;
  }
  return null;
}

/** The 25 loops the legacy patterns missed, and what the S-010 vocabulary makes of them. */
const PREVIOUSLY_UNCATEGORISED: Record<string, string | null> = {
  'RARE_brushes_on_calabash_85_loop5_89bpm.wav': 'drums', // brushes
  'srs_prc90_skunktins_92bpm.wav': 'perc', // prc
  'de2_drm90_twostep_prc_94_000bpm.wav': 'drums', // drm (before prc)
  'SO_AIR_110_top_loop_coro_110bpm.wav': 'drums', // top
  'BFTF_-_105_-_Ride_Loop_02_110_000bpm.wav': 'drums', // ride
  'SKALP_top_loop_congas_funk_115_110_000bpm.wav': 'drums', // top (kit words before hand perc)
  'lp_ind125_guaguanco_120bpm.wav': 'perc', // guaguanco
  'RO_043_JerryCansCJNCGroove8_4-4_125bpm_L05_T02_Dry_120bpm.wav': 'drums', // groove (camelCase)
  'lp_ens125_songo3_2_120bpm.wav': 'perc', // songo
  'KVIP_Fngr_Cyms_D_120_02_124_000bpm.wav': 'drums', // cyms
  'TS_AB_120_ride_breakbeat_bell_latin_126_000bpm.wav': 'drums', // ride / breakbeat
  'lp_ens125_calypso_3_128bpm.wav': 'perc', // calypso
  'SO_DUB_130_hh_loop_16ths_up_138_000bpm.wav': 'drums', // hh
  'tabla_loop_130bpm_1_22_138_000bpm.wav': 'perc', // tabla
  'ukg_drm130_cookie_snrprc_138_000bpm.wav': 'drums', // drm
  'ud_drm140_gremlins_top_140_000bpm.wav': 'drums', // drm / top
  'RKU_EDV_140_Top_Loop_Stay_In_Love_140_000bpm.wav': 'drums', // top
  'FL_AS_KIT01_150_Snap_150bpm_-1steps.wav': 'drums', // kit / snap
  'TS_VDNB_170_top_ride_crossstick_finish_164bpm.wav': 'drums', // top / ride / crossstick
  'RO_066_OpenKitSplayedSticks_4-4_168bpm_L05_T02_Dry_170bpm.wav': 'drums', // kit / sticks (camelCase)
  // No drum or percussion word in the name at all — left uncategorised
  // (flagged to sas-mgmt; the waveform reads them all as percussive).
  'EXB_90_Sensory_Minimal_Flow_94_000bpm.wav': null,
  'EXA_110_Sensory_Industrial_Syncopate_105bpm.wav': null,
  'TS_COLOSSUS_130_arcturus_fuller_124_000bpm.wav': null,
  'Bpm120_Strobe_03_126_000bpm.wav': null,
  '017_a__Zenhiser_KFTB01_136_bpm_138_000bpm.wav': null,
};

describe('guessCategoryFromPath — the 135 Splice drum loops', () => {
  it('has the full corpus', () => {
    expect(SPLICE_LOOPS).toHaveLength(135);
    expect(new Set(SPLICE_LOOPS).size).toBe(135);
  });

  it('legacy baseline: 110 drums, 25 uncategorised', () => {
    const legacy = SPLICE_LOOPS.map((rel: string): string | null => legacyGuess(ROOT + rel));
    expect(legacy.filter((c: string | null): boolean => c === 'drums')).toHaveLength(110);
    expect(legacy.filter((c: string | null): boolean => c === null)).toHaveLength(25);
    const missed = SPLICE_LOOPS.filter((rel: string): boolean => legacyGuess(ROOT + rel) === null)
      .map((rel: string): string => path.basename(rel))
      .sort();
    expect(missed).toEqual(Object.keys(PREVIOUSLY_UNCATEGORISED).sort());
  });

  it('never changes a path the legacy patterns categorised', () => {
    for (const rel of SPLICE_LOOPS) {
      const before = legacyGuess(ROOT + rel);
      if (before !== null) expect({ rel, now: guessCategoryFromPath(ROOT + rel) }).toEqual({ rel, now: before });
    }
  });

  it('categorises the 25 legacy misses by their words', () => {
    for (const rel of SPLICE_LOOPS) {
      const base = path.basename(rel);
      if (!(base in PREVIOUSLY_UNCATEGORISED)) continue;
      expect({ base, now: guessCategoryFromPath(ROOT + rel) }).toEqual({
        base,
        now: PREVIOUSLY_UNCATEGORISED[base],
      });
    }
  });

  it('result over the corpus: 125 drums, 5 perc, 5 uncategorised', () => {
    const counts: Record<string, number> = {};
    for (const rel of SPLICE_LOOPS) {
      const key = String(guessCategoryFromPath(ROOT + rel));
      counts[key] = (counts[key] ?? 0) + 1;
    }
    expect(counts).toEqual({ drums: 125, perc: 5, null: 5 });
  });
});

describe('guessCategoryFromPath — the vocabulary matches whole words only', () => {
  it.each([
    ['/Users/me/Desktop/pack/Warm_Glass_C.wav', null], // "desktop" is not "top"
    ['/lib/Kitchen_Sink_Ambience.wav', null], // "kitchen" is not "kit"
    ['/lib/Override_Tone_01.wav', null], // "override" is not "ride"
    ['/lib/snapshot_texture.wav', null], // "snapshot" is not "snap"
    ['/lib/joystick_blips.wav', null], // "joystick" is not "stick"
    ['/lib/Top_Loop_Kits/untitled_03.wav', null], // directory words never count
    ['/lib/TopLoop_05.wav', 'drums'], // camelCase splits
    ['/lib/conga_groove.wav', 'drums'], // kit words before hand-percussion words
    ['/lib/bongo_loop_120.wav', 'perc'],
  ])('%s → %s', (filePath: string, expected: string | null) => {
    expect(guessCategoryFromPath(filePath)).toBe(expected);
  });

  it('keeps the legacy precedence ahead of the vocabulary (instrument words win)', () => {
    expect(guessCategoryFromPath('/lib/bass_groove_01.wav')).toBe('bass');
    expect(guessCategoryFromPath('/lib/top_line_piano.wav')).toBe('keys');
    expect(guessCategoryFromPath('/lib/ride_the_synth.wav')).toBe('synth');
    expect(guessCategoryFromPath('/lib/shaker_loop.wav')).toBe('perc');
    expect(guessCategoryFromPath('/lib/riser_top.wav')).toBe('fx');
  });

  it('splits camelCase, acronyms, digits and punctuation into words', () => {
    expect(basenameWords('/x/RO_066_OpenKitSplayedSticks_4-4_168bpm.wav')).toEqual([
      'ro', 'open', 'kit', 'splayed', 'sticks', 'bpm',
    ]);
    expect(basenameWords('/x/JerryCansCJNCGroove8.wav')).toEqual(['jerry', 'cans', 'cjnc', 'groove']);
    expect(basenameWords('/x/srs_prc90_skunktins.aif')).toEqual(['srs', 'prc', 'skunktins']);
  });
});
