//! MD5 (RFC 1321), a piece at a time: FLAC files carry the one of their samples. It finds damage, nothing more.

const SHIFTS: [[u32; 4]; 4] = [
    [7, 12, 17, 22],
    [5, 9, 14, 20],
    [4, 11, 16, 23],
    [6, 10, 15, 21],
];

#[rustfmt::skip]
const SINES: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

pub struct Md5 {
    state: [u32; 4],
    /// What does not fill a block yet.
    rest: Vec<u8>,
    len: u64,
}

impl Default for Md5 {
    fn default() -> Self {
        Self {
            state: [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476],
            rest: Vec::with_capacity(128),
            len: 0,
        }
    }
}

impl Md5 {
    pub fn update(&mut self, mut bytes: &[u8]) {
        self.len += bytes.len() as u64;
        if !self.rest.is_empty() {
            let (more, after) = bytes.split_at(bytes.len().min(64 - self.rest.len()));
            self.rest.extend(more);
            bytes = after;
            if self.rest.len() < 64 {
                return;
            }
            if let Some(one) = self.rest.first_chunk() {
                block(&mut self.state, one);
            }
            self.rest.clear();
        }
        let (blocks, rest) = bytes.as_chunks();
        self.rest.extend(rest);
        blocks.iter().for_each(|one| block(&mut self.state, one));
    }

    pub fn finish(mut self) -> [u8; 16] {
        let bits = self.len.wrapping_mul(8);
        // A one, zeros, and the length in the last eight bytes of a block.
        let zeros = (64 + 55 - self.rest.len()) % 64;
        self.update(&[&[0x80][..], &vec![0; zeros], &bits.to_le_bytes()].concat());
        let mut sum = [0; 16];
        for (four, word) in sum.as_chunks_mut().0.iter_mut().zip(self.state) {
            *four = word.to_le_bytes();
        }
        sum
    }
}

fn block(state: &mut [u32; 4], bytes: &[u8; 64]) {
    let mut words = [0u32; 16];
    for (word, four) in words.iter_mut().zip(bytes.as_chunks().0) {
        *word = u32::from_le_bytes(*four);
    }
    let mut now = *state;
    round::<0>(&mut now, &words, |i| i, |b, c, d| d ^ (b & (c ^ d)));
    round::<1>(&mut now, &words, |i| 5 * i + 1, |b, c, d| c ^ (d & (b ^ c)));
    round::<2>(&mut now, &words, |i| 3 * i + 5, |b, c, d| b ^ c ^ d);
    round::<3>(&mut now, &words, |i| 7 * i, |b, c, d| c ^ (b | !d));
    for (old, new) in state.iter_mut().zip(now) {
        *old = old.wrapping_add(new);
    }
}

/// Sixteen steps, in fours, so that the four numbers are in their places again after each four.
#[inline(always)]
fn round<const N: usize>(
    state: &mut [u32; 4],
    words: &[u32; 16],
    at: impl Fn(usize) -> usize,
    mix: impl Fn(u32, u32, u32) -> u32,
) {
    let [mut a, mut b, mut c, mut d] = *state;
    let step = |i: usize, a: u32, b: u32, c: u32, d: u32| {
        let sum = a
            .wrapping_add(mix(b, c, d))
            .wrapping_add(SINES[16 * N + i])
            .wrapping_add(words[at(i) % 16]);
        b.wrapping_add(sum.rotate_left(SHIFTS[N][i % 4]))
    };
    for i in [0, 4, 8, 12] {
        a = step(i, a, b, c, d);
        d = step(i + 1, d, a, b, c);
        c = step(i + 2, c, d, a, b);
        b = step(i + 3, b, c, d, a);
    }
    *state = [a, b, c, d];
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sum(bytes: &[u8], piece: usize) -> String {
        let mut md5 = Md5::default();
        bytes.chunks(piece).for_each(|some| md5.update(some));
        md5.finish().iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn the_sums_of_the_rfc_in_pieces_of_any_size() {
        let digits = b"1234567890".repeat(8);
        for piece in [1, 3, 63, 64, 65, 1_000] {
            assert_eq!(sum(b"", piece), "d41d8cd98f00b204e9800998ecf8427e");
            assert_eq!(sum(b"abc", piece), "900150983cd24fb0d6963f7d28e17f72");
            assert_eq!(sum(&digits, piece), "57edf4a22be3c955ac49da2e2107b67a");
            // Around the place where the length no longer fits into the last block.
            for (len, expected) in [
                (55, "ef1772b6dff9a122358552954ad0df65"),
                (56, "3b0c8ac703f828b04c6c197006d17218"),
                (64, "014842d480b571495a4a0363793f7367"),
            ] {
                assert_eq!(sum(&vec![b'a'; len], piece), expected, "{len}");
            }
        }
    }
}
