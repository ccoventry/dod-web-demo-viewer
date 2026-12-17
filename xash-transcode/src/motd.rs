//! Keeps the server's message of the day off a transcoded demo's screen.
//!
//! A demo's signon (`LOADING`) carries the recording server's MOTD as a
//! `MOTD` user message. The stock `hlsdk-portable` client the viewer runs
//! (there is no DoD client wasm) draws it as a box in the middle of the view
//! and only clears it on the next `ResetHUD`, which a highlight that ends
//! before its player dies never gets (seen on dod-studio #2098's phone
//! spike). DoD's own client shows it in a VGUI window the player closes.
//!
//! The fix changes one byte per MOTD message: its `is_finished` flag goes to
//! 0, so the client keeps collecting text and never sets `m_bShow`
//! (`hlsdk-portable` `cl_dll/hud.cpp`, `__MsgFunc_MOTD`). Lengths and every
//! other byte stay as they are, so nothing after it moves.
//!
//! Works on raw payload bytes, like the rest of the transcode: the message is
//! found by its id (from `svc_newusermsg`) and its shape (a length byte, a
//! 0/1 flag, NUL-free text and a NUL exactly where the length says the
//! message ends). That shape is common enough in playback traffic that a
//! scan of every payload would flip unrelated bytes now and then (the
//! shortest match, `[id][2][1][0]`, is four small values), so [`Silencer`]
//! looks only in the signon (`LOADING`) entries, where the server sends the
//! MOTD once at connect, and stops after the first finished one.

/// `svc_newusermsg`'s opcode in GoldSrc protocol 48.
const SVC_NEWUSERMSG: u8 = 39;
/// A user message's name field is 16 bytes, NUL padded.
const NAME_LEN: usize = 16;

/// The `MOTD` user message's id, from the `svc_newusermsg` that registers it
/// in any of `payloads`.
pub fn find_motd_id<'a>(payloads: impl IntoIterator<Item = &'a [u8]>) -> Option<u8> {
    const NAME: &[u8] = b"MOTD\0";
    for p in payloads {
        // [39][id][size][name: 16 bytes]
        let mut i = 0;
        while i + 3 + NAME_LEN <= p.len() {
            if p[i] == SVC_NEWUSERMSG && &p[i + 3..i + 3 + NAME.len()] == NAME {
                return Some(p[i + 1]);
            }
            i += 1;
        }
    }
    None
}

/// Offsets of the `is_finished` byte of every finished MOTD-shaped message
/// in `payload`, in order.
fn finished_flags(payload: &[u8], motd_id: u8) -> impl Iterator<Item = usize> + '_ {
    let mut i = 0;
    // [id][len][is_finished][text...][NUL], len counting from is_finished.
    std::iter::from_fn(move || {
        while i + 3 < payload.len() {
            if let Some(end) = motd_at(payload, i, motd_id) {
                let flag = i + 2;
                i = end;
                if payload[flag] == 1 {
                    return Some(flag);
                }
                continue;
            }
            i += 1;
        }
        None
    })
}

/// Silences the one MOTD a demo's signon carries, and nothing else.
pub struct Silencer {
    id: Option<u8>,
    done: bool,
}

impl Silencer {
    /// `motd_id` from [`find_motd_id`]; `None` silences nothing.
    pub fn new(motd_id: Option<u8>) -> Self {
        Silencer {
            id: motd_id,
            done: false,
        }
    }

    /// `payload` with the MOTD marked unfinished, or `None` to keep it as it
    /// is. `signon` says whether the payload is in a `LOADING` entry: no
    /// other payload is touched, and none after the first finished MOTD.
    pub fn apply(&mut self, signon: bool, payload: &[u8]) -> Option<Vec<u8>> {
        let id = self.id?;
        if !signon || self.done {
            return None;
        }
        let out = silence_first(payload, id)?;
        self.done = true;
        Some(out)
    }

    /// Whether `payload` holds bytes taken for a finished
    /// MOTD: the `--hide-motd` survey counts these in playback entries,
    /// which [`Silencer::apply`] leaves alone.
    pub fn would_match(&self, payload: &[u8]) -> bool {
        self.id
            .is_some_and(|id| finished_flags(payload, id).next().is_some())
    }
}

/// `payload` with its first finished MOTD marked unfinished, or `None`.
fn silence_first(payload: &[u8], motd_id: u8) -> Option<Vec<u8>> {
    let flag = finished_flags(payload, motd_id).next()?;
    let mut out = payload.to_vec();
    out[flag] = 0;
    Some(out)
}

/// A MOTD chunk is text: not empty, no NUL, no control byte but tab, CR
/// and LF. Every chance match the 24-demo survey found was binary, so this
/// keeps a lookalike ahead of the real message from taking its place.
fn is_motd_text(t: &[u8]) -> bool {
    !t.is_empty()
        && t.iter()
            .all(|&b| b >= 0x20 || matches!(b, b'\t' | b'\r' | b'\n'))
}

