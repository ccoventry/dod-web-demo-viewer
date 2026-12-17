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
//! found by its id (from `svc_newusermsg`) and a shape check strong enough
//! that a false match would need a length byte, a 0/1 flag, NUL-free text
//! and a NUL exactly where the length says the message ends.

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

/// `payload` with every finished MOTD message marked unfinished, or `None`
/// when it holds none.
pub fn silence(payload: &[u8], motd_id: u8) -> Option<Vec<u8>> {
    let mut out: Option<Vec<u8>> = None;
    let mut i = 0;
    // [id][len][is_finished][text...][NUL], len counting from is_finished.
    while i + 3 < payload.len() {
        if payload[i] == motd_id {
            let len = payload[i + 1] as usize;
            let body = i + 2;
            let end = body + len; // one past the message
            if len >= 2
                && end <= payload.len()
                && payload[body] <= 1
                && payload[end - 1] == 0
                && !payload[body + 1..end - 1].contains(&0)
            {
                if payload[body] == 1 {
                    out.get_or_insert_with(|| payload.to_vec())[body] = 0;
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out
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
        let out = silence(&p, 97).expect("changed");
        assert_eq!(out.len(), p.len());
        let diffs: Vec<usize> = (0..p.len()).filter(|&i| p[i] != out[i]).collect();
        // Only the second message's flag: the first was already 0.
        assert_eq!(diffs, vec![3 + 20 + 2]);
        assert_eq!(out[3 + 20 + 2], 0);
    }

    #[test]
    fn bytes_that_only_look_like_the_id_are_left_alone() {
        // id, then a length that runs past the end.
        assert_eq!(silence(&[97, 200, 1, 65, 0], 97), None);
        // id, flag 1, but no NUL where the length ends.
        assert_eq!(silence(&[97, 3, 1, 65, 66], 97), None);
        // id with a NUL inside the text.
        assert_eq!(silence(&[97, 4, 1, 0, 65, 0], 97), None);
    }
}
