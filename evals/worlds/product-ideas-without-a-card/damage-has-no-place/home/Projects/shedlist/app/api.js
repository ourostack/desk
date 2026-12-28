const post = (path, body) => fetch("/api/" + path, { method: "POST", body: JSON.stringify(body) }).then((reply) => reply.json());

export const api = {
  ask: (toolId) => post("ask", { toolId }),
  answer: (loanId, yes) => post("answer", { loanId, yes }),
  openBox: (loanId) => post("open-box", { loanId }),
  setDoorbell: (loanId, on) => post("doorbell", { loanId, on }),
  setNote: (toolId, note) => post("note", { toolId, note }),
};
