/// What the console shows about the sign-in door, decided in one place.
///
/// The door is a wall (DESIGN.md, The gate) — with one exception, and this
/// function is that exception: it never comes up ON ITS OWN over a running
/// session. An account lost while feeds are translating leaves the operator
/// the tally and End Session, with a banner that opens the door when they
/// choose to and a way back from it.
export interface DoorView {
  /// The gate is on screen (and the console's masthead is not).
  door: boolean;
  /// "Signed out — sign in again", over the running session.
  banner: boolean;
  /// "Back to the live session", under the door.
  back: boolean;
}

export function doorView(input: {
  /// The account is anything but signed in (GateScreen.blocks).
  blocks: boolean;
  /// Go Live was pressed and End Session has not been.
  sessionOpen: boolean;
  /// The operator pressed "Sign in" on the banner.
  requested: boolean;
}): DoorView {
  const door = input.blocks && (!input.sessionOpen || input.requested);
  return {
    door,
    banner: input.blocks && !door,
    back: door && input.sessionOpen,
  };
}
