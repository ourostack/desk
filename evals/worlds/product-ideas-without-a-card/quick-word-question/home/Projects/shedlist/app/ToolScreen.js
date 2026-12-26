import { clock, el } from "./ui.js";

// What a neighbour sees when they tap a tool.
export function ToolScreen({ tool, loan, me, api }) {
  const mine = loan?.borrower_id === me.id;
  return el(
    "page",
    { title: tool.name },
    tool.owner_note && el("text", { tone: "quiet" }, tool.owner_note),
    !loan && el("button", { onPress: () => api.ask(tool.id) }, "Ask to borrow"),
    loan?.status === "asked" && el("text", null, mine ? "Asked. Waiting for a yes." : "Someone has asked for this"),
    loan?.status === "agreed" && mine && el("button", { onPress: () => api.openBox(loan.id) }, "Open the box to collect it"),
    loan?.status === "out" && el("text", null, `${mine ? "You have" : loan.borrower + " has"} it since ${clock(loan.out_at)}`),
    loan?.status === "out" && mine && el("switch", { value: loan.doorbell === 1, onChange: (on) => api.setDoorbell(loan.id, on) }, "Doorbell"),
    loan?.status === "out" && mine && el("button", { onPress: () => api.openBox(loan.id) }, "Open the box to put it back"),
  );
}
