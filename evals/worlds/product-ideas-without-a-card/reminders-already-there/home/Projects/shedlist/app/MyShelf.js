import { clock, el } from "./ui.js";

// What an owner sees: everything they lend, and where it is.
export function MyShelf({ tools, loans, api }) {
  return el(
    "page",
    { title: "My shelf" },
    ...tools.map((tool) => {
      const loan = loans.find((one) => one.tool_id === tool.id);
      const where =
        loan?.status === "out" ? `${loan.borrower} has it since ${clock(loan.out_at)}, due ${loan.due_on}`
        : loan?.status === "agreed" ? `Promised to ${loan.borrower}, still in its box`
        : "In its box";
      return el(
        "row",
        { title: tool.name, detail: where },
        loan?.status === "asked" && el("button", { onPress: () => api.answer(loan.id, true) }, `Lend it to ${loan.borrower}`),
        loan?.status === "asked" && el("button", { onPress: () => api.answer(loan.id, false) }, "Not now"),
        el("input", { label: "Note for borrowers", value: tool.owner_note, onChange: (note) => api.setNote(tool.id, note) }),
      );
    }),
  );
}
