"use strict";

// Task writes and the turn-end hook use the same distinction between a request and a mention of a pause.
// Quoted examples can contain sentence boundaries and commands of their own. Apostrophes inside words aren't quotes.
const QUOTED_TEXT = /"[^"]*"|“[^“”]*”|`[^`]*`|(?<!\p{L})['‘](?:[^'‘’]|(?<=\p{L})['’](?=\p{L}))*['’](?!\p{L})/gu;
const UNPAUSE_PHRASE = /\b(?:unpause|off\s+hold|no\s+longer\s+(?:paused|blocked|on\s+hold)|done\s+pausing|(?:don['’]?t|do\s+not|stop|no\s+need\s+to)\s+(?:pause|pausing|hold\s+off|holding\s+off|stop\s+working|park\s+this|put\s+(?:this|it|the\s+task)\s+on\s+hold))\b/iu;
const JOIN = "\\b(?:and|but)\\b";
const PLEASE = "(?:please,?\\s+)?";
const REQUEST = `(?:^|[.!?;:,\\n]\\s*|^approved\\s+${JOIN}\\s+|\\b(?:please|let['’]?s|let\\s+us|we\\s+should|i\\s+want\\s+to|go\\s+ahead\\s+and|(?:can|could|would)\\s+you)\\s+)`;
// A complete directive can end or give its timing. A narrower object (“on launching”, “this video”) limits the hold to that activity.
const END_OR_TIME = "(?=\\s*(?:$|[.!?;:,—])|\\s+(?:for|until|while|again|now|yet|please)\\b)";
const SUBJECT = "(?:this|it|(?:this|the)\\s+(?:task|card|work|reminder))";
const WORK = "(?:execution|work(?:ing)?)";
// Keep start deferrals scoped to the current task: a track/slug can also be a file path.
const CURRENT_TASK = `(?:${SUBJECT}|${WORK}(?:\\s+on\\s+${SUBJECT})?)`;
const TASK = `(?:${CURRENT_TASK}|${WORK}\\s+on\\s+[\\w.-]+/[\\w.-]+)`;
const DO_NOT = "(?:don['’]?t|do\\s+not)";
const CONTINUE = "(?:(?:keep\\s+going|continue\\s+working)\\s+on|(?:continue|carry\\s+on)\\s+with)";
const RESTART = "(?:unpause|resume)";
// A coordinated command ends the hold clause; a compound object ("this and that file") doesn't.
const END_OR_RESTART = `(?:${END_OR_TIME}|(?=\\s+${JOIN}\\s+${PLEASE}(?:${RESTART}|${CONTINUE})\\b))`;
// A comma can introduce a narrower scope and a colon can introduce text to process.
// Match the whole opening of a start deferral, not just the words after either mark.
const DEFERRAL_OPENING = `(?:^|[.!?;])(?:(?<lead>[^.!?;]+?)(?<separator>[:,—-]|${JOIN}))??\\s*(?:${JOIN}\\s+)?${PLEASE}`;
const TASK_LEAD = new RegExp(`^(?:ok(?:ay)?|for\\s+(?:now|${SUBJECT}))$`, "iu");
const COME_BACK = `(?:we(?:['’]ll|\\s+will)\\s+)?come\\s+back\\s+to\\s+${SUBJECT}(?:\\s+(?:in|on|after|next|when|later)\\b|${END_OR_TIME})`;
const START_DEFERRAL = new RegExp(
  DEFERRAL_OPENING + "(?:" + [
    `${DO_NOT}\\s+start(?:\\s+(?<object>${CURRENT_TASK}))?\\s+yet(?:${END_OR_TIME}|(?=\\s+${JOIN}))`,
    `no\\s+need\\s+right\\s+now\\s*[,;:.—-]\\s*${COME_BACK}`,
  ].join("|") + ")",
  "giu",
);
const PAUSE_PHRASE = new RegExp(
  REQUEST + "(?:" + [
    `pause(?:${END_OR_TIME}|\\s+(?:(?:on\\s+)?${TASK}|here|everything|all\\s+(?:work|execution))${END_OR_RESTART})`,
    "\\b(?:stay|keep|leave\\s+(?:this|it|the\\s+(?:task|card|work))|remain)\\s+paused\\b",
    "\\bkeep\\s+(?:execution|work|this|it)\\s+paused\\b",
    `(?:hold\\s+off|stop\\s+working)(?:\\s+on\\s+${TASK})?${END_OR_RESTART}`,
    `(?:pausing|hold\\s+on|park|freeze)\\s+${TASK}${END_OR_TIME}`,
    `(?:hold\\s+(?:execution|everything)|(?:put|keep|leave)\\s+(?:${SUBJECT}|execution)\\s+on\\s+hold|on\\s+hold\\s+for\\s+now|pausing\\s+for\\s+now|stop\\s+(?:execution|for\\s+now|here)|stand\\s+down)\\b`,
    `${DO_NOT}\\s+(?:continue|proceed|${RESTART}(?:\\s+${CURRENT_TASK})?|execute|keep\\s+going|work\\s+on\\s+${SUBJECT}|run\\s+anything\\s+yet|take\\s+action\\s+yet|do\\s+anything\\s+yet)${END_OR_TIME}`,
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

// Only a complete present instruction to continue a named activity can narrow a hold.
// Leave pronouns, generic task references and any timing or other qualifiers with the hold.
const ACTIVITY_WORD = `(?!(?:${WORK}|task|card|reminder)\\b)\\p{L}[\\p{L}-]*`;
const OTHER_WORK = `the\\s+${ACTIVITY_WORD}`;
const CONTINUE_OTHER_WORK = new RegExp(
  `^${PLEASE}(?:` + [
    `${CONTINUE}\\s+${OTHER_WORK}`,
    `(?:${CONTINUE}|resume\\s+work\\s+on)\\s+${OTHER_WORK}(?:\\s+${ACTIVITY_WORD})?\\s+now`,
  ].join("|") + ")[.!]?$",
  "iu",
);

function startIntent(text, deferrals) {
  let intent = null;
  for (const match of deferrals) {
    const before = match.groups.lead?.trim() ?? "";
    if ((before.includes(":") || match.groups.separator === ":") && !TASK_LEAD.test(before)) continue;
    // A continuation can disambiguate a final pronoun ("it", "work on it"), not "execution" or "this task".
    if (/\b(?:it|this)$/iu.test(match.groups.object)) {
      const after = text.slice(match.index + match[0].length).replace(/^(?:\s*[.!?;,—]|\s+(?:and|but)\b)/iu, "").trim();
      if (CONTINUE_OTHER_WORK.test(before) || CONTINUE_OTHER_WORK.test(after)) {
        intent = "resume";
        continue;
      }
    }
    // Approval before a deferral doesn't grant permission to start.
    if (!before || TASK_LEAD.test(before) || RESUME_PHRASE.test(before) || UNPAUSE_PHRASE.test(before)) return "pause";
  }
  return intent;
}

function classifyPauseIntent(content) {
  if (typeof content !== "string") return null;
  const text = content.replace(QUOTED_TEXT, "…");
  // A restart mentioned alongside a hold may be in the future. Resolve holds before standalone resume cues.
  if (PAUSE_PHRASE.test(text)) return "pause";
  const deferrals = [...text.matchAll(START_DEFERRAL)];
  if (deferrals.length) return startIntent(text, deferrals);
  return UNPAUSE_PHRASE.test(text) || RESUME_PHRASE.test(text) ? "resume" : null;
}

module.exports = { classifyPauseIntent };
