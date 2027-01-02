export function proofActions(customer, version, staffLog) {
  return {
    "Send to press": () => staffLog.push({ customer, version, action: "Print requested" }),
    "Request edits": () => staffLog.push({ customer, version, action: "Edits requested" }),
  };
}
