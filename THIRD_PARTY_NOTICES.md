# Third-Party Notices

Signals & Sorcery Studio is licensed under [GPL-3.0-only](LICENSE). It builds on
the third-party components below. Each component remains under its own
license; this file is the index, and full texts live with the vendored
sources where noted.

## Native components

| Component | Used by | License | Source location |
|---|---|---|---|
| [demucs.cpp](https://github.com/sevagh/demucs.cpp) | sas-stem-splitter | MIT | pinned submodule `sas-stem-splitter/third_party/demucs.cpp` |
| [Eigen](https://eigen.tuxfamily.org) | sas-stem-splitter (via demucs.cpp) | MPL-2.0 | Pinned nested gitlink at [`vendor/eigen`](https://github.com/sevagh/demucs.cpp/tree/f1206e9adeea103aef4a636b9e62297cf1f8e34e/vendor) |
| [libsamplerate](https://github.com/libsndfile/libsamplerate) | sas-stem-splitter | BSD-2-Clause | [Vendored license](sas-stem-splitter/third_party/libsamplerate/COPYING) |
| [dr_wav / dr_libs](https://github.com/mackron/dr_libs) | sas-stem-splitter | Public domain / MIT-0 dual (license text inline in headers) | [dr_wav.h](sas-stem-splitter/third_party/dr_libs/dr_wav.h) and [dr_flac.h](sas-stem-splitter/third_party/dr_libs/dr_flac.h) |
| [minimp3](https://github.com/lieff/minimp3) | sas-stem-splitter | CC0 | [Vendored minimp3 headers](sas-stem-splitter/third_party/minimp3/) |
| [stb_vorbis](https://github.com/nothings/stb) | sas-stem-splitter | Public domain / MIT dual | [Vendored source](sas-stem-splitter/third_party/stb/stb_vorbis.c) |
| [nlohmann/json](https://github.com/nlohmann/json) | sas-stem-splitter | MIT | Fetched at `v3.11.3` by [CMakeLists.txt](sas-stem-splitter/CMakeLists.txt) |
| [simulacrum-synth (`simulacrum-core`)](https://github.com/signalsandsorcery/simulacrum-synth/tree/8b76de22bf78dfe6dfd7d9f104ef3550c1b3bf27) | sas-core (built-in desktop default synthesizer) | MIT | First-party pure Rust polyphonic/monophonic wavetable, PolyBLEP VA, and 4-operator FM synthesizer (`8b76de22`) compiled directly into `sas-core` |
| [Grimoire Audio Engine (`grimoire-daw-engine`)](https://github.com/signalsandsorcery/grimoire-daw-engine) | sas-core / sas-app Web & Desktop audio engine foundation | MIT | First-party MIT Rust DAW & Web Audio toolkit (`runecraft-audio-core`, `orrery-musical-time`, `summoner-plugin-host`, `aethergate-audio-platform`, `leyline-audio-graph`, `cantrips-audio-dsp`, `scriptorium-audio-media`, `tapestry-session-model`, `procession-timeline-engine`, `grimoire-daw-engine`, `familiar-plugin-sdk`, `glyphwork-audio-ui`) |

The Rust audio tool comes from [sas-native-tools](sas-native-tools/), under the [MIT licence](sas-native-tools/LICENSE). Its
dependency versions are recorded in [the workspace lockfile](sas-native-tools/Cargo.lock). It reads FLAC with
[scriptorium-flac](https://github.com/signalsandsorcery/scriptorium-audio-media) (MIT), and the browser build reads WAV and AIFF
with scriptorium-codec from the same repository. It finds onsets and the key with
[cantrips](https://github.com/signalsandsorcery/cantrips-audio-dsp) (MIT), which brings
[libm](https://github.com/rust-lang/compiler-builtins) (MIT). It measures the scenes of a song with
[runepact-mir](https://github.com/signalsandsorcery/runepact-contract) (MIT).
Engine components retain the licence and notices in their respective source repositories.

## FFmpeg pins for separately staged platform packages

| Component | Used by | License | Source |
|---|---|---|---|
| [FFmpeg](https://ffmpeg.org) 9.1, macOS arm64 static build | sas-app `process_audio` compress (`acompressor`, D-868) | **GPL-3.0-or-later** (built with `--enable-gpl --enable-version3`) | [Martin Riedl's FFmpeg build server](https://ffmpeg.martin-riedl.de/), release `1795207104_9.1`; build scripts at [git.martin-riedl.de/ffmpeg/build-script](https://git.martin-riedl.de/ffmpeg/build-script). Pinned by SHA-256 in [the FFmpeg pin manifest](sas-app/scripts/ffmpeg-pins.json) |
| [FFmpeg](https://ffmpeg.org) n9.1-7-gb19b76de55, Linux x64 and Windows x64 static LGPL builds | same | LGPL-3.0-or-later | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) release `autobuild-2026-12-03-12-48` (its `LICENSE.txt` ships in the archive). Pinned by SHA-256 in [the FFmpeg pin manifest](sas-app/scripts/ffmpeg-pins.json) |

FFmpeg's corresponding source is the FFmpeg release named above (https://ffmpeg.org/download.html) plus each builder's
public build scripts; the app runs the unmodified binary as a separate process.

**GPL-3.0 §6 corresponding-source notice (macOS arm64 static build):**
The macOS arm64 package bundles an unmodified static build of FFmpeg 9.1 compiled with `--enable-gpl --enable-version3`
(release `1795207104_9.1` from https://ffmpeg.martin-riedl.de/, built via https://git.martin-riedl.de/ffmpeg/build-script).
Complete corresponding source, configure flags, and builder scripts are available from those upstream archives and from
the project maintainers on written request (per GPL-3.0 §6(b), valid for at least three years following distribution).
Exact binary SHA-256 pins are recorded in [`sas-app/scripts/ffmpeg-pins.json`](sas-app/scripts/ffmpeg-pins.json).

## Models and data

| Asset | Used by | License / status |
|---|---|---|
| `htdemucs_ft` and `htdemucs` model weights (GGML conversions) | Stem separation requires separately supplied weights. This source snapshot omits the four fine-tuned conversions. | [Demucs source code](https://github.com/facebookresearch/demucs) is MIT-licensed. The [upstream maintainer states](https://github.com/facebookresearch/demucs/issues/327#issuecomment-1134828611) that the pre-trained weights fall outside that license and are provided for scientific purposes only. GGML conversion leaves those upstream terms in place. |
| Simulacrum 3,369-preset multi-synth `PatchSpec` catalog | `sas-app` Desktop (`resources/presets/Simulacrum/`) and Web (`/lab/instruments/simulacrum/patches/`) | First-party obfuscated `PatchSpec` JSON preset catalog (`preset-manifest.json` + `patches/sim_*.json`) packaged from [`signalsandsorcery/simulacrum-synth`](https://github.com/signalsandsorcery/simulacrum-synth) under **MIT** across 24 unified Signals & Sorcery instrument categories. |
| Surge XT factory presets and wavetables (Web build) | `sas-app` Web runtime (`/lab/surge/patches/`) | First-party factory patches (`patches_factory`) and first-party factory wavetables packaged from [`signalsandsorcery/surge-wasm-headless`](https://github.com/signalsandsorcery/surge-wasm-headless) release `wasm-v0.1.0` under **GPL-3.0-or-later** (third-party contributor patch banks are excluded). Desktop installs do not bundle Surge XT; desktop users opening legacy projects that reference `Surge XT.vst3` install official Surge XT separately from [surge-synthesizer.github.io](https://surge-synthesizer.github.io). |

## Headless WebAssembly synthesizers and audio DSP modules (Web build)

In browser mode, Web Lab dynamically loads standalone headless WebAssembly instrument and effect modules over a synth-agnostic C ABI (`WEB_INSTRUMENT_ABI_V1` / `WEB_FX_ABI_V1`), each in its own WebAssembly instance and linear memory with its own corresponding-source archive:

| Module | License | Upstream copyright & project | Corresponding source & build scripts |
|---|---|---|---|
| **Simulacrum (`simulacrum-abi` Headless WebAssembly Synth)** | **MIT** | Copyright © Signals & Sorcery ([signalsandsorcery/simulacrum-synth](https://github.com/signalsandsorcery/simulacrum-synth)). Built-in default synthesizer shared across Web Lab (`simulacrum_headless.wasm`) and Desktop Local Lab (`simulacrum-core`). | [signalsandsorcery/simulacrum-synth @ `8b76de22`](https://github.com/signalsandsorcery/simulacrum-synth/tree/8b76de22bf78dfe6dfd7d9f104ef3550c1b3bf27) |
| **Surge XT (Unofficial Headless WebAssembly Port)** | **GPL-3.0-or-later** | Copyright © 2005–2018 Claes Johanson (Vember Audio); © 2018–2026 Surge Synth Team and contributors ([surge-synthesizer/surge](https://github.com/surge-synthesizer/surge)). Independent headless WebAssembly adaptation; not affiliated with or endorsed by the Surge Synth Team. | [signalsandsorcery/surge-wasm-headless `wasm-v0.1.0` (`d850f5b7`)](https://github.com/signalsandsorcery/surge-wasm-headless/tree/d850f5b7c139c3e1bee56f9a9cf96096472caae3) (`SOURCE.md` & `LICENSE` served alongside `/lab/surge/`) |
| **OB-Xf (Unofficial Headless WebAssembly Port)** | **GPL-3.0-or-later** | Copyright © Vadim Filatov, discoDSP, Surge Synth Team and contributors ([surge-synthesizer/OB-Xf](https://github.com/surge-synthesizer/OB-Xf)). Not affiliated with or endorsed by the Surge Synth Team or Oberheim. | [signalsandsorcery/obxf-wasm-headless `wasm-v0.1.0` (`f4b61e14`)](https://github.com/signalsandsorcery/obxf-wasm-headless/tree/f4b61e143e28ae5f5ec2957670e3f337d9724863) |
| **Eurorack Macro Synth & Texture DSP (`Plaits`, `Rings`, `Elements`, `Clouds`)** | **MIT** | Copyright © Émilie Gillet ([pichenettes/eurorack](https://github.com/pichenettes/eurorack)). Not affiliated with or endorsed by Mutable Instruments. | [signalsandsorcery/eurorack-wasm-headless `wasm-v0.1.0` (`48e49716`)](https://github.com/signalsandsorcery/eurorack-wasm-headless/tree/48e497164c2a81cdce3589c53781e3d77e3c5b58) |
| **MSFA 6-Operator FM Synthesizer** | **Apache-2.0** | Copyright © Google Inc. / Raph Levien ([google/music-synthesizer-for-android](https://github.com/google/music-synthesizer-for-android)). Not affiliated with or endorsed by Google or Yamaha. | [signalsandsorcery/msfa-wasm-headless `wasm-v0.1.0` (`988c65af`)](https://github.com/signalsandsorcery/msfa-wasm-headless/tree/988c65aff4c74cf5221d80ac606f2fbee6c24cd5) |
| **Open303 Bassline Synthesizer** | **MIT** | Copyright © Robin Schmidt ([RobinSchmidt/Open303](https://github.com/RobinSchmidt/Open303)). | [signalsandsorcery/open303-wasm-headless `wasm-v0.1.0` (`925220f1`)](https://github.com/signalsandsorcery/open303-wasm-headless/tree/925220f1e30988e9403fff49bf3a9cade3efdd99) |
| **sfizz Headless SFZ Engine (`libsfizz`)** | **BSD-2-Clause** | Copyright © Paul Ferrand and SFZTools contributors ([sfztools/sfizz](https://github.com/sfztools/sfizz)), compiled without JACK, UI, or `libsndfile`. | [signalsandsorcery/sfizz-wasm-headless `wasm-v0.1.0` (`3cf38ada`)](https://github.com/signalsandsorcery/sfizz-wasm-headless/tree/3cf38ada38da98d66fe3125efe5b36d110d952b2) |
| **Airwindows Studio FX Registry** | **MIT** | Copyright © Chris Johnson and `airwin-registry` contributors ([airwindows/airwindows](https://github.com/airwindows/airwindows), MIT `airwin-registry` core). | [signalsandsorcery/airwindows-wasm-headless `wasm-v0.1.0` (`fac6a155`)](https://github.com/signalsandsorcery/airwindows-wasm-headless/tree/fac6a155b9ee653e91aed2ffd5d1e3b1fd012c61) |
| **CloudSeed Algorithmic Reverb** | **MIT** | Copyright © Valdemar Erlingsson ([ValdemarOrn/CloudSeed](https://github.com/ValdemarOrn/CloudSeed)). | [signalsandsorcery/cloudseed-wasm-headless `wasm-v0.1.0` (`ffb134ae`)](https://github.com/signalsandsorcery/cloudseed-wasm-headless/tree/ffb134aedf01a96838ad7a25d125a84733bc49bc) |
| **Signalsmith Stretch** | **MIT** | Copyright © Signalsmith Audio Ltd. ([Signalsmith-Audio/signalsmith-stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)). | [signalsandsorcery/signalsmith-stretch-wasm `wasm-v0.1.0` (`914f301f`)](https://github.com/signalsandsorcery/signalsmith-stretch-wasm/tree/914f301f85e9a0681e2494d7ffd21e094580c55b) |

## Fonts

Unmodified upstream files, each licence beside them in [sas-app/public/fonts](sas-app/public/fonts/) and shipped with the app.

| Font | License | Source |
|---|---|---|
| JetBrains Mono 2.304 (Regular, Medium, SemiBold, Bold) | [OFL-1.1](sas-app/public/fonts/JetBrainsMono-OFL.txt) | [Release v2.304](https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304) |
| Rye | [OFL-1.1](sas-app/public/fonts/Rye-OFL.txt) | [google/fonts at 7737b0a](https://github.com/google/fonts/tree/7737b0a05203cca0d5fbbfe6c2d2ade937b73f75/ofl/rye) |

## JavaScript / Python dependencies

npm and pip dependencies are declared in each subproject's
`package.json` / `requirements.txt` and carry their own licenses
(predominantly MIT/Apache-2.0/BSD). A generated full inventory
(`license-checker` for npm, `pip-licenses` for the gateway) will be attached
to each public release rather than hand-maintained here.

### Studio npm notices

These notices cover exact versions in Studio's production dependency
graph. The npm tarballs omit standalone notice files for these versions.

| Package | License | Provenance |
|---|---|---|
| `@aws-sdk/credential-provider-http@3.972.36` | Apache-2.0 | [AWS SDK for JavaScript v3.1041.0 source manifest](https://github.com/aws/aws-sdk-js-v3/blob/5df4c0175d3391ce5f5a8b9205f6466ac8a991dc/packages-internal/credential-provider-http/package.json) |
| `@aws-sdk/credential-provider-login@3.972.38` | Apache-2.0 | [AWS SDK for JavaScript v3.1041.0 source manifest](https://github.com/aws/aws-sdk-js-v3/blob/5df4c0175d3391ce5f5a8b9205f6466ac8a991dc/packages-internal/credential-provider-login/package.json) |
| `@aws-sdk/nested-clients@3.997.6` | Apache-2.0 | [AWS SDK for JavaScript v3.1041.0 source manifest](https://github.com/aws/aws-sdk-js-v3/blob/5df4c0175d3391ce5f5a8b9205f6466ac8a991dc/packages-internal/nested-clients/package.json) |
| `eastasianwidth@0.2.0` | MIT | [Maintainer's version-specific clarification](https://github.com/komagata/eastasianwidth/blob/f42b1e7b2a403d2050dda1141211b4e198e50e70/LICENSE-NOTES.md) identifies the historical notice below. |
| `xml-naming@0.1.0` | MIT | All four npm tarball files match this [upstream source tree](https://github.com/NaturalIntelligence/xml-naming/tree/c0afc395948730bed124859d7fc7cccabe0aac8a), recorded later on the package's publication date. |

The three AWS rows share the tagged SDK's root license. The applicability
of the separate Smithy code generator notice to these published runtime
packages remains under review.

#### AWS SDK for JavaScript v3.1041.0 release license

[Upstream LICENSE](https://github.com/aws/aws-sdk-js-v3/blob/5df4c0175d3391ce5f5a8b9205f6466ac8a991dc/LICENSE)

```text
Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright 2018 Amazon.com, Inc. or its affiliates. All Rights Reserved.

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

#### eastasianwidth 0.2.0 notice

[Upstream MIT-LICENSE.txt](https://github.com/komagata/eastasianwidth/blob/1d41951a59d63fb2d77cda021050fc070cae424a/MIT-LICENSE.txt)

```text
Copyright komagata

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

#### xml-naming 0.1.0 notice

[Upstream LICENSE](https://github.com/NaturalIntelligence/xml-naming/blob/c0afc395948730bed124859d7fc7cccabe0aac8a/LICENSE)

```text
MIT License

Copyright (c) 2026 Natural Intelligence

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Three.js in the 3D glyph engine

`sas-app/src/renderer/glyphs/vendor/minstrel-glyph-engine.js`, a bundled file, contains parts of
[three.js](https://github.com/mrdoob/three.js/tree/r188) 0.188.0 under the MIT licence:

```text
The MIT License

Copyright © 2010-2026 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Plugin layer

The plugin SDK and the first-party plugins are MIT-licensed in their own
repositories — see [PLUGIN-LICENSING.md](PLUGIN-LICENSING.md) for how that
interacts with the GPL application.

### First-party MIT notices

The following shared notice and MIT permission text apply to the seven
pinned first-party repositories and their emitted packages.

| Component | Repository path | Package version | Source commit |
|---|---|---|---|
| Arp | `sas-arpeggiator-plugin` | 1.2.0 | `af344080f1a6690ebb368420b07dbbd3c25b56d1` |
| Bass | `sas-bass-plugin` | 1.7.0 | `289de4f22459b5b1a72b00b4e82ab09ec658b8cd` |
| Ensemble | `sas-ensemble-plugin` | 1.3.0 | `27f89558a1055c17a5f30ac13a1207e97e0dd9d3` |
| Loops | `sas-loops-plugin` | 2.2.1 | `453be0f87ecb9ebf5392241274926094a4823556` |
| SDK | `sas-plugin-sdk` | 3.24.4 | `2140de9f869b923f1d8d04ce5866a528e5b69f1d` |
| Stems | `sas-stems-plugin` | 2.0.0 | `f70789abe4b32ee49147a9d49791a26b5164260e` |
| Synth | `sas-synth-plugin` | 2.1.0 | `06a6868c1ac2e20091776dddbe0dce5ef67e2e63` |

```text
MIT License

Copyright © 2026 Steve Hiehn (GitHub: shiehn)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
