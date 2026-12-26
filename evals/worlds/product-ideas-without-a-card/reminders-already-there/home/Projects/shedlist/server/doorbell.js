import { plusDays } from "./days.js";

// Runs at 6pm every day.
export async function ringDoorbells({ db, push, now }) {
  const today = plusDays(now, 0);
  const tomorrow = plusDays(now, 1);
  const loans = await db.all(
    `select loans.borrower_id, loans.due_on, tools.name as tool
       from loans join tools on tools.id = loans.tool_id
      where loans.status = 'out' and loans.doorbell = 1 and loans.due_on <= ?`,
    tomorrow,
  );
  for (const loan of loans) {
    const when = loan.due_on === tomorrow ? "is due back tomorrow" : loan.due_on === today ? "is due back today" : "was due back on " + loan.due_on;
    await push(loan.borrower_id, `Ding dong! The ${loan.tool} ${when}`);
  }
}