/// One past the end of the MOTD-shaped message at `i`, if there is one.
fn motd_at(payload: &[u8], i: usize, motd_id: u8) -> Option<usize> {
    if payload[i] != motd_id {
        return None;
    }
    let len = payload[i + 1] as usize;
    let body = i + 2;
    let end = body + len;
    (len >= 2
        && end <= payload.len()
        && payload[body] <= 1
        && payload[end - 1] == 0
        && is_motd_text(&payload[body + 1..end - 1]))
    .then_some(end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn newusermsg(id: u8, name: &str) -> Vec<u8> {
        let mut v = vec![SVC_NEWUSERMSG, id, 0xff];
        let mut n = name.as_bytes().to_vec();
        n.resize(NAME_LEN, 0);
        v.extend(n);
        v
    }

    fn motd(id: u8, finished: u8, text: &str) -> Vec<u8> {
        let mut v = vec![id, (text.len() + 2) as u8, finished];
        v.extend(text.as_bytes());
        v.push(0);
        v
    }

    #[test]
    fn the_id_comes_from_its_registration() {
        let mut p = newusermsg(80, "ResetHUD");
        p.extend(newusermsg(97, "MOTD"));
        assert_eq!(find_motd_id([p.as_slice()]), Some(97));
        assert_eq!(find_motd_id([newusermsg(80, "MOTDX").as_slice()]), None);
    }

    #[test]
    fn a_finished_motd_is_marked_unfinished_and_nothing_else_moves() {
        let mut p = vec![1, 2, 3];
        p.extend(motd(97, 0, "<html>first part"));
        p.extend(motd(97, 1, "rest</html>"));
        p.extend([9, 9]);
        let out = Silencer::new(Some(97)).apply(true, &p).expect("changed");
        assert_eq!(out.len(), p.len());
        let diffs: Vec<usize> = (0..p.len()).filter(|&i| p[i] != out[i]).collect();
        // Only the second message's flag: the first was already 0.
        assert_eq!(diffs, vec![3 + 20 + 2]);
        assert_eq!(out[3 + 20 + 2], 0);
    }

    #[test]
    fn bytes_that_only_look_like_the_id_are_left_alone() {
        // id, then a length that runs past the end.
        assert_eq!(finished_flags(&[97, 200, 1, 65, 0], 97).next(), None);
        // id, flag 1, but no NUL where the length ends.
        assert_eq!(finished_flags(&[97, 3, 1, 65, 66], 97).next(), None);
        // id with a NUL inside the text.
        assert_eq!(finished_flags(&[97, 4, 1, 0, 65, 0], 97).next(), None);
        // empty text, or a control byte in it: binary, not a MOTD.
        assert_eq!(finished_flags(&[97, 2, 1, 0], 97).next(), None);
        assert_eq!(
            finished_flags(&[97, 5, 1, 0x1e, 0x44, 0x04, 0], 97).next(),
            None
        );
    }

    #[test]
    fn a_playback_payload_that_looks_like_a_motd_is_left_alone() {
        let mut s = Silencer::new(Some(97));
        let lookalike = [5, 97, 3, 1, b'8', 0, 7];
        assert!(s.would_match(&lookalike));
        assert_eq!(s.apply(false, &lookalike), None);
    }

    #[test]
    fn only_the_first_finished_motd_of_the_signon_is_silenced() {
        let mut s = Silencer::new(Some(97));
        let mut p = motd(97, 0, "<html>first part");
        p.extend(motd(97, 1, "rest</html>"));
        p.extend([97, 3, 1, b'8', 0]);
        let out = s.apply(true, &p).expect("changed");
        let diffs: Vec<usize> = (0..p.len()).filter(|&i| p[i] != out[i]).collect();
        // The finished message's flag only; the lookalike after it stays.
        assert_eq!(diffs, vec![20 + 2]);
        // A later signon payload is left alone too.
        assert_eq!(s.apply(true, &motd(97, 1, "again")), None);
    }

    #[test]
    fn no_motd_id_silences_nothing() {
        let mut s = Silencer::new(None);
        assert_eq!(s.apply(true, &motd(97, 1, "text")), None);
    }

    #[test]
    fn a_binary_lookalike_ahead_of_the_real_motd_in_the_signon_is_left_alone() {
        let mut s = Silencer::new(Some(97));
        let mut p = vec![97, 5, 1, 0x1e, 0x44, 0x04, 0];
        let real = p.len() + 2;
        p.extend(motd(97, 1, "welcome</html>"));
        let out = s.apply(true, &p).expect("changed");
        let diffs: Vec<usize> = (0..p.len()).filter(|&i| p[i] != out[i]).collect();
        assert_eq!(diffs, vec![real]);
    }

    #[test]
    fn a_signon_with_only_a_binary_lookalike_is_left_alone() {
        let mut s = Silencer::new(Some(97));
        assert_eq!(s.apply(true, &[3, 97, 5, 1, 0x1e, 0x44, 0x04, 0, 9]), None);
    }
}
