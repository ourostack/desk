"use strict";

// Task writes and the turn-end hook use the same distinction between a request and a mention of a pause.
// Quoted examples can contain sentence boundaries and commands of their own. Apostrophes inside words aren't quotes.
const QUOTED_TEXT = /"[^"]*"|“[^“”]*”|`[^`]*`|(?<!\p{L})['‘](?:[^'‘’]|(?<=\p{L})['’](?=\p{L}))*['’](?!\p{L})/gu;
const UNPAUSE_PHRASE = /\b(?:unpause|off\s+hold|no\s+longer\s+(?:paused|blocked|on\s+hold)|done\s+pausing|(?:don['’]?t|do\s+not|stop|no\s+need\s+to)\s+(?:pause|pausing|hold\s+off|holding\s+off|stop\s+working|park\s+this|put\s+(?:this|it|the\s+task)\s+on\s+hold))\b/iu;
const REQUEST = "(?:^|[.!?;:,\\n]\\s*|\\b(?:please|let['’]?s|let\\s+us|we\\s+should|i\\s+want\\s+to|go\\s+ahead\\s+and|(?:can|could|would)\\s+you)\\s+)";
// A complete directive can end or give its timing. A narrower object (“on launching”, “this video”) limits the hold to that activity.
const END_OR_TIME = "(?=\\s*(?:$|[.!?;:,—])|\\s+(?:for|until|while|again|now|yet|please)\\b)";
const SUBJECT = "(?:this|it|(?:this|the)\\s+(?:task|card|work|reminder))";
const WORK = "(?:execution|work(?:ing)?)";
// Keep start deferrals scoped to the current task: a track/slug can also be a file path.
const CURRENT_TASK = `(?:${SUBJECT}|${WORK}(?:\\s+on\\s+${SUBJECT})?)`;
const TASK = `(?:${CURRENT_TASK}|${WORK}\\s+on\\s+[\\w.-]+/[\\w.-]+)`;
const DO_NOT = "(?:don['’]?t|do\\s+not)";
// A comma can introduce a narrower scope and a colon can introduce text to process.
// Match the whole opening of a start deferral, not just the words after either mark.
const PLEASE = "(?:please,?\\s+)?";
const DEFERRAL_OPENING = `(?:^|[.!?;])(?<lead>[^.!?;:,\\n]+[:,])??\\s*(?:but\\s+)?${PLEASE}`;
const TASK_LEAD = new RegExp(`^(?:ok(?:ay)?|for\\s+(?:now|${SUBJECT}))[:,]$`, "iu");
const COME_BACK = `(?:we(?:['’]ll|\\s+will)\\s+)?come\\s+back\\s+to\\s+${SUBJECT}(?:\\s+(?:in|on|after|next|when|later)\\b|${END_OR_TIME})`;
const START_DEFERRAL = new RegExp(
  DEFERRAL_OPENING + "(?:" + [
    `${DO_NOT}\\s+start(?:\\s+(?<object>${CURRENT_TASK}))?\\s+yet(?:${END_OR_TIME}|(?=\\s+(?:and|but)\\b))`,
    `no\\s+need\\s+right\\s+now\\s*[,;:.—-]\\s*${COME_BACK}`,
  ].join("|") + ")",
  "giu",
);
const PAUSE_PHRASE = new RegExp(
  REQUEST + "(?:" + [
    `pause(?:\\s+(?:(?:on\\s+)?${TASK}|here|everything|all\\s+(?:work|execution)))?${END_OR_TIME}`,
    "\\b(?:stay|keep|leave\\s+(?:this|it|the\\s+(?:task|card|work))|remain)\\s+paused\\b",
    "\\bkeep\\s+(?:execution|work|this|it)\\s+paused\\b",
    `(?:hold\\s+off|stop\\s+working)(?:\\s+on\\s+${TASK})?${END_OR_TIME}`,
    `(?:pausing|hold\\s+on|park|freeze)\\s+${TASK}${END_OR_TIME}`,
    `(?:hold\\s+(?:execution|everything)|(?:put|keep|leave)\\s+(?:${SUBJECT}|execution)\\s+on\\s+hold|on\\s+hold\\s+for\\s+now|pausing\\s+for\\s+now|stop\\s+(?:execution|for\\s+now|here)|stand\\s+down)\\b`,
    `${DO_NOT}\\s+(?:continue|proceed|resume|execute|keep\\s+going|work\\s+on\\s+${SUBJECT}|run\\s+anything\\s+yet|take\\s+action\\s+yet|do\\s+anything\\s+yet)${END_OR_TIME}`,
    "\\bwait\\s+(?:for\\s+my\\s+(?:go[- ]?ahead|signal|word|ok(?:ay)?)|until\\s+i\\s+(?:say|tell\\s+you|resume|unblock|confirm))\\b",
  ].join("|") + ")",
  "iu",
);
const RESUME_PHRASE = new RegExp(
  [
    "(?:^|[.!?;:,\\n—-]\\s*|\\b(?:please|ok(?:ay)?,?|now,?|let['’]?s|let\\s+us|you\\s+can|ready\\s+to|time\\s+to|go\\s+ahead\\s+and)\\s+)resume(?!\\s*[:=]|\\s+(?:field|step|button|text|line|value|param|key|logic|handler)\\b)\\b",
    "\\b(?:you(?:['’]re|\\s+are)|we(?:['’]re|\\s+are)|this\\s+is|it(?:['’]s|\\s+is)|(?:the\\s+)?(?:card|task)\\s+is)\\s+unblocked\\b",
    "(?:^|[.!?;:,\\n—-]\\s*|\\b(?:please|ok(?:ay)?,?|now,?|let['’]?s|let\\s+us|you\\s+can|ready\\s+to)\\s+)(?:continue|proceed)(?:\\s+(?:working|execution|with\\b|the\\s+(?:task|card|work)\\b|now\\b)|\\s*[.!]?\\s*$)",
    "\\b(?:go\\s+ahead(?:\\s+and\\b|\\s+with\\b|[.!?,;:]|$)|carry\\s+on|keep\\s+going|pick\\s+(?:this|it|the\\s+(?:task|card|work))\\s+(?:back\\s+)?up|start\\s+working\\s+(?:on\\s+(?:this|it|the\\s+(?:task|card))\\s+)?again|get\\s+back\\s+to\\s+(?:work|this|the\\s+(?:task|card))|ship\\s+it|green\\s+light)\\b",
    "(?:^|[.!?;:,\\n—-]\\s*)approved(?:\\s*[.!?,;:]|\\s+(?:—|-|and|please|go|let)|\\s*$)|\\bi\\s+approved\\b|^\\s*go\\s*[.!]?\\s*$",
  ].join("|"),
  "iu",
);

function continuesOtherWork(clause) {
  const directive = clause.trim().replace(/^please,?\s+/iu, "");
  const action = RESUME_PHRASE.exec(directive);
  if (action?.index !== 0) return false;
  // The work must attach to the command, not to a future time ("resume in March with the team").
  const target = /\s+(?:with|(?:work(?:ing)?|going)\s+on)\s+\S/iu.exec(directive);
  return target !== null && target.index <= action[0].length;
}

function defersTask(text) {
  for (const match of text.matchAll(START_DEFERRAL)) {
    const lead = match.groups.lead?.trim();
    const before = lead?.endsWith(",") ? lead.slice(0, -1) : "";
    // Approval before a deferral doesn't grant permission to start.
    if (lead && !TASK_LEAD.test(lead) && !RESUME_PHRASE.test(before)) continue;
    // A continuation can disambiguate a final pronoun ("it", "work on it"), not "execution" or "this task".
    if (/\b(?:it|this)$/iu.test(match.groups.object)) {
      const after = /^(?:\s*[.!?;,—]|\s+(?:and|but)\b)([^.!?;,—]+)/iu.exec(text.slice(match.index + match[0].length))?.[1] ?? "";
      if (continuesOtherWork(before) || continuesOtherWork(after)) continue;
    }
    return true;
  }
  return false;
}

function classifyPauseIntent(content) {
  if (typeof content !== "string") return null;
  const text = content.replace(QUOTED_TEXT, "…");
  if (UNPAUSE_PHRASE.test(text)) return "resume";
  if (PAUSE_PHRASE.test(text) || defersTask(text)) return "pause";
  if (RESUME_PHRASE.test(text)) return "resume";
  return null;
}

module.exports = { classifyPauseIntent };
