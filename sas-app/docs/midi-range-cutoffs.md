# MIDI Range Cutoffs by Role

## Overview

The preset system uses compound categories in the format `{instrument}-{range}` (e.g., `basses-low`, `leads-hi`).
Range is determined by analyzing generated MIDI notes against role-specific cutoffs.

**Total Categories: 47**
- 22 split instruments × 2 ranges = 44 compound categories
- 3 non-split percussion: kicks, snares, hats

## Transition Notes (Low → High)

| Role         | Cutoff Note | MIDI # | Low Range       | High Range      |
|--------------|-------------|--------|-----------------|-----------------|
| basses       | F2          | 41     | E1-E2 (28-40)   | F2-G3 (42-55)   |
| drones       | C3          | 48     | C2-B2 (36-47)   | C3-C4 (48-60)   |
| atmospheres  | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| brass        | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| fx           | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| guitars      | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| keys         | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| organs       | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| percussion   | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| plucks       | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| rhythms      | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| sequences    | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| soundscapes  | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| strings      | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| synths       | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| vocals       | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| winds        | C4          | 60     | C3-B3 (48-59)   | C4-C5 (60-72)   |
| pads         | F#4         | 66     | C3-F4 (48-65)   | F#4-C6 (66-84)  |
| arps         | F#4         | 66     | C3-F4 (48-65)   | F#4-C6 (66-84)  |
| bells        | C5          | 72     | C4-B4 (60-71)   | C5-C6 (72-84)   |
| mallets      | C5          | 72     | C4-B4 (60-71)   | C5-C6 (72-84)   |
| leads        | F#5         | 78     | C4-F5 (60-77)   | F#5-C7 (78-96)  |

## Quick Summary

```
Role         Cutoff
----         ------
basses       F2 (41)   - lowest cutoff for bass instruments
drones       C3 (48)
[default]    C4 (60)   - most instruments use this cutoff
pads         F#4 (66)
arps         F#4 (66)
bells        C5 (72)
mallets      C5 (72)
leads        F#5 (78)  - highest cutoff for bright lead lines
```

## Non-Split Categories

These categories do NOT have hi/low variants:
- **kicks** - Kick drum patterns (always singular)
- **snares** - Snare drum patterns (always singular)
- **hats** - Hi-hat patterns (always singular)

## InstrumentType to Role Mapping

When the system classifies an instrument from a prompt, it uses singular InstrumentType names
(e.g., 'bass', 'lead'). These are mapped to plural role names for preset category lookup:

| InstrumentType | Role (Category Base) |
|----------------|---------------------|
| bass           | basses              |
| lead           | leads               |
| arp            | arps                |
| pads           | pads                |
| bells          | bells               |
| brass          | brass               |
| winds          | winds               |
| strings        | strings             |
| plucked        | plucks              |
| keys           | keys                |
| drums          | percussion          |
| perc           | percussion          |
| kicks          | kicks (non-split)   |
| snares         | snares (non-split)  |
| hats           | hats (non-split)    |
| atmospheres    | atmospheres         |
| fx             | fx                  |
| vocals         | vocals              |
| unclassified   | synths (fallback)   |

## Complete Category List (47 total)

### Split Categories (44)

```
arps-low, arps-hi
atmospheres-low, atmospheres-hi
basses-low, basses-hi
bells-low, bells-hi
brass-low, brass-hi
drones-low, drones-hi
fx-low, fx-hi
guitars-low, guitars-hi
keys-low, keys-hi
leads-low, leads-hi
mallets-low, mallets-hi
organs-low, organs-hi
pads-low, pads-hi
percussion-low, percussion-hi
plucks-low, plucks-hi
rhythms-low, rhythms-hi
sequences-low, sequences-hi
soundscapes-low, soundscapes-hi
strings-low, strings-hi
synths-low, synths-hi
vocals-low, vocals-hi
winds-low, winds-hi
```

### Non-Split Categories (3)

```
kicks
snares
hats
```

## MIDI Note Reference

```
         C    C#   D    D#   E    F    F#   G    G#   A    A#   B
Oct 1:   24   25   26   27   28   29   30   31   32   33   34   35
Oct 2:   36   37   38   39   40   41   42   43   44   45   46   47
Oct 3:   48   49   50   51   52   53   54   55   56   57   58   59
Oct 4:   60   61   62   63   64   65   66   67   68   69   70   71
Oct 5:   72   73   74   75   76   77   78   79   80   81   82   83
Oct 6:   84   85   86   87   88   89   90   91   92   93   94   95
```

## How Range is Determined

1. Extract all MIDI note pitches from generated content
2. Look up the cutoff for the instrument role
3. Count notes below vs at/above the cutoff
4. Majority wins; ties default to 'low' (more conservative/grounded sound)

Example:
- Role: basses (cutoff 41 = F2)
- Notes: [38, 40, 42, 45] → 2 low, 2 hi → tie → 'low'
- Result: `basses-low`
