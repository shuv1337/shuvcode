//! shuv1337 fork: the servers Home's All hosts list reads besides the checked-out one.

use opencode_kit::servers::ServerKey;
use rune::Tracked;

use crate::App;
use crate::windows::peer::Link;

/// Each server the window holds a parked half of, and its link to that server's copy.
pub fn parked(s: &App) -> impl Iterator<Item = (&ServerKey, &Link)> {
    s.checkout.slot.parked.iter().map(|(key, _, half)| (key, Tracked::untracked(&super::half_ext::desktop(half.data.as_ref()).store).as_ref()))
}
