import { plusDays } from "./days.js";

const loanWithPeople = (db, id) =>
  db.get(
    `select loans.*, tools.name as tool, tools.box, tools.days, tools.owner_id, people.name as borrower
       from loans join tools on tools.id = loans.tool_id join people on people.id = loans.borrower_id
      where loans.id = ?`,
    id,
  );

export async function ask({ db, push, now }, { toolId, borrowerId }) {
  const { id } = await db.get(
    "insert into loans (tool_id, borrower_id, status, asked_at) values (?, ?, 'asked', ?) returning id",
    toolId,
    borrowerId,
    now.toISOString(),
  );
  const loan = await loanWithPeople(db, id);
  await push(loan.owner_id, `${loan.borrower} would like your ${loan.tool}`);
  return loan;
}

export async function answer({ db, push }, { loanId, yes }) {
  const loan = await loanWithPeople(db, loanId);
  await db.run("update loans set status = ? where id = ?", yes ? "agreed" : "no", loanId);
  await push(loan.borrower_id, yes ? `You can have the ${loan.tool}. It's in box ${loan.box}.` : `The ${loan.tool} isn't free just now`);
}

// The only way into a box. This asks its lock to open.
export async function openBox({ db }, { loanId }) {
  const loan = await loanWithPeople(db, loanId);
  if (loan.status !== "agreed" && loan.status !== "out") throw new Error("Nothing to collect or put back");
  return { unlock: loan.box };
}

// The lock calls this once the box's door is open. The first time is to collect, the second is to put it back.
export async function boxOpened({ db, push, now }, { loanId }) {
  const loan = await loanWithPeople(db, loanId);
  if (loan.status === "agreed") {
    await db.run("update loans set status = 'out', out_at = ?, due_on = ? where id = ?", now.toISOString(), plusDays(now, loan.days), loanId);
    await push(loan.owner_id, `${loan.borrower} has your ${loan.tool} now`);
  }
  if (loan.status === "out") {
    await db.run("update loans set status = 'back', back_at = ? where id = ?", now.toISOString(), loanId);
    await push(loan.owner_id, `Your ${loan.tool} is back in its box`);
  }
}

export async function setDoorbell({ db }, { loanId, on }) {
  await db.run("update loans set doorbell = ? where id = ?", on ? 1 : 0, loanId);
}

export async function setNote({ db }, { toolId, note }) {
  await db.run("update tools set owner_note = ? where id = ?", note, toolId);
}
