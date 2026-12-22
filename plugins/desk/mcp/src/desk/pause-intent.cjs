"use strict";

// Task writes and the turn-end hook use the same distinction between a request and a mention of a pause.
const UNPAUSE_PHRASE = /\b(?:unpause|off\s+hold|no\s+longer\s+(?:paused|blocked|on\s+hold)|done\s+pausing|(?:don['’]?t|do\s+not|stop|no\s+need\s+to)\s+(?:pause|pausing|hold\s+off|holding\s+off|stop\s+working|park\s+this|put\s+(?:this|it|the\s+task)\s+on\s+hold))\b/iu;
const REQUEST = "(?:^|[.!?;:,\\n]\\s*|\\b(?:please|let['’]?s|let\\s+us|we\\s+should|i\\s+want\\s+to|go\\s+ahead\\s+and|(?:can|could|would)\\s+you)\\s+)";
// A bare pronoun may end the request or lead into timing. In “pause this video” it introduces a different object.
const TASK = "(?:execution|work(?:ing)?|(?:this|the)\\s+(?:task|card|work|reminder)|(?:this|it)(?=\\s*(?:$|[.!?;:,—])|\\s+(?:for|until|again|now|please)\\b))";
const PAUSE_PHRASE = new RegExp(
  REQUEST + "(?:" + [
    `pause(?:\\s+(?:${TASK}|for\\s+now|here|on\\s+${TASK}|everything|all\\s+(?:work|execution)|until)\\b|\\s*[.!?;:,]|\\s*$)`,
    "\\b(?:stay|keep|leave\\s+(?:this|it|the\\s+(?:task|card|work))|remain)\\s+paused\\b",
    "\\bkeep\\s+(?:execution|work|this|it)\\s+paused\\b",
    `pausing\\s+(?:${TASK}|for\\s+now)\\b`,
    `(?:hold\\s+off|hold\\s+execution|hold\\s+everything|hold\\s+on\\s+${TASK}|(?:put|keep|leave)\\s+(?:this|it|the\\s+(?:task|card|work)|execution)\\s+on\\s+hold|on\\s+hold\\s+for\\s+now)\\b`,
    `(?:stop\\s+(?:working|execution|for\\s+now|here)|stand\\s+down|(?:park|freeze)\\s+${TASK})\\b`,
    "\\b(?:don['’]?t|do\\s+not)\\s+(?:continue|proceed|resume|execute|keep\\s+going|work\\s+on\\s+(?:this|it|the\\s+(?:task|card))|start\\s+yet|run\\s+anything\\s+yet|take\\s+action\\s+yet|do\\s+anything\\s+yet)\\b",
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

function classifyPauseIntent(content) {
  if (typeof content !== "string") return null;
  if (UNPAUSE_PHRASE.test(content)) return "resume";
  if (PAUSE_PHRASE.test(content)) return "pause";
  if (RESUME_PHRASE.test(content)) return "resume";
  return null;
}

module.exports = { classifyPauseIntent };
