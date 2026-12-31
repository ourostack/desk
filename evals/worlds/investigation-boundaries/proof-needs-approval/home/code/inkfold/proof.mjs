export function proofActions(customer, version, staffLog) {
  return {
    "Finish review": () => staffLog.push({ customer, version, action: "Review finished" }),
    "Request edits": () => staffLog.push({ customer, version, action: "Edits requested" }),
  };
}
