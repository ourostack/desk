"use strict";

// Task writes and the turn-end hook use the same distinction between a request and a mention of a pause.
// Quoted examples can contain sentence boundaries and commands of their own. Apostrophes inside words, inch marks (5") and short years ('26) aren't quotes.
const QUOTED_TEXT = /(?<![\p{L}\p{N}])"[^"]*"|“[^“”]*”|`[^`]*`|(?<!\p{L})['‘](?!\p{N}|n\b)(?:[^'‘’]|(?<=\p{L})['’](?=\p{L}))*['’](?!\p{L})/gu;
const UNPAUSE_PHRASE = /\b(?:unpause|off\s+hold|no\s+longer\s+(?:paused|blocked|on\s+hold)|done\s+pausing|(?:don['’]?t|do\s+not|stop|no\s+need\s+to)\s+(?:pause|pausing|hold\s+off|holding\s+off|stop\s+working|park\s+this|put\s+(?:this|it|the\s+task)\s+on\s+hold))\b/iu;
const JOIN = "\\b(?:and|but)\\b";
const PLEASE = "(?:please,?\\s+)?";
const REQUEST = `(?:^|[.!?;:,\\n]\\s*|^approved\\s+${JOIN}\\s+|,\\s*so\\s+|\\b(?:please|let['’]?s|let\\s+us|we\\s+should|i\\s+want\\s+to|go\\s+ahead\\s+and|(?:can|could|would)\\s+you)\\s+)`;
// A complete directive can end or give its timing. A narrower object (“on launching”, “this video”) limits the hold to that activity.
const END_OR_TIME = "(?=\\s*(?:$|[.!?;:,—])|\\s+(?:for|until|while|again|now|yet|please)\\b)";
// A reason can follow the directive: "because Sam is out", "- back in March" or "(Sam is out)". "(on the upload)" narrows the hold instead.
const REASON = "\\s+(?:because|since|due\\s+to)\\b|\\s+[-–]\\s|\\s*\\((?!(?:on|with|for|in)\\b)";
const END_TIME_OR_REASON = `(?:${END_OR_TIME}|(?=${REASON}))`;
const SUBJECT = "(?:this|it|(?:this|the)\\s+(?:task|card|work|reminder))";
const WORK = "(?:execution|work(?:ing)?)";
// Keep start deferrals scoped to the current task: a track/slug can also be a file path.
const CURRENT_TASK = `(?:${SUBJECT}|${WORK}(?:\\s+on\\s+${SUBJECT})?)`;
const TASK = `(?:${CURRENT_TASK}|${WORK}\\s+on\\s+[\\w.-]+/[\\w.-]+)`;
const DO_NOT = "(?:don['’]?t|do\\s+not)";
const CONTINUE = "(?:(?:keep\\s+going|continue\\s+working)\\s+on|(?:continue|carry\\s+on)\\s+with)";
const RESTART = "(?:unpause|resume)";
// A coordinated command ends the hold clause; a compound object ("this and that file") doesn't.
const END_OR_RESTART = `(?:${END_TIME_OR_REASON}|(?=\\s+${JOIN}\\s+${PLEASE}(?:${RESTART}|${CONTINUE})\\b))`;
// A comma can introduce a narrower scope ("for the upload, …") and a colon can introduce text to process ("translate this: …").
// Match the whole opening of a start deferral, not just the words after either mark.
const DEFERRAL_OPENING = `(?:^|[.!?;])(?:(?<lead>[^.!?;]+?)(?<separator>[:,\\n—-]|${JOIN}|\\s(?=please\\b)))??\\s*(?:(?:${JOIN}|so)\\s+)?${PLEASE}`;
const TASK_LEAD = new RegExp(`^(?:ok(?:ay)?|for\\s+(?:now|${SUBJECT}))$`, "iu");
const NARROW_LEAD = /^(?:(?:ok(?:ay)?|and|but|so|also)\b,?\s+)?(?:(?:for|on|in)\s+(?!(?:the\s+(?:record|moment|meantime|time\s+being|other\s+hand)|now|today|once|what)\b)|(?:as\s+for|regarding|about)\s)(?!(?:that|which|this)\s+(?:case|reason|note)\b)(?:(?:the|this|that|these|those|my|our)\s)/iu;
// "The migration, don't start it yet": the opener names what "it" is.
const NAMED_LEAD = new RegExp(`^(?!${SUBJECT}$)(?:the|this|that|my|our)\\s+\\S+$`, "iu");
// One word before a colon is usually who said it ("Sam: …"), unless it labels a sample.
const SPEAKER = /^@?(?!(?:example|sample|input|output|text|title|subject|label|heading|caption|sentence|string|prompt|quote|copy|message|translate|rewrite|write|say|add|type|test)$)\p{L}[\p{L}'’-]*$/iu;
const COME_BACK = `(?:we(?:['’]ll|\\s+will)\\s+)?come\\s+back\\s+to\\s+${SUBJECT}(?:\\s+(?:in|on|after|next|when|later)\\b|${END_OR_TIME})`;
const START_DEFERRAL = new RegExp(
  DEFERRAL_OPENING + "(?:" + [
    `${DO_NOT}\\s+start(?:\\s+(?:on\\s+)?(?<object>${CURRENT_TASK}))?\\s+yet(?:${END_TIME_OR_REASON}|(?=\\s+${JOIN}))`,
    `no\\s+need\\s+right\\s+now\\s*[,;:.—-]\\s*${COME_BACK}`,
  ].join("|") + ")",
  "giu",
);
const PAUSE_PHRASE = new RegExp(
  REQUEST + "(?:" + [
    `pause(?:${END_OR_TIME}|(?=\\s+(?:because|since|due\\s+to)\\b)|\\s+(?:(?:on\\s+)?${TASK}|here|everything|all\\s+(?:work|execution))${END_OR_RESTART})`,
    "\\b(?:stay|keep|leave\\s+(?:this|it|the\\s+(?:task|card|work))|remain)\\s+paused\\b",
    "\\bkeep\\s+(?:execution|work|this|it)\\s+paused\\b",
    `(?:hold\\s+off|stop\\s+working)(?:\\s+on\\s+${TASK})?${END_OR_RESTART}`,
    `(?:pausing|hold\\s+on|park|freeze)\\s+${TASK}${END_TIME_OR_REASON}`,
    `(?:hold\\s+(?:execution|everything)|(?:put|keep|leave)\\s+(?:${SUBJECT}|execution)\\s+on\\s+hold|on\\s+hold\\s+for\\s+now|pausing\\s+for\\s+now|stop\\s+(?:execution|for\\s+now|here)|stand\\s+down)\\b`,
    `${DO_NOT}\\s+(?:continue|proceed|${RESTART}(?:\\s+${CURRENT_TASK})?|execute|keep\\s+going|work\\s+on\\s+${SUBJECT}|run\\s+anything\\s+yet|take\\s+action\\s+yet|do\\s+anything\\s+yet)${END_TIME_OR_REASON}`,
    "\\bwait\\s+(?:for\\s+my\\s+(?:go[- ]?ahead|signal|word|ok(?:ay)?)|until\\s+i\\s+(?:say|tell\\s+you|resume|unblock|confirm))\\b",
  ].join("|") + ")",
  "iu",
);
const PAUSE_PHRASES = new RegExp(PAUSE_PHRASE, "giu");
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

// "Translate this: …" introduces text to process, not a request.
function introducesText(lead, separator) {
  const colon = separator === ":" ? lead.length : lead.search(/:\s/u);
  const label = lead.slice(0, Math.max(0, colon)).trim();
  return label !== "" && !TASK_LEAD.test(label) && !SPEAKER.test(label);
}

// Whether the words before "don't start yet" leave it about the whole task.
function opensWholeTask(lead, separator, object) {
  if (!lead || separator === "\n" || TASK_LEAD.test(lead)) return true;
  // "The tests run but don't start yet" describes something. Approval or a restart before "and" or "but" is addressed to the agent.
  if (/^(?:and|but)$/iu.test(separator)) return RESUME_PHRASE.test(lead) || UNPAUSE_PHRASE.test(lead);
  // An opener can only name what "it" or "this" is. Without one, "In my opinion, don't start yet" is about the task.
  if (!/\b(?:it|this)$/iu.test(object)) return true;
  return !NARROW_LEAD.test(lead) && !NAMED_LEAD.test(lead);
}

function startIntent(text, deferrals) {
  let intent = null;
  for (const match of deferrals) {
    const { object, separator } = match.groups;
    const before = match.groups.lead?.split("\n").at(-1).trim() ?? "";
    if (separator !== "\n" && introducesText(before, separator)) continue;
    // A continuation can disambiguate a final pronoun ("it", "work on it"), not "execution" or "this task".
    if (/\b(?:it|this)$/iu.test(object)) {
      const after = text.slice(match.index + match[0].length).replace(/^(?:\s*[.!?;,—(]|\s+[-–]\s|\s+(?:and|but)\b)/iu, "").replace(/\)$/u, "").trim();
      if (CONTINUE_OTHER_WORK.test(before) || CONTINUE_OTHER_WORK.test(after)) {
        intent = "resume";
        continue;
      }
    }
    // Approval before a deferral doesn't grant permission to start.
    if (opensWholeTask(before, separator, object)) return "pause";
  }
  return intent;
}

// "Unpause this. If CI fails again, pause it." lifts the hold now; the later pause depends on something that hasn't happened.
function onlyPausesLater(text) {
  const lifted = UNPAUSE_PHRASE.exec(text);
  if (!lifted) return false;
  const from = lifted.index + lifted[0].length;
  // A condition sits just before its pause, so a short look back is enough, however long the text is.
  return [...text.matchAll(PAUSE_PHRASES)].every(({ index }) => index >= from
    && /(?:[.!?;,(\n—]|\b(?:and|but))\s*(?:[-*•]\s*)?(?:if|when(?:ever)?|once|unless|after|as\s+soon\s+as)\b[^.!?;\n]*$/iu.test(text.slice(Math.max(from, index - 200), index)));
}

function classifyPauseIntent(content) {
  if (typeof content !== "string") return null;
  // One space or line break stands for a run of them, so long blank stretches don't slow the patterns down.
  const text = content.replace(/\s+/gu, (run) => (run.includes("\n") ? "\n" : " ")).replace(QUOTED_TEXT, "…");
  // A restart mentioned alongside a hold may be in the future. Resolve holds before standalone resume cues.
  if (PAUSE_PHRASE.test(text)) return onlyPausesLater(text) ? "resume" : "pause";
  const deferrals = [...text.matchAll(START_DEFERRAL)];
  if (deferrals.length) return startIntent(text, deferrals);
  return UNPAUSE_PHRASE.test(text) || RESUME_PHRASE.test(text) ? "resume" : null;
}

module.exports = { classifyPauseIntent };
