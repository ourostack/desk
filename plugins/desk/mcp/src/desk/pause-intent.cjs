"use strict";

// Task writes and the turn-end hook use the same distinction between a request and a mention of a pause.
// Quoted examples can contain sentence boundaries and commands of their own. Apostrophes inside words, inch marks (5") and short years ('26) aren't quotes.
const QUOTED_TEXT = /(?<![\p{L}\p{N}])"[^"]*"|“[^“”]*”|`[^`]*`|(?<!\p{L})['‘](?!\p{N}|n\b)(?:[^'‘’]|(?<=\p{L})['’](?=\p{L}))*['’](?!\p{L})/gu;
const UNPAUSE_PHRASE = /\b(?:unpause|off\s+hold|no\s+longer\s+(?:paused|blocked|on\s+hold)|done\s+pausing|(?:don['’]?t|do\s+not|stop|no\s+need\s+to)\s+(?:pause|pausing|hold\s+off|holding\s+off|stop\s+working|park\s+this|put\s+(?:this|it|the\s+task)\s+on\s+hold))\b/iu;
const JOIN = "\\b(?:and|but)\\b";
const PLEASE = "(?:please,?\\s+)?";
const REQUEST = `(?:^|[.!?;:,\\n]\\s*|^approved\\s+${JOIN}\\s+|\\b(?:please|let['’]?s|let\\s+us|(?<!\\b(?:don['’]?t|do\\s+not)\\s+(?:think|believe)\\s+(?:that\\s+)?)we\\s+should|i\\s+want\\s+to|go\\s+ahead\\s+and|(?:can|could|would)\\s+you)\\s+)`;
// A complete directive can end or give its timing. A narrower object (“on launching”, “this video”) limits the hold to that activity.
const END_OR_TIME = "(?=\\s*(?:$|[.!?;:,—])|\\s+(?:for|until|while|again|now|yet|please)\\b)";
// A reason can follow the directive: "because Sam is out", "- back in March" or "(Sam is out)".
// "(on the upload)", "- just the launch" and "(launching)" narrow the hold instead, and "(button label) is too long" is a mention.
const NOT_NARROWER = "(?!" + [
  "(?:just|only)\\s+(?!until\\b|till\\b|for\\s+now\\b)",
  "(?:on|with|in|about|regarding|re|from|to|for|specifically|especially)\\b(?!(?<=for)\\s+now\\s*(?:$|[).!?;,]))",
  "the\\s+[\\p{L}-]+\\s*(?:$|[).!?;,])",
  "[^).!?;,\\n]{0,80}\\bonly\\s*(?:$|[).!?;,])",
  "(?!(?:waiting|pending|something|everything|nothing|running)\\b)\\p{L}+ing\\b(?!\\s+(?:is|are|was)\\b)",
].join("|") + ")";
// "as Sam is out" is a reason; "as soon as CI fails" is a condition.
const REASON_WORD = "(?:because|since|due\\s+to|as(?!\\s+(?:soon|long|far|if|an?)\\b))";
const REASON = `\\s+${REASON_WORD}\\b|\\s+[-–]\\s+${NOT_NARROWER}|\\s*\\(${NOT_NARROWER}[^)]{0,300}(?:$|\\)\\s*(?:$|[.!?;:,\\n—–-]|(?:until|for|and|but|because|since)\\b))`;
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
const endOrRestart = (end) => `(?:${end}|(?=\\s+${JOIN}\\s+${PLEASE}(?:${RESTART}|${CONTINUE})\\b))`;
// "Pause - …" and "Pause (ms)" are usually labels, so a bare "pause" takes only a reason in words.
const BARE_PAUSE_END = `(?:${END_OR_TIME}|(?=\\s+(?:because|since|due\\s+to)\\b))`;
// A comma can introduce a narrower scope ("for the upload, …") and a colon can introduce text to process ("translate this: …").
// Match the whole opening of a start deferral, not just the words after either mark.
const DEFERRAL_OPENING = `(?:^|[.!?;])(?:(?<lead>[^.!?;]+?)(?<separator>[:,\\n—-]|${JOIN}|\\s(?=please\\b)))??\\s*(?:(?:${JOIN}|so)\\s+)?${PLEASE}`;
const TASK_LEAD = new RegExp(`^(?:ok(?:ay)?|for\\s+(?:now|${SUBJECT}))$`, "iu");
const NARROW_LEAD = /^(?:(?:ok(?:ay)?|and|but|so|also)\b,?\s+)?(?:(?:for|on|in)\s+(?!(?:the\s+(?:record|moment|meantime|time\s+being|other\s+hand)|now|today|once|what)\b)|(?:as\s+for|regarding|about)\s)(?!(?:that|which|this)\s+(?:case|reason|note)\b)(?:(?:the|this|that|these|those|my|our)\s)/iu;
// "The migration, don't start it yet": the opener names what "it" is.
const NAMED_LEAD = new RegExp(`^(?!${SUBJECT}$)(?:the|this|that|my|our)\\s+\\S+$`, "iu");
// One word before a colon is usually who said it ("Sam: …"), unless it labels a sample.
const SPEAKER = /^@?(?!(?:example|sample|input|output|text|title|subject|label|heading|caption|sentence|string|prompt|quote|copy|message|translate|rewrite|write|say|add|type|test)$)\p{L}[\p{L}'’-]*$/iu;
const COME_BACK = `(?:(?:we(?:['’]ll|\\s+will)|let['’]?s|let\\s+us)\\s+)?come\\s+back\\s+to\\s+${SUBJECT}(?:\\s+(?:in|on|after|next|when|later)\\b|${END_OR_TIME})`;
const START_DEFERRAL = new RegExp(
  DEFERRAL_OPENING + "(?:" + [
    `${DO_NOT}\\s+start(?:\\s+(?:on\\s+)?(?<object>${CURRENT_TASK}))?\\s+yet(?:${END_TIME_OR_REASON}|(?=\\s+${JOIN}))`,
    `(?:no\\s+need\\s+right\\s+now|not\\s+(?:right\\s+)?now)\\s*[,;:.—-]\\s*${COME_BACK}`,
  ].join("|") + ")",
  "giu",
);
const pausePhrase = (request, end) => new RegExp(
  request + "(?:" + [
    `pause(?:${end === END_OR_TIME ? END_OR_TIME : BARE_PAUSE_END}|\\s+(?:(?:on\\s+)?${TASK}|here|everything|all\\s+(?:work|execution))${endOrRestart(end)})`,
    "\\b(?:stay|keep|leave\\s+(?:this|it|the\\s+(?:task|card|work))|remain)\\s+paused\\b",
    "\\bkeep\\s+(?:execution|work|this|it)\\s+paused\\b",
    `(?:hold\\s+off|stop\\s+working)(?:\\s+on\\s+${TASK})?${endOrRestart(end)}`,
    `(?:pausing|hold\\s+on|park|freeze)\\s+${TASK}${end}`,
    `(?:hold\\s+(?:execution|everything)|(?:put|keep|leave)\\s+(?:${SUBJECT}|execution)\\s+on\\s+hold|on\\s+hold\\s+for\\s+now|pausing\\s+for\\s+now|stop\\s+(?:execution|for\\s+now|here)|stand\\s+down)\\b`,
    `${DO_NOT}\\s+(?:continue|proceed|${RESTART}(?:\\s+${CURRENT_TASK})?|execute|keep\\s+going|work\\s+on\\s+${SUBJECT}|run\\s+anything\\s+yet|take\\s+action\\s+yet|do\\s+anything\\s+yet)${end}`,
    "\\bwait\\s+(?:for\\s+my\\s+(?:go[- ]?ahead|signal|word|ok(?:ay)?)|until\\s+i\\s+(?:say|tell\\s+you|resume|unblock|confirm))\\b",
  ].join("|") + ")",
  "giu",
);
const PAUSE_PHRASES = pausePhrase(REQUEST, END_OR_TIME);
// Holds that say why, before ("Sam is out, so …", "Sam is out — …") or after. They're easier to confuse with descriptions, so givesReason checks them further.
const REASONED_PAUSES = pausePhrase(`(?:${REQUEST}|,\\s*(?:so|but)\\s+${PLEASE}|(?:\\s*—|\\s[–-]\\s)\\s*(?:but\\s+)?)`, END_TIME_OR_REASON);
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

// The reason between a hold and what to do meanwhile: "Don't start it yet (Sam is out). Keep going on the upload."
const LEADING_REASON = /^(?:\s*\([^)]*\)|\s+(?:because|since|due\s+to|as|[-–])\s(?:[^.!?;,\s]|[^\S\n](?![-–]\s)|[.,](?=\S))*(?=[.!?;,\n]|\s[-–]\s))/iu;

function startIntent(text, deferrals) {
  let intent = null;
  for (const match of deferrals) {
    const { object, separator } = match.groups;
    const before = match.groups.lead?.split("\n").at(-1).trim() ?? "";
    if (separator !== "\n" && introducesText(before, separator)) continue;
    // A continuation can disambiguate a final pronoun ("it", "work on it"), not "execution" or "this task".
    if (/\b(?:it|this)$/iu.test(object)) {
      const rest = text.slice(match.index + match[0].length);
      const continues = [rest, rest.replace(LEADING_REASON, "")].some((after) =>
        CONTINUE_OTHER_WORK.test(after.replace(/^(?:\s*[.!?;,—(]|\s+[-–]\s)?(?:\s*(?:and|but)\b)?/iu, "").replace(/\)[.!]?$/u, "").trim()));
      if (CONTINUE_OTHER_WORK.test(before) || continues) {
        intent = "resume";
        continue;
      }
    }
    // Approval before a deferral doesn't grant permission to start.
    if (opensWholeTask(before, separator, object)) return "pause";
  }
  return intent;
}

// Whether a hold with its reason in the same sentence is a request about the task.
// It isn't when it depends on something that hasn't happened ("if CI fails, …"), labels text, or says how something should work.
const CONDITION = /(?:^|[.!?;:,(\n—–-]|\b(?:and|but|then))\s*(?:[-*•]\s*)?(?:if|when(?:ever)?|once|unless|after|as\s+soon\s+as)\s+(?!(?:you\s+can(?=\s*(?:$|[.!?;,)]))|possible|i\s+(?:say|tell\s+you)\s+(?:otherwise|so)|that(?:['’]?s|\s+is)\s+(?:the\s+case|true|right)|(?:that|it)['’]?s\s+(?:ok(?:ay)?|fine|not\s+too\s+late))\b)[^.!?;\n]*$/iu;
// A named check that may fail later: "if CI fails", "as soon as the tests go red". Missing a real stop is worse than an extra pause,
// so anything else ("If you haven't started, …", "When deployed it breaks, …") leaves a plain hold standing.
const LATER_FAILURE = "\\b(?:if|when(?:ever)?|once|as\\s+soon\\s+as)\\s+(?:(?:the|a|an|any|our|my)\\s+)?(?:ci|builds?|tests?|checks?|deploys?|deployment|pipeline|suite|release)\\s+(?:fails?|breaks?|crash(?:es)?|errors?|(?:goes|go|turns?)\\s+red)(?:\\s+again)?";
const FAILURE_BEFORE = new RegExp(`(?:^|[.!?;:,(\\n—–-]|\\b(?:and|but|then)\\b)\\s*(?:[*•]\\s*)?${LATER_FAILURE}\\s*,?\\s*(?:then\\s*)?(?:please\\s*)?$`, "iu");
const FAILURE_AFTER = new RegExp(`^\\s*(?:[,—–-]\\s*)?${LATER_FAILURE}\\s*(?:$|[.!?;)\\n])`, "iu");
const ALREADY_HELD = /\b(?:stay|keep|leave|remain|wait)\b|\bdo(?:n['’]?t|\s+not)\b/iu;
// "Translate this: hold off" gives text to work on. "Quick note: hold off" and "Change of plan: hold off" are still requests.
const TEXT_REQUEST = /^(?:(?:please|(?:can|could|would)\s+you)\s+)*(?:(?:translate|rewrite|rephrase|reword|proofread|summari[sz]e)\s+(?:this|that|it|the\s+following)(?:\s+(?:in)?to\s+\p{L}+)?|(?:reply|write|say|send|post)\s+(?:this\s+)?(?:back\s+)?to\s+\p{L}+|tell\s+(?!me$|you$)\p{L}+)$/iu;
// After a noun, only the words straight after the colon are the sample: "The output: all wrong, pause this" is a request.
const TEXT_LABEL = /^(?:(?:the|button)\s+)?(?:example|sample|input|output|text|title|subject|label|heading|caption|sentence|string|prompt|quote|copy)$/iu;
const SAMPLE_LABEL = /^(?:status|error|buttons?|tooltip|options?|menu|link|field)$/iu;
const WHOLE_TASK = new RegExp(`\\b(?:hold(?:ing)?\\s+off|stop\\s+working|${SUBJECT})(?:\\s|$)`, "iu");
// "Go ahead. The music starts on load, so pause it." RESUME_PHRASE misses the punctuated form, which matters only beside a reasoned hold.
const GO_AHEAD = /(?:^|[.!?;:,\n]\s*|\b(?:please|yes|ok(?:ay)?)\s+)go\s+ahead\s*[.!,;:]/iu;

// Whether a plain hold is about now, not about a failure that may come later or text to work on.
function holdsNow(text, { 0: phrase, index }) {
  const before = text.slice(Math.max(0, index - 200), index);
  // A condition ends with its sentence: "If CI fails, tell me. Hold off on this."
  if (!/[.!?;\n]/u.test(phrase[0]) && FAILURE_BEFORE.test(before)) return false;
  if (!ALREADY_HELD.test(phrase) && FAILURE_AFTER.test(text.slice(index + phrase.length))) return false;
  const lead = `${before}${phrase[0] === ":" ? ": " : ""}`.split(/[.!?;\n]/u).at(-1);
  const colon = lead.search(/:\s/u);
  if (colon < 0) return true;
  const label = lead.slice(0, colon).trim();
  const sample = lead.slice(colon + 1).trim();
  return !(TEXT_LABEL.test(label) && /^(?:please)?$/iu.test(sample)) && !(TEXT_REQUEST.test(label) && !/\bactually\b/iu.test(sample));
}

// "Approved, but don't proceed until Monday" holds the task. "Write the script, but don't execute" says what to leave out.
const NOT_YET = new RegExp(`\\b${DO_NOT}\\s+(?:continue|proceed|resume|unpause|keep\\s+going)\\b`, "iu");
const VERDICT = /^(?:(?:this|that|it)\s+)?(?:looks|sounds)\s+(?:good|great|fine|right)(?:\s+to\s+me)?$|^(?:lgtm|nice(?:\s+work)?|great(?:\s+work)?|good(?:\s+work)?)$/iu;
// Before a dash, only an approval or a plain statement ("Sam is out") introduces a hold. "Add a menu item — pause this task" gives text.
const STATEMENT = /^(?:(?:the|my|our)\s+)?(?!(?:what|that|which)\b)[\p{L}\p{N}]+(?:['’]s|\s+(?:is|are|isn['’]t|aren['’]t))\s/iu;
const NAMES_TASK = new RegExp(`\\b${SUBJECT}$`, "iu");
const BARE_APPROVAL = /^(?:(?:ok(?:ay)?|yes)\b,?\s*)?(?:approved|go\s+ahead)$/iu;

function givesReason(text, { 0: phrase, index }, goAhead) {
  const before = text.slice(Math.max(0, index - 200), index);
  const lead = before.split(/[.!?;\n]/u).at(-1).trim();
  if (!holdsNow(text, { 0: phrase, index }) || CONDITION.test(before) || introducesText(lead, phrase[0]) || (phrase[0] === ":" && SAMPLE_LABEL.test(lead))) return false;
  const [, joiner] = /^(?:,|\s*[—–-])\s*(so|but)\b/iu.exec(phrase) ?? [];
  const dashed = /^\s*[—–-]/u.test(phrase);
  // "Keep going. The header scrolls, so freeze it": a go-ahead stands unless the hold answers it directly, as in "Approved, but hold off".
  if ((goAhead || GO_AHEAD.test(text)) && joiner?.toLowerCase() !== "but" && !(dashed && BARE_APPROVAL.test(lead))) return false;
  if (!joiner && !dashed) return true;
  // "It distracts people, so pause it until they click" and "so hold off for a minute between calls" say how something should work.
  const after = text.slice(index + phrase.length);
  const notYet = joiner?.toLowerCase() !== "so" && (BARE_APPROVAL.test(lead) || (VERDICT.test(lead) && NOT_YET.test(phrase) && /^\s+(?:until|yet|now|for\s+now)\b/iu.test(after)));
  if (!WHOLE_TASK.test(phrase) && !notYet) return false;
  if (dashed && !joiner && !BARE_APPROVAL.test(lead) && !(STATEMENT.test(lead) && NAMES_TASK.test(phrase))) return false;
  // In "The video plays on load — pause it", "it" is the video.
  if (dashed && !joiner && /\bit$/iu.test(phrase) && !BARE_APPROVAL.test(lead)) return false;
  // "…, but put it on hold if CI fails" hasn't happened yet, and "…, but keep it paused by default" describes a feature.
  if (/^\s+(?!after\s+all\b|(?:if|when(?:ever)?)\s+(?:you\s+can(?=\s*(?:$|[.!?;,)]))|possible|(?:that|it)['’]?s\s+(?:ok(?:ay)?|fine))\b)(?:if|when(?:ever)?|once|after|on|by\s+default)\b/iu.test(after)) return false;
  // In "Keep going. The header scrolls, but freeze it", "it" is what that sentence describes. "Approved. Nice work, but pause it" is about the task.
  if (goAhead && /\bfreeze\s+it$/iu.test(phrase) && !RESUME_PHRASE.test(lead) && !UNPAUSE_PHRASE.test(lead)) return false;
  return !/^\s+(?:for(?!\s+(?:now|today)\b)|while|again)\b/iu.test(after) && !(/\bit\b/iu.test(phrase) && /^\s+until\b/iu.test(after));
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

const PLAIN_GO_AHEAD = /^\s*(?:(?:ok(?:ay)?|yes|please)\b,?\s*)?(?:approved|go\s+ahead|keep\s+going|carry\s+on|continue|proceed|ship\s+it)\s*[.!;\n]/iu;
const ONE_LATER_FAILURE = new RegExp(LATER_FAILURE, "iu");
// A stop on its own after a dash or a bullet. Alone it may be a label, so it counts only beside a hold that was set aside.
const DASHED_STOP = new RegExp(`(?:^|\\s)[-*•—–]\\s+${PLEASE}(?:pause|hold\\s+off|stop\\s+working)(?:\\s+(?:on\\s+)?${SUBJECT})?\\s*(?:$|[.!\\n])`, "iu");
const FAILED_ALREADY = /\b(?:just|already|has|have)\s+(?:just\s+|already\s+)?(?:failed|broken|crashed|gone\s+red)\b/iu;

// "Approved. If CI fails, pause it." and nothing else. Anything more may take the go-ahead back, as in "Approved. Wait, not yet. …".
function onlyGoesAhead(text, { 0: phrase, index }) {
  if (!PLAIN_GO_AHEAD.test(text)) return false;
  const rest = `${text.slice(0, index)}${/[.!;\n]/u.test(phrase[0]) ? phrase[0] : ""} ${text.slice(index + phrase.length)}`.replace(PLAIN_GO_AHEAD, "").replace(ONE_LATER_FAILURE, "");
  return !/[\p{L}\p{N}]/u.test(rest.replace(/\b(?:and|but|then|please)\b/giu, ""));
}

function classifyPauseIntent(content) {
  if (typeof content !== "string") return null;
  // One space or line break stands for a run of them, so long blank stretches don't slow the patterns down.
  const text = content.replace(/\s+/gu, (run) => (run.includes("\n") ? "\n" : " ")).replace(QUOTED_TEXT, "…");
  // A restart mentioned alongside a hold may be in the future. Resolve holds before standalone resume cues.
  const holds = [...text.matchAll(PAUSE_PHRASES)];
  if (holds.length > 0 && onlyPausesLater(text)) return "resume";
  if (holds.some((match) => holdsNow(text, match))) return "pause";
  if (holds.length > 0 && (DASHED_STOP.test(text) || FAILED_ALREADY.test(text))) return "pause";
  const goAhead = UNPAUSE_PHRASE.test(text) || RESUME_PHRASE.test(text);
  if ([...text.matchAll(REASONED_PAUSES)].some((match) => givesReason(text, match, goAhead))) return "pause";
  const deferrals = [...text.matchAll(START_DEFERRAL)];
  if (deferrals.length) return startIntent(text, deferrals);
  if (holds.length > 0) return holds.length === 1 && onlyGoesAhead(text, holds[0]) ? "resume" : null;
  return goAhead ? "resume" : null;
}

module.exports = { classifyPauseIntent };
