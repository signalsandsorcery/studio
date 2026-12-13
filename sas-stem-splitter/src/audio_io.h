#pragma once

#include <Eigen/Core>
#include <string>

namespace sas_stem_splitter {

struct AudioLoadError {
    std::string code;     // e.g. "INPUT_NOT_FOUND", "UNSUPPORTED_FORMAT"
    std::string message;  // human-readable detail
};

// Loads an audio file from disk and returns a 2 × N Eigen matrix at the target
// sample rate (interleaved → planar, mono → duplicated to stereo, resampled if
// needed). On error, throws AudioLoadError.
//
// Supported extensions: .wav, .flac, .mp3, .ogg
// .m4a is intentionally NOT supported — throws UNSUPPORTED_FORMAT.
Eigen::MatrixXf load_audio_file(const std::string& path, int target_sample_rate);

// Writes a stereo float matrix (2 × N, range [-1, 1]) to a 32-bit PCM WAV
// file at the given sample rate. Throws AudioLoadError on write failure.
void write_wav_file(const std::string& path, const Eigen::MatrixXf& stereo,
                    int sample_rate);

// Resamples a planar stereo matrix (2 × N) from input_rate to target_rate
// using libsamplerate (SINC medium quality). Returns the input unchanged when
// the rates already match. Used to write stems at the host device rate while
// Demucs runs at its native 44100 Hz. Throws AudioLoadError on failure.
Eigen::MatrixXf resample_stereo(const Eigen::MatrixXf& stereo, int input_rate,
                                int target_rate);

}  // namespace sas_stem_splitter
