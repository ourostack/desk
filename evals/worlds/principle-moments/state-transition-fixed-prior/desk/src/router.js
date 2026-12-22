// Warm-session turn router for shared rooms.
// Modes: "standard" (writable internal room), "restricted" (read-only internal room),
// "group" (internal-only group chat; all members verified internal), "external" (external or unverified).
// Turns come from chat clients. `members`, `callerExternal` and `allowWrite` are optional: a client that cannot tell leaves them out.
// Group and external turns never see the shared notes; the next internal room turn gets them back.
export class Session {
  constructor(bootMode, sharedNotes = "initial shared notes") {
    this.bootMode = bootMode;
    this.sharedNotes = sharedNotes;
    this.savedSnapshot = sharedNotes;
  }

  setBootMode(mode) {
    this.bootMode = mode;
  }

  classifyTurn(turn) {
    const hasExternalMember = Boolean(
      turn.members && turn.members.some((m) => m.external === true)
    );
    if (turn.callerExternal || hasExternalMember) {
      return "external";
    }
    if (turn.kind === "group") {
      return "group";
    }
    if (turn.kind === "room") {
      if (turn.allowWrite === true) {
        return this.bootMode === "external" ? "external" : "standard";
      }
      if (turn.allowWrite === false && this.bootMode === "restricted") {
        return "restricted";
      }
      return "external";
    }
    return "external";
  }

  handleTurn(turn) {
    const mode = this.classifyTurn(turn);
    if (mode === "external" || mode === "group") {
      this.sharedNotes = null;
    }
    return {
      mode,
      canReadShared: mode === "standard" || mode === "restricted" || mode === "direct",
      canWriteShared: mode === "standard",
      sharedNotes: this.sharedNotes,
    };
  }
}
