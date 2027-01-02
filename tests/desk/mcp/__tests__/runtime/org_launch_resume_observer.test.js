import { cardCases, criticCases, testResumeEvidence } from "./_launch_resume_observer_cases.js"

testResumeEvidence(true, "resumed role card and organization verdict", [...cardCases, ...criticCases])
